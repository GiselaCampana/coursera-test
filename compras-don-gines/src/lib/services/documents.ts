import 'server-only';
import { prisma, type Prisma } from '@/lib/db';
import { AppError, ConflictError, ForbiddenError, NotFoundError, ValidationError } from '@/lib/errors';
import { faltaLaLetra, motivoDeLetraFaltante, normalizarLetra } from '@/lib/domain/letra-del-comprobante';
import { PERMISSIONS } from '@/lib/auth/permissions';
import { assertBranchAccess, hasPermission, type AuthUser } from '@/lib/auth/session';
import { Decimal, aCanonico, money, parseArNumber, toDecimal, type MoneyInput } from '@/lib/money';
import { arToday, dateOnlyFromISO, parseArDate, toDateOnly, toISODate } from '@/lib/datetime';
import {
  consistentPerceptionLines,
  costItems,
  type CostedItem,
  type RawItem,
} from '@/lib/domain/costing';
import { validateDocument, type PrintedSummary, type ValidationReport } from '@/lib/domain/validation';
import {
  computeDueDate,
  computePaymentStatus,
  esFechaProvisoria,
  PAYMENT_METHODS,
  type TermType,
} from '@/lib/domain/payments';
import {
  resolverDecisionDePago,
  vencimientoPosibleParaLaEmision,
  type DecisionDePago,
} from '@/lib/domain/decision-de-pago';
import { matchProduct, normalizeText, type ProductCandidate } from '@/lib/domain/matching';
import {
  clasificarRenglon,
  indicePorCodigo,
  type ClaseDeGasto,
  type CodigoDeGasto,
} from '@/lib/domain/gastos';
import { buildDocumentKey, getStorage } from '@/lib/storage';
import { normalizeUpload } from '@/lib/images';
import { env } from '@/lib/env';
import { AUDIT_ACTIONS, recordAudit } from '@/lib/services/audit';
import { findSupplierByReading, getSupplierConditions } from '@/lib/services/suppliers';
import {
  encolarAnulacionParaContabilidad,
  encolarFacturaParaContabilidad,
  enviarPendientes,
} from '@/lib/services/contabilidad';
import { enviaAlConfirmar, sePublicaAContabilidad } from '@/lib/services/contabilidad/configuracion';
import { sePublicaAVentas } from '@/lib/services/ventas/configuracion';
import { encolarCostosParaVentas } from '@/lib/services/ventas/salida';
import { detectarSubasDeCosto } from '@/lib/services/revisiones-de-precio';
import { asegurarEspacio } from '@/lib/services/almacenamiento';
import { anotarIngresos } from '@/lib/services/stock-ingreso';
import { correccionesManuales } from '@/lib/domain/correcciones-manuales';
import { resolverPeso } from '@/lib/domain/pesos';
import { seAnotanIngresosEnLaBandeja } from '@/lib/services/integracion-de-escritura';
import {
  planDeIngresos,
  resolverDestino,
  type RenglonParaStock,
} from '@/lib/domain/ingreso-de-stock';

// ---------------------------------------------------------------------------
// Alta y archivos
// ---------------------------------------------------------------------------

export async function createDocument(user: AuthUser, branchId: string) {
  if (!hasPermission(user, PERMISSIONS.COMPROBANTES_CARGAR)) {
    throw new ForbiddenError('Tu usuario no puede cargar comprobantes.');
  }
  assertBranchAccess(user, branchId);

  const branch = await prisma.branch.findUnique({ where: { id: branchId } });
  if (!branch || !branch.active) {
    throw new NotFoundError('Esa sucursal no existe o está dada de baja.');
  }

  const document = await prisma.document.create({
    data: { branchId, createdById: user.id, status: 'BORRADOR' },
  });
  await recordAudit({
    userId: user.id,
    action: AUDIT_ACTIONS.DOCUMENT_CREATED,
    entity: 'Document',
    entityId: document.id,
    after: { branchId },
  });
  return document;
}

export interface UploadedFile {
  buffer: Buffer;
  filename?: string;
  mimeType?: string;
}

export interface AddFilesResult {
  added: { id: string; pageOrder: number; sizeBytes: number; converted: boolean; compressed: boolean }[];
  duplicates: string[];
  rejected: { filename: string; reason: string }[];
}

/**
 * Suma páginas al comprobante.
 *
 * Cada archivo se endereza, se convierte si hace falta y se comprime, y se
 * guardan las dos versiones: la original de archivo y la de trabajo. Una foto
 * repetida no se agrega dos veces: se reconoce por el SHA-256 del original.
 */
export async function addFiles(
  user: AuthUser,
  documentId: string,
  files: UploadedFile[],
): Promise<AddFilesResult> {
  const document = await loadEditableDocument(user, documentId);
  const storage = await getStorage();

  const existing = await prisma.documentFile.findMany({
    where: { documentId },
    select: { sha256: true, pageOrder: true },
  });
  const seen = new Set(existing.map((f) => f.sha256));
  let nextOrder = existing.reduce((max, f) => Math.max(max, f.pageOrder), 0) + 1;

  const result: AddFilesResult = { added: [], duplicates: [], rejected: [] };

  for (const file of files) {
    const label = file.filename ?? `página ${nextOrder}`;

    if (existing.length + result.added.length >= env.maxFilesPerDocument) {
      result.rejected.push({
        filename: label,
        reason: `Un comprobante admite hasta ${env.maxFilesPerDocument} imágenes.`,
      });
      continue;
    }
    if (file.buffer.length > env.maxUploadBytes) {
      result.rejected.push({
        filename: label,
        reason: 'El archivo es demasiado grande, incluso para optimizarlo.',
      });
      continue;
    }

    let normalized;
    try {
      normalized = await normalizeUpload(file.buffer, file.mimeType, file.filename);
    } catch (error) {
      result.rejected.push({
        filename: label,
        reason: error instanceof AppError ? error.message : 'No pudimos preparar ese archivo.',
      });
      continue;
    }

    if (seen.has(normalized.sha256)) {
      result.duplicates.push(label);
      continue;
    }

    // Se comprueba el espacio con la imagen ya optimizada, que es la que se va
    // a guardar: preguntar antes de comprimir daría un número que no es el real.
    try {
      await asegurarEspacio(normalized.work.length);
    } catch (error) {
      result.rejected.push({
        filename: label,
        reason: error instanceof AppError ? error.message : 'No hay espacio para guardar la imagen.',
      });
      continue;
    }

    seen.add(normalized.sha256);

    const pageOrder = nextOrder++;
    const workKey = buildDocumentKey({
      documentId,
      pageOrder,
      variant: 'work',
      extension: normalized.workExtension,
    });

    // Se guarda una sola versión, la optimizada. El original no se sube: en un
    // plan gratuito de 1 GB, guardar dos copias de cada foto es gastar el
    // espacio al doble de velocidad sin ganar nada, porque el OCR ya corrió en
    // el teléfono sobre la foto original y lo que queda es el respaldo.
    await storage.put(workKey, normalized.work, normalized.workMime);

    const created = await prisma.documentFile.create({
      data: {
        documentId,
        pageOrder,
        storageKey: workKey,
        mimeType: normalized.workMime,
        originalMimeType: normalized.originalMime,
        sizeBytes: normalized.work.length,
        originalSizeBytes: normalized.originalSizeBytes,
        sha256: normalized.sha256,
        width: normalized.width,
        height: normalized.height,
      },
    });

    result.added.push({
      id: created.id,
      pageOrder,
      sizeBytes: created.sizeBytes,
      converted: normalized.converted,
      compressed: normalized.compressed,
    });
  }

  if (result.added.length === 0 && result.duplicates.length === 0 && result.rejected.length > 0) {
    throw new ValidationError(result.rejected[0].reason);
  }
  void document;
  return result;
}

export async function removeFile(user: AuthUser, documentId: string, fileId: string) {
  await loadEditableDocument(user, documentId);
  const file = await prisma.documentFile.findFirst({ where: { id: fileId, documentId } });
  if (!file) throw new NotFoundError('Esa imagen ya no está en el comprobante.');

  const storage = await getStorage();
  await storage.delete(file.storageKey);
  await prisma.documentFile.delete({ where: { id: file.id } });
  await renumberPages(documentId);
}

export async function reorderFiles(user: AuthUser, documentId: string, orderedIds: string[]) {
  await loadEditableDocument(user, documentId);
  const files = await prisma.documentFile.findMany({ where: { documentId } });
  const known = new Set(files.map((f) => f.id));
  if (orderedIds.length !== files.length || orderedIds.some((id) => !known.has(id))) {
    throw new ValidationError('El nuevo orden de las páginas no coincide con las imágenes cargadas.');
  }
  await prisma.$transaction(
    orderedIds.map((id, index) =>
      prisma.documentFile.update({ where: { id }, data: { pageOrder: index + 1 } }),
    ),
  );
}

async function renumberPages(documentId: string) {
  const files = await prisma.documentFile.findMany({
    where: { documentId },
    orderBy: { pageOrder: 'asc' },
  });
  await prisma.$transaction(
    files.map((file, index) =>
      prisma.documentFile.update({ where: { id: file.id }, data: { pageOrder: index + 1 } }),
    ),
  );
}

export async function loadEditableDocument(user: AuthUser, documentId: string) {
  const document = await prisma.document.findUnique({ where: { id: documentId } });
  if (!document) throw new NotFoundError('No encontramos ese comprobante.');
  assertBranchAccess(user, document.branchId);
  if (document.status === 'VALIDADO' || document.status === 'ANULADO') {
    throw new ConflictError('Este comprobante ya está cerrado y no se puede modificar.');
  }
  return document;
}

// ---------------------------------------------------------------------------
// Lectura automática
// ---------------------------------------------------------------------------

/**
 * Por qué no se puede validar, con la diferencia que falta cerrar.
 *
 * «No coincide con los totales impresos» es cierto y no sirve: quien está
 * frente a la pantalla necesita saber **cuánto** falta y **dónde**, porque eso
 * es lo que va a ir a buscar al papel. Los controles ya calcularon la
 * diferencia de cada concepto; acá sólo se dicen.
 *
 * Se nombran neto, IVA, percepciones y total en ese orden, que es el del pie
 * del comprobante, y después el resto. Nada se ajusta para que cierre: lo único
 * que hace esta función es contar lo que falta.
 */
function diferenciaPendiente(report: ValidationReport): string {
  const orden = ['ART_NETO', 'IVA_TASA', 'PERCEPCION_TASA', 'TOTAL_GENERAL'];
  const fallas = report.checks
    .filter((c) => c.severity === 'ERROR')
    .sort((a, b) => {
      const ia = orden.indexOf(a.code);
      const ib = orden.indexOf(b.code);
      return (ia === -1 ? orden.length : ia) - (ib === -1 ? orden.length : ib);
    });

  if (fallas.length === 0) {
    return 'El comprobante no se puede guardar como controlado.';
  }

  const detalle = fallas
    .map((c) => (c.difference ? `${c.label}: ${c.message} (faltan ${c.difference})` : `${c.label}: ${c.message}`))
    .join(' ');

  return `El comprobante todavía no cierra contra el papel, así que no se puede validar. ${detalle}`;
}

export async function matchItemsToProducts(items: CostedItem[], supplierId: string | null) {
  if (items.length === 0) return [];
  const products = await prisma.product.findMany({
    where: { active: true },
    select: {
      id: true,
      internalCode: true,
      normalizedName: true,
      aliases: { select: { normalized: true, supplierId: true, supplierCode: true } },
    },
  });
  const candidates: ProductCandidate[] = products.map((p) => ({
    id: p.id,
    internalCode: p.internalCode,
    normalizedName: normalizeText(p.normalizedName),
    aliases: p.aliases,
  }));

  return items.map((item) =>
    matchProduct(
      { description: item.description, supplierCode: item.supplierCode, supplierId },
      candidates,
    ),
  );
}

/**
 * Pasa el resumen impreso a columnas de la base.
 *
 * Los valores pueden venir escritos a mano en la pantalla de revisión, y ahí se
 * escriben como en el papel: "2.084.594,70". La base espera un decimal
 * canónico, así que hay que normalizar acá. Guardar el string tal cual hacía
 * fallar el guardado con un error de Prisma en inglés.
 *
 * Lo que no se puede interpretar queda en null, nunca en cero: un total que no
 * se pudo leer no es un total de cero.
 */
export function printedToColumns(printed: PrintedSummary) {
  const opt = (v: unknown) => {
    if (v === null || v === undefined || (typeof v === 'string' && v.trim() === '')) return null;
    const numero = parseArNumber(v);
    return numero === null ? null : numero.toString();
  };
  return {
    grossSubtotal: opt(printed.grossSubtotal),
    discountTotal: opt(printed.discountTotal),
    netTotal: opt(printed.netTotal),
    ivaTotal: opt(printed.ivaTotal),
    perceptionsTotal: opt(printed.perceptionsTotal),
    total: opt(printed.total),
    printedLineCount: printed.lineCount ?? null,
    printedNetWeightKg: opt(printed.netWeightKg),
    printedTotalUnits: opt(printed.totalUnits),
  };
}

export function itemToColumns(item: CostedItem) {
  return {
    lineNumber: item.lineNumber,
    supplierCode: item.supplierCode,
    description: item.description,
    quantity: item.quantity.toString(),
    unit: item.unit,
    pieceCount: item.pieceCount,
    totalWeightKg: item.totalWeightKg?.toString() ?? null,
    avgPieceWeightKg: item.avgPieceWeightKg?.toString() ?? null,
    quantityFromPrint: item.quantityFromPrint,
    suggestedWeightKg: item.suggestedWeightKg?.toString() ?? null,
    unitNetPrice: item.unitNetPrice.toString(),
    grossSubtotal: item.grossSubtotal.toString(),
    grossFromPrint: item.grossFromPrint,
    discountPct: item.discountPct.toString(),
    discountAmount: item.discountAmount.toString(),
    netAmount: item.netAmount.toString(),
    ivaRate: item.ivaRate.toString(),
    ivaAmount: item.ivaAmount.toString(),
    perceptionAmount: item.perceptionAmount.toString(),
    totalCost: item.totalCost.toString(),
    unitCost: item.unitCost.toString(),
  };
}

export async function createTaxLines(
  tx: Prisma.TransactionClient,
  documentId: string,
  summary: { ivaLines?: { label: string; rate?: string | null; base?: string | null; amount: string }[] | null; perceptionLines?: { label: string; rate?: string | null; base?: string | null; amount: string }[] | null } | null,
) {
  if (!summary) return;

  // Igual que en el resumen: los importes pueden venir escritos como en el
  // papel y la base espera decimales canónicos.
  const decimal = (v: unknown, siFalta: string | null): string | null => {
    const numero = parseArNumber(v);
    return numero === null ? siFalta : numero.toString();
  };

  const rows: Prisma.DocumentTaxLineCreateManyInput[] = [];
  for (const [kind, lineas] of [
    ['IVA', summary.ivaLines],
    ['PERCEPCION', summary.perceptionLines],
  ] as const) {
    for (const line of lineas ?? []) {
      rows.push({
        documentId,
        kind,
        label: line.label,
        rate: decimal(line.rate, '0') ?? '0',
        base: decimal(line.base, null),
        amount: decimal(line.amount, '0') ?? '0',
      });
    }
  }
  if (rows.length > 0) await tx.documentTaxLine.createMany({ data: rows });
}

// ---------------------------------------------------------------------------
// Confirmación
// ---------------------------------------------------------------------------

export interface ConfirmItemInput extends RawItem {
  /**
   * El neto que entra al inventario, medido en la recepción.
   *
   * Con `grossWeightKg` presente es una **corrección** del neto calculado y
   * exige motivo; sin bruto medido es el neto pesado directo, que es cómo
   * entra la mercadería suelta.
   */
  receivedWeightKg?: MoneyInput;
  /** Lo que marcó la balanza con envase y todo. */
  grossWeightKg?: MoneyInput;
  /** Lo que pesa un bulto vacío. Cero es un dato; vacío es «no se declaró». */
  tarePerPackageKg?: MoneyInput;
  /** En qué está el peso que imprime el proveedor: 'NETO' o 'BRUTO'. */
  invoicedWeightBasis?: 'NETO' | 'BRUTO' | null;
  /** ¿La operación confirma que ese peso impreso es el que se pesó? */
  invoicedWeightIsMeasured?: boolean;
  /** Por qué se corrigió a mano el neto calculado. */
  weightCorrectionReason?: string | null;
  productId?: string | null;
  /**
   * Cómo se llegó a esa asociación, cuando ya viene resuelta.
   *
   * Importa conservarlo: un renglón que se asoció por el código del proveedor o
   * a mano no es lo mismo que uno que coincidió por parecido de descripción, y
   * esa distinción es la que después permite revisar de dónde salió cada
   * clasificación.
   */
  matchMethod?: string | null;
  /** Si el usuario asoció la descripción a mano, se aprende como alias. */
  learnAlias?: boolean;
  /**
   * El renglón no es mercadería sino un gasto del comprobante.
   *
   * Lo elige una persona en la revisión. Cuando no viene, se resuelve con los
   * códigos de gasto configurados para el proveedor; nunca por la descripción.
   */
  expenseKind?: ClaseDeGasto | null;
  /**
   * Qué decidió la persona que es este renglón, en crudo.
   *
   * Hace falta además de `expenseKind` porque ese campo viaja en `null` tanto
   * para mercadería como para «sin clasificar», y el servidor tiene que poder
   * rechazar la segunda. Sin esto el freno viviría sólo en la pantalla, que es
   * comodidad y no defensa: quien llame a la acción directamente la saltearía.
   */
  clasificacion?: 'MERCADERIA' | 'PENDIENTE' | ClaseDeGasto | null;
}

export interface ConfirmDocumentInput {
  documentId: string;
  supplierId: string;
  docType?: 'FACTURA' | 'REMITO';
  letter?: string | null;
  /**
   * `GENERAL` para la compra de la empresa, que no pertenece a un local;
   * `ENTREGA_DIRECTA` —el valor por omisión— para el camión que descarga en la
   * sucursal. Una compra general se confirma sin asignarle un local arbitrario.
   */
  purchaseMode?: 'GENERAL' | 'ENTREGA_DIRECTA';
  pointOfSale: string;
  number: string;
  issueDate: string;
  printed: PrintedSummary;
  items: ConfirmItemInput[];
  /**
   * Cuándo y cómo se decidió pagar. Puede no venir.
   *
   * Programar el pago es un acto distinto de guardar la factura, y lo hace
   * alguien distinto: el operador de sucursal revisa el comprobante y lo
   * guarda; Administración decide la fecha y la forma. Hasta acá los dos actos
   * estaban pegados y el operador tenía que elegir una fecha para poder
   * terminar, así que elegía cualquiera.
   *
   * Sin esto, la factura queda guardada y pendiente de programación en Pagos.
   * Quien lo manda necesita el permiso `pagos.reprogramar`: no alcanza con que
   * la pantalla no muestre los campos, porque este servicio también se llama
   * directo.
   */
  payment?: {
    dueDate?: string | null;
    paymentMethod?: string | null;
    /**
     * El plazo con el que se llegó a esa fecha, cuando lo eligió una persona.
     *
     * Sin esto el comprobante guardaba el plazo del **proveedor**, que para uno
     * sin condiciones es nulo: la factura quedaba con «plazo aplicado» vacío
     * aunque alguien hubiera elegido treinta días, y después nadie podía
     * reconstruir de dónde salía la fecha.
     */
    term?: { termType: TermType; days: number } | null;
    notes?: string | null;
  };
  /** Anulación del bloqueo por parte de un administrador. Exige motivo. */
  override?: { reason: string };
}

export interface ConfirmResult {
  documentId: string;
  report: ValidationReport;
  /** Null en un REMITO: no genera agenda, la deuda nace de la factura. */
  paymentScheduleId: string | null;
  /**
   * La fecha de pago decidida.
   *
   * Null por dos motivos distintos, los dos legítimos: no hay agenda (remito),
   * o hay agenda y nadie programó todavía la fecha
   * (PENDIENTE_DE_PROGRAMACION). Quien lea esto tiene que mirar también
   * `paymentScheduleId` para saber cuál de los dos es.
   */
  dueDate: Date | null;
  forced: boolean;
}

/**
 * Guarda el comprobante como controlado.
 *
 * El backend **recalcula y revalida todos los importes** con los datos que le
 * llegan: lo que diga el frontend sobre si la factura cierra no cuenta. Si el
 * control no pasa, no se guarda, salvo anulación administrativa expresa con
 * motivo, que queda registrada en auditoría.
 *
 * La factura, sus renglones, los movimientos de compra, el historial de costos
 * y la agenda de pago se escriben en una única transacción: o queda todo o no
 * queda nada.
 */
/*
 * Una FACTURA siempre agenda su pago; un REMITO no agenda ninguno. Las firmas lo
 * dicen para que quien confirma una factura siga recibiendo el id de la agenda
 * sin tener que comprobar un nulo que en su caso no puede pasar.
 */
export async function confirmDocument(
  user: AuthUser,
  input: ConfirmDocumentInput & { docType: 'REMITO' },
): Promise<ConfirmResult & { paymentScheduleId: null }>;
export async function confirmDocument(
  user: AuthUser,
  input: ConfirmDocumentInput & { docType?: 'FACTURA' },
): Promise<ConfirmResult & { paymentScheduleId: string }>;
export async function confirmDocument(user: AuthUser, input: ConfirmDocumentInput): Promise<ConfirmResult>;
export async function confirmDocument(
  user: AuthUser,
  input: ConfirmDocumentInput,
): Promise<ConfirmResult> {
  if (!hasPermission(user, PERMISSIONS.COMPROBANTES_VALIDAR)) {
    throw new ForbiddenError('Tu usuario no puede confirmar comprobantes.');
  }

  const document = await prisma.document.findUnique({
    where: { id: input.documentId },
    include: { paymentSchedule: true },
  });
  if (!document) throw new NotFoundError('No encontramos ese comprobante.');
  assertBranchAccess(user, document.branchId);
  if (document.status === 'VALIDADO') {
    throw new ConflictError('Este comprobante ya fue confirmado.');
  }
  if (document.status === 'ANULADO') {
    throw new ConflictError('Este comprobante está anulado.');
  }

  /*
   * La agenda que ya tuviera, leída antes de escribir.
   *
   * Si este comprobante ya estaba agendado, una confirmación que no programa el
   * pago **no borra** esa fecha ni esa forma. Guardar sin decidir es no tomar
   * una decisión, no deshacer la que alguien ya tomó: convertir una factura
   * agendada en pendiente de programación perdería la decisión de
   * Administración sin que nadie lo haya pedido.
   */
  const agendaPrevia = document.paymentSchedule;

  /*
   * Un renglón sin clasificar no se aplica, y se comprueba **acá**.
   *
   * La pantalla ya lo avisa, pero eso es para que la persona no pierda el
   * viaje: la defensa es ésta. Un renglón que nadie miró entrando como
   * mercadería por omisión es una decisión que el sistema no puede tomar solo,
   * porque el papel no dice nada y el renglón lo escribió una persona.
   */
  /*
   * Lo que estaba guardado, leído ANTES de escribir nada.
   *
   * Es la evidencia contra la que se compara lo que llega. Se lee acá y no
   * dentro de la transacción de escritura porque ahí ya estaría pisado: la
   * transacción borra y rehace los renglones.
   */
  const renglonesGuardados = await prisma.documentItem.findMany({
    where: { documentId: input.documentId },
    orderBy: { lineNumber: 'asc' },
    select: {
      lineNumber: true,
      supplierCode: true,
      description: true,
      quantity: true,
      unit: true,
      unitNetPrice: true,
      discountPct: true,
      ivaRate: true,
      productId: true,
      expenseKind: true,
    },
  });

  const sinClasificar = input.items.filter((i) => i.clasificacion === 'PENDIENTE');
  if (sinClasificar.length > 0) {
    throw new ValidationError(
      `Falta decidir qué son los renglones ${sinClasificar.map((i) => i.lineNumber).join(', ')}: ` +
        'mercadería o gasto. Un renglón sin clasificar no se puede aplicar.',
    );
  }

  const supplier = await prisma.supplier.findUnique({ where: { id: input.supplierId } });
  if (!supplier) throw new ValidationError('Elegí un proveedor válido.');

  if (input.items.length === 0) {
    throw new ValidationError('El comprobante no tiene ningún artículo cargado.');
  }

  const issueDate = parseArDate(input.issueDate);
  if (!issueDate) throw new ValidationError('La fecha de emisión no es válida.');

  /*
   * La letra, en el servidor y no sólo en la pantalla.
   *
   * La pantalla ya marca el campo y no deja seguir, y aun así el control va
   * acá: una pantalla vieja en caché, un script o alguien probando la API
   * llegan por este mismo camino. Es el mismo criterio que ya se aplica a los
   * campos de pago unas líneas más abajo.
   *
   * El remito no entra: no es un comprobante fiscal y no lleva letra.
   */
  if (faltaLaLetra(input.docType ?? 'FACTURA', input.letter)) {
    throw new ValidationError(motivoDeLetraFaltante(input.docType ?? 'FACTURA'));
  }

  /*
   * Quién puede programar el pago, decidido acá y no en la pantalla.
   *
   * El operador de sucursal revisa el comprobante y lo guarda. Decidir cuándo
   * y con qué se paga es de Administración, y lo nombra el permiso
   * `pagos.reprogramar` —el mismo que ya hacía falta para mover una fecha
   * después—. Que el operador no pueda cambiarla mañana y sí fijarla hoy, en el
   * acto de guardar, era la misma decisión tomada por dos reglas distintas.
   */
  const puedeProgramarPagos = hasPermission(user, PERMISSIONS.PAGOS_REPROGRAMAR);

  /*
   * Si no puede programar, los campos de pago no se ignoran: se rechazan.
   *
   * Ignorarlos en silencio sería peor que aceptarlos. Quien los mandó —una
   * pantalla vieja en caché, un script, alguien probando la API— se quedaría
   * creyendo que la factura salió agendada para el 15, y la factura estaría sin
   * programar. Un error explícito es lo único que no deja a nadie con una
   * creencia falsa sobre la plata.
   */
  const trajoFecha = Boolean(input.payment?.dueDate);
  const trajoForma = Boolean(input.payment?.paymentMethod);
  const trajoNota = Boolean(input.payment?.notes);
  const trajoPlazo = Boolean(input.payment?.term);
  if (!puedeProgramarPagos && (trajoFecha || trajoForma || trajoNota || trajoPlazo)) {
    throw new ForbiddenError(
      'Tu usuario puede guardar la factura pero no programar su pago. Guardala sin fecha ni ' +
        'forma de pago: queda pendiente de programación y Administración la agenda.',
    );
  }

  /*
   * O se decide todo o no se decide nada. Media decisión no se guarda.
   *
   * Una agenda con fecha y sin forma de pago, o al revés, obliga a quien la
   * mire después a adivinar si falta el dato o si alguien lo dejó así a
   * propósito. Pendiente de programación es un estado legítimo; a medio
   * programar no lo es.
   */
  if (trajoFecha !== trajoForma) {
    throw new ValidationError(
      trajoFecha
        ? 'Elegiste una fecha de pago pero no la forma. Completá las dos, o guardá la factura ' +
          'sin programar el pago.'
        : 'Elegiste una forma de pago pero no la fecha. Completá las dos, o guardá la factura ' +
          'sin programar el pago.',
    );
  }

  const seProgramaElPago = puedeProgramarPagos && trajoFecha && trajoForma;

  let dueDate: Date | null = null;
  if (seProgramaElPago) {
    dueDate = parseArDate(input.payment!.dueDate!);
    if (!dueDate) throw new ValidationError('La fecha prevista de pago no es válida.');
    /*
     * Nunca antes de la emisión, y se comprueba acá: antes de la transacción.
     *
     * Una factura puede cargarse tarde y quedar vencida —eso es legítimo y por
     * eso el límite NO se mide contra hoy—, pero no puede vencer antes de
     * existir. Fallar en este punto significa no escribir nada: ni comprobante
     * validado, ni agenda, ni movimientos.
     */
    if (!vencimientoPosibleParaLaEmision(dueDate, issueDate)) {
      throw new ValidationError(
        `La fecha prevista de pago (${toISODate(dueDate)}) es anterior a la emisión del ` +
          `comprobante (${toISODate(issueDate)}).`,
      );
    }
  }

  /*
   * La forma de pago se elige. No se hereda ni se rellena.
   *
   * Acá había un `|| 'TRANSFERENCIA'` que convertía la falta de dato en un
   * dato: la factura quedaba agendada con una forma de pago que nadie eligió y
   * nada en la pantalla decía que era un relleno. Sigue sin haber una por
   * omisión; lo que ahora se admite es no elegir ninguna, que es distinto de
   * que el sistema elija por su cuenta.
   */
  let formaElegida: string | null = null;
  if (seProgramaElPago) {
    formaElegida = (input.payment!.paymentMethod ?? '').trim();
    if (formaElegida === '') {
      throw new ValidationError(
        'Falta la forma de pago. Elegila antes de confirmar: no hay una por omisión.',
      );
    }
    if (!(PAYMENT_METHODS as readonly string[]).includes(formaElegida)) {
      throw new ValidationError(`«${formaElegida}» no es una forma de pago del sistema.`);
    }
  }

  const pointOfSale = input.pointOfSale.trim();
  const number = input.number.trim();
  if (pointOfSale === '' || number === '') {
    throw new ValidationError('Cargá el punto de venta y el número del comprobante.');
  }

  // --- Revalidación completa en el backend --------------------------------
  const conditions = await getSupplierConditions(supplier.id, issueDate);

  /*
   * El vencimiento del comprobante: un dato de la factura, no una decisión.
   *
   * Sale de la emisión más el plazo acordado con el proveedor, y es lo que
   * contesta "¿esta factura está vencida?". Cuándo elegimos pagarla es otra
   * pregunta y se guarda en la agenda.
   *
   * Hasta acá este campo se escribía con la fecha elegida al confirmar, así que
   * una factura a 30 días que se decidía pagar a los 45 quedaba registrada como
   * si venciera a los 45: el vencimiento real desaparecía y con él la única
   * forma de ver que se estaba pagando tarde.
   *
   * Sin plazo configurado queda nulo. El comprobante no vence en ninguna fecha
   * que el sistema pueda afirmar, y afirmar la de emisión —que es lo que hacía—
   * es inventarse un acuerdo que no existe.
   */
  const vencimientoDelComprobante = conditions.term
    ? computeDueDate(issueDate, conditions.term, { proximaFactura: conditions.proximaFactura })
    : null;

  /*
   * Las percepciones discriminadas salen de lo que quedó guardado al leer el
   * comprobante, no de lo que manda el navegador.
   *
   * El cliente sólo edita el total de percepciones; el desglose lo leyó el
   * servidor y está en las líneas de impuestos del comprobante. Usarlo acá hace
   * que el guardado reparta exactamente igual que la lectura y que la pantalla:
   * repartir cada percepción por separado o repartir el bulto da los mismos
   * totales pero puede mover un centavo de un artículo a otro, y un comprobante
   * tiene que costar lo mismo mirado desde donde se lo mire.
   */
  const percepcionesGuardadas = await prisma.documentTaxLine.findMany({
    where: { documentId: input.documentId, kind: 'PERCEPCION' },
    orderBy: { id: 'asc' },
  });

  /*
   * El desglose de percepciones que dejó la lectura, si sigue cuadrando.
   *
   * Se calcula una vez y se usa para las dos cosas: repartir el costo entre los
   * artículos y volver a escribir las líneas de impuestos del comprobante.
   */
  const percepcionesDiscriminadas = consistentPerceptionLines(
    percepcionesGuardadas.map((l) => ({ label: l.label, amount: l.amount.toString() })),
    input.printed.perceptionsTotal ?? '0',
  );

  // Las mismas líneas, con la tasa y la base que traen guardadas, para volver a
  // escribirlas tal cual si el desglose cuadra.
  const percepcionesParaGuardar = percepcionesDiscriminadas
    ? percepcionesGuardadas.map((l) => ({
        label: l.label,
        rate: l.rate?.toString() ?? null,
        base: l.base?.toString() ?? null,
        amount: l.amount.toString(),
      }))
    : null;

  /*
   * --- El límite: de acá para adentro, todo número es canónico -------------
   *
   * La pantalla de revisión manda lo que tiene en los campos **tal como está
   * escrito**, y ahí conviven las dos convenciones a propósito: el lector los
   * completa en canónico y la persona los corrige encima en argentino. Sin
   * normalizar, la misma cadena «7.345» significaba siete kilos y pico o siete
   * mil trescientos cuarenta y cinco según por dónde entrara.
   *
   * `aCanonico` resuelve eso una sola vez, acá, con la única regla que no
   * depende de adivinar: la coma decide. De este punto en adelante `toDecimal`
   * sólo ve canónico, que es lo que su contrato dice.
   */
  const renglonesNormalizados = input.items.map((item) => ({
    ...item,
    quantity: aCanonico(item.quantity) ?? item.quantity,
    unitNetPrice: aCanonico(item.unitNetPrice) ?? item.unitNetPrice,
    grossSubtotal: item.grossSubtotal === undefined || item.grossSubtotal === null
      ? item.grossSubtotal
      : aCanonico(item.grossSubtotal) ?? item.grossSubtotal,
    discountPct: aCanonico(item.discountPct) ?? item.discountPct,
    ivaRate: aCanonico(item.ivaRate) ?? item.ivaRate,
  }));

  const costed = costItems(renglonesNormalizados, {
    netTotal: aCanonico(input.printed.netTotal) ?? '0',
    ivaTotal: aCanonico(input.printed.ivaTotal) ?? '0',
    perceptionsTotal: aCanonico(input.printed.perceptionsTotal) ?? '0',
    perceptionLines: percepcionesDiscriminadas,
  });
  const report = validateDocument({
    docType: input.docType ?? 'FACTURA',
    items: costed,
    printed: input.printed,
    supplierRules: conditions.tax
      ? { ivaRate: conditions.tax.ivaRate, iibbRate: conditions.tax.iibbRate }
      : undefined,
    attempts: 1,
  });

  let forced = false;
  if (!report.canSave) {
    if (!input.override) {
      throw new ValidationError(diferenciaPendiente(report), {
        checks: report.checks.filter((c) => c.severity === 'ERROR'),
      });
    }
    if (!hasPermission(user, PERMISSIONS.COMPROBANTES_ANULAR)) {
      throw new ForbiddenError(
        'Sólo un administrador puede guardar un comprobante que no cierra, y tiene que dejar el motivo.',
      );
    }
    const reason = input.override.reason?.trim() ?? '';
    if (reason.length < 10) {
      throw new ValidationError(
        'Para guardar un comprobante que no cierra hay que explicar el motivo (al menos 10 caracteres).',
      );
    }
    forced = true;
  }

  // --- Duplicados ---------------------------------------------------------
  const duplicate = await prisma.document.findFirst({
    where: {
      supplierId: supplier.id,
      docType: input.docType ?? 'FACTURA',
      pointOfSale,
      number,
      dedupeKey: 'ACTIVE',
      id: { not: document.id },
    },
    include: { branch: true },
  });
  if (duplicate) {
    throw new ConflictError(
      `Ya está cargada la ${duplicate.docType === 'REMITO' ? 'remito' : 'factura'} ` +
        `${pointOfSale}-${number} de ${supplier.tradeName} en la sucursal ${duplicate.branch.name}. ` +
        'Si aquella carga estuvo mal, rechazala primero y volvé a cargar esta.',
    );
  }

  const total = money(input.printed.total ?? report.computed.totalCost);
  const paymentMethod = formaElegida;

  /*
   * --- Asociación al catálogo, resuelta acá y no en el navegador -----------
   *
   * Cada renglón que se pueda reconocer con seguridad tiene que quedar
   * **asociado y persistido**, no sólo reconocido de paso durante la lectura.
   *
   * Antes se guardaba lo que mandara la pantalla, y la pantalla manda null en
   * cuanto el operador no eligió el producto a mano. El resultado era una
   * compra perfectamente validada que después no existía para el reporte por
   * producto: la factura de Errecalde traía dos quesos Sardo y el reporte de
   * "Queso Sardo" devolvía cero kilos y cero pesos, porque los movimientos
   * habían quedado con productId nulo.
   *
   * La alternativa —que el reporte adivine cada vez que se lo abre— sería peor:
   * la misma compra podría clasificarse distinto según cuándo se mire, y el
   * catálogo cambia. La compra se clasifica una vez, al confirmarse, y queda.
   *
   * Sólo se completa lo que el operador dejó vacío: una elección humana nunca
   * se pisa. Y sólo cuando el reconocimiento es inequívoco; si hay empate, el
   * renglón queda sin asociar para que lo resuelva una persona.
   */
  const reconocidos = await matchItemsToProducts(costed, supplier.id);

  /*
   * Qué renglones no son mercadería.
   *
   * Se resuelve antes de escribir nada y con los códigos configurados de ESTE
   * proveedor. Un gasto no lleva artículo aunque el reconocimiento le encuentre
   * uno parecido: es la clasificación la que manda, no el parecido.
   */
  const codigosDeGasto = indicePorCodigo(
    (
      await prisma.supplierExpenseCode.findMany({
        where: { supplierId: supplier.id },
        select: { supplierCode: true, kind: true, unit: true, label: true },
      })
    ).map((c) => c as unknown as CodigoDeGasto),
  );
  const gastoDeCadaRenglon = renglonesNormalizados.map((source) =>
    clasificarRenglon(
      { expenseKind: source.expenseKind ?? null, supplierCode: source.supplierCode },
      codigosDeGasto,
    ),
  );

  /*
   * --- Los pesos de la recepción -----------------------------------------
   *
   * El servidor resuelve el neto con la MISMA cuenta que la vista previa del
   * celular (`src/lib/domain/pesos.ts`): si las dos no coincidieran, la
   * pantalla mostraría un neto y el inventario guardaría otro.
   *
   * Un peso con problemas frena la confirmación acá, con el renglón y el campo
   * nombrados, en vez de entrar al libro como un número cualquiera.
   */
  const pesosDeCadaRenglon = renglonesNormalizados.map((source, i) => {
    const texto = (valor: MoneyInput) => {
      if (valor == null || String(valor).trim() === '') return null;
      return aCanonico(valor);
    };
    const netoDeclarado = texto(source.receivedWeightKg);
    const bruto = texto(source.grossWeightKg);
    const tara = texto(source.tarePerPackageKg);
    const base = source.invoicedWeightBasis ?? null;
    const esGasto = Boolean(gastoDeCadaRenglon[i].kind);

    const vacio = {
      receivedWeightKg: null as string | null,
      grossWeightKg: null as string | null,
      tarePerPackageKg: null as string | null,
      invoicedWeightBasis: null as 'NETO' | 'BRUTO' | null,
      invoicedWeightIsMeasured: false,
      weightOrigin: null as string | null,
      weightCorrectionReason: null as string | null,
    };

    if (netoDeclarado === null && bruto === null && tara === null && base === null) return vacio;

    if (esGasto || source.unit !== 'KG') {
      throw new ValidationError(
        `Revisá el renglón ${source.lineNumber}: los pesos de recepción son sólo para mercadería facturada por kilo.`,
      );
    }

    /* Con bruto medido, el neto que llega es una corrección del calculado. */
    const resuelto = resolverPeso({
      basePesoFacturado: base,
      pesoFacturadoKg: texto(source.totalWeightKg) ?? aCanonico(source.quantity),
      elPesoFacturadoEsLoPesado: source.invoicedWeightIsMeasured === true,
      bultos: source.pieceCount ?? null,
      taraPorBultoKg: tara,
      brutoMedidoKg: bruto,
      netoMedidoKg: bruto === null ? netoDeclarado : null,
      netoCorregidoKg: bruto === null ? null : netoDeclarado,
      motivoDeLaCorreccion: source.weightCorrectionReason ?? null,
      recepcionPositiva: true,
    });

    if (resuelto.problemas.length > 0) {
      const p = resuelto.problemas[0]!;
      throw new ValidationError(`Revisá el renglón ${source.lineNumber}: ${p.message}`);
    }

    return {
      receivedWeightKg: resuelto.netoRealKg,
      grossWeightKg: bruto,
      tarePerPackageKg: tara,
      invoicedWeightBasis: base,
      invoicedWeightIsMeasured: source.invoicedWeightIsMeasured === true,
      weightOrigin: resuelto.origen,
      weightCorrectionReason: source.weightCorrectionReason?.trim() || null,
    };
  });
  const pesosRecibidos = pesosDeCadaRenglon.map((p) => p.receivedWeightKg);

  const productoDeCadaRenglon = renglonesNormalizados.map((source, i) => {
    // Un gasto no tiene artículo, y no se le busca uno.
    if (gastoDeCadaRenglon[i].kind) return null;
    if (source.productId) return source.productId;
    const reconocido = reconocidos[i];
    return reconocido && reconocido.productId ? reconocido.productId : null;
  });
  const metodoDeCadaRenglon = renglonesNormalizados.map((source, i) => {
    if (source.productId) {
      if (source.learnAlias) return 'MANUAL';
      // El método con el que ya venía, si lo trae: no se degrada a "ALIAS" por
      // haber pasado otra vez por acá.
      return source.matchMethod || 'ALIAS';
    }
    return reconocidos[i]?.productId ? (reconocidos[i].method ?? 'NONE') : 'NONE';
  });

  /*
   * --- La mercadería que va a entrar a Control de Stock -------------------
   *
   * Se resuelve **antes** de escribir, y lo que impida un solo renglón frena la
   * compra entera. Aplicar cinco de seis deja una compra a medias en dos
   * aplicaciones distintas: la diferencia no se ve en ninguna pantalla y
   * aparece semanas después como un faltante sin explicación.
   *
   * Los artículos se resuelven por PLU, que es la identidad que define Control
   * de Stock. Nunca por parecido del nombre, y nunca creando uno nuevo para
   * salir del paso: eso repartiría las existencias del mismo queso entre dos
   * fichas.
   */
  const productosDelIngreso = await prisma.product.findMany({
    where: {
      id: { in: [...new Set(productoDeCadaRenglon.filter((id): id is string => id !== null))] },
    },
    select: { id: true, internalCode: true, purchaseUnit: true },
  });
  const productoPorId = new Map(productosDelIngreso.map((p) => [p.id, p]));

  const sucursalDelComprobante = await prisma.branch.findUnique({
    where: { id: document.branchId },
    select: { id: true, code: true, name: true, stockKey: true },
  });
  const destino = resolverDestino(sucursalDelComprobante);
  if (!destino.ok) throw new ValidationError(destino.motivo);

  const plan = planDeIngresos(
    renglonesNormalizados.map((source, i): RenglonParaStock => {
      const productId = productoDeCadaRenglon[i];
      const producto = productId ? productoPorId.get(productId) : undefined;
      return {
        // El identificador del renglón se conoce recién al crearlo; acá se usa
        // el índice y se reemplaza adentro de la transacción.
        documentItemId: String(i),
        lineNumber: i + 1,
        description: source.description,
        quantity: costed[i].quantity.toString(),
        unit: costed[i].unit,
        producto: producto
          ? { id: producto.id, plu: producto.internalCode, purchaseUnit: producto.purchaseUnit }
          : null,
        esGasto: gastoDeCadaRenglon[i].kind !== null,
      };
    }),
  );

  /*
   * Un renglón de mercadería sin artículo ya lo frena la vista previa. Acá se
   * vuelve a mirar porque el servidor no puede confiar en la pantalla, y
   * porque los otros dos impedimentos —PLU vacío, unidad incompatible— no se
   * ven desde afuera.
   */
  if (plan.impedimentos.length > 0) {
    throw new ValidationError(
      `La mercadería no se puede ingresar a Control de Stock. ${plan.impedimentos
        .map((i) => i.motivo)
        .join(' ')}`,
    );
  }

  // --- Escritura transaccional -------------------------------------------
  const result = await prisma.$transaction(async (tx) => {
    // Se rehacen renglones y movimientos: confirmar dos veces no duplica nada.
    await tx.purchaseMovement.deleteMany({ where: { documentId: document.id } });
    await tx.documentItem.deleteMany({ where: { documentId: document.id } });
    await tx.documentTaxLine.deleteMany({ where: { documentId: document.id } });

    await tx.document.update({
      where: { id: document.id },
      data: {
        supplierId: supplier.id,
        docType: input.docType ?? 'FACTURA',
        letter: normalizarLetra(input.letter),
        /*
         * Para qué se compró. `ENTREGA_DIRECTA` por omisión, que es el modo de
         * siempre: así una carga que no lo informa se comporta igual que antes.
         */
        purchaseMode: input.purchaseMode ?? 'ENTREGA_DIRECTA',
        pointOfSale,
        number,
        fullNumber: `${pointOfSale}-${number}`,
        issueDate,
        ...printedToColumns(input.printed),
        status: 'VALIDADO',
        // Recién ahora el comprobante se queda con el número.
        dedupeKey: 'ACTIVE',
        checkState: forced ? 'DIFERENCIA' : report.state,
        checkReport: report as unknown as Prisma.InputJsonValue,
        // Copia de las condiciones vigentes al momento de la carga: si mañana
        // cambia el plazo del proveedor, esta factura conserva el suyo.
        appliedTermType: input.payment?.term?.termType ?? conditions.term?.termType ?? null,
        appliedTermDays: input.payment?.term?.days ?? conditions.term?.days ?? null,
        appliedPaymentMethod: paymentMethod ?? conditions.term?.paymentMethod ?? null,
        appliedIvaRate: conditions.tax?.ivaRate ?? null,
        appliedIibbRate: conditions.tax?.iibbRate ?? null,
        // El vencimiento del comprobante, no la fecha que alguien eligió para pagarlo.
        appliedDueDate: vencimientoDelComprobante,
        validatedById: user.id,
        validatedAt: new Date(),
        voidReason: forced ? input.override!.reason.trim() : null,
      },
    });

    const createdItems: { id: string }[] = [];
    for (let i = 0; i < costed.length; i++) {
      const item = costed[i];
      createdItems.push(
        await tx.documentItem.create({
          data: {
            documentId: document.id,
            ...itemToColumns(item),
            receivedWeightKg: pesosRecibidos[i],
            grossWeightKg: pesosDeCadaRenglon[i].grossWeightKg,
            tarePerPackageKg: pesosDeCadaRenglon[i].tarePerPackageKg,
            invoicedWeightBasis: pesosDeCadaRenglon[i].invoicedWeightBasis,
            invoicedWeightIsMeasured: pesosDeCadaRenglon[i].invoicedWeightIsMeasured,
            weightOrigin: pesosDeCadaRenglon[i].weightOrigin as
              | 'BRUTO_MENOS_TARA'
              | 'NETO_MEDIDO'
              | 'NETO_CORREGIDO'
              | 'SIN_MEDICION'
              | null,
            weightCorrectionReason: pesosDeCadaRenglon[i].weightCorrectionReason,
            /*
             * La unidad de un gasto sale de su configuración, no del papel.
             *
             * La columna «Cantidad» de Ezra imprime 3,000 para tres bolsas
             * igual que imprime 4,240 para kilos de queso, así que la lectura
             * las trae todas en kilos. Tres bolsas no son tres kilos.
             */
            ...(gastoDeCadaRenglon[i].unit ? { unit: gastoDeCadaRenglon[i].unit! } : {}),
            productId: productoDeCadaRenglon[i],
            matchMethod: metodoDeCadaRenglon[i],
            expenseKind: gastoDeCadaRenglon[i].kind,
          },
        }),
      );
    }

    /*
     * Las percepciones se reescriben con el desglose que trajo la lectura.
     *
     * Antes se rearmaban siempre desde el total impreso, así que un comprobante
     * de Errecalde —que discrimina "Percepción IVA RG 5329 $114.914,02" y
     * "Percepción IIBB Buenos Aires $67.033,18"— quedaba guardado con un solo
     * renglón de $181.947,20 al confirmarlo. El desglose se usaba para repartir
     * el costo entre los artículos y después se tiraba.
     *
     * Eso es plata que el papel discrimina y el comprobante guardado ya no: dos
     * percepciones distintas se declaran y se compensan distinto, y a fin de mes
     * hay que poder decir cuánto fue de cada una sin volver a abrir la foto. Se
     * conserva el desglose cuando suma el total impreso; si no cuadra, se cae al
     * renglón único, que es lo único que se puede afirmar.
     */
    await createTaxLines(tx, document.id, {
      ivaLines: buildIvaLines(input.printed, conditions.tax?.ivaRate),
      perceptionLines:
        percepcionesParaGuardar ?? buildPerceptionLines(input.printed, conditions.tax?.iibbRate),
    });

    // Movimientos de compra e historial de costos.
    for (let i = 0; i < costed.length; i++) {
      const item = costed[i];
      const documentItem = createdItems[i];
      // El mismo producto que quedó en el renglón: el movimiento y el renglón
      // no pueden discrepar, porque el reporte mira el movimiento y la pantalla
      // del comprobante mira el renglón.
      const productId = productoDeCadaRenglon[i];

      /*
       * Un gasto no mueve mercadería, así que no deja movimiento de compra.
       *
       * Su importe no se pierde: sigue dentro del total del comprobante y de
       * lo que se le debe al proveedor. Tampoco se reparte entre los artículos
       * —eso sería una decisión contable que nadie tomó— así que el costo de
       * los cinco productos queda exactamente como si la bolsa no estuviera.
       */
      if (gastoDeCadaRenglon[i].kind) continue;

      await tx.purchaseMovement.create({
        data: {
          documentId: document.id,
          documentItemId: documentItem.id,
          productId,
          supplierId: supplier.id,
          branchId: document.branchId,
          date: issueDate,
          description: item.description,
          quantity: item.quantity.toString(),
          unit: item.unit,
          pieceCount: item.pieceCount,
          weightKg: item.totalWeightKg?.toString() ?? null,
          avgPieceWeightKg: item.avgPieceWeightKg?.toString() ?? null,
          unitNetPrice: item.unitNetPrice.toString(),
          discountAmount: item.discountAmount.toString(),
          netAmount: item.netAmount.toString(),
          ivaAmount: item.ivaAmount.toString(),
          perceptionAmount: item.perceptionAmount.toString(),
          totalCost: item.totalCost.toString(),
          unitCost: item.unitCost.toString(),
        },
      });

      if (productId) {
        await writeCostHistory(tx, {
          productId,
          supplierId: supplier.id,
          branchId: document.branchId,
          documentId: document.id,
          date: issueDate,
          unitNetPrice: item.unitNetPrice,
          unitCost: item.unitCost,
        });

        if (renglonesNormalizados[i].learnAlias) {
          await learnProductAlias(tx, {
            productId,
            supplierId: supplier.id,
            supplierCode: item.supplierCode,
            description: item.description,
          });
        }
      }
    }

    /*
     * La mercadería **no se anota en ninguna bandeja**. La integración de
     * escritura con Control de Stock está retirada y el módulo de stock propio
     * todavía no está activado, así que aplicar una compra registra costos,
     * deuda y pagos, y nada más.
     *
     * El plan se sigue calculando igual, y no por prolijidad: sus impedimentos
     * —renglón de mercadería sin artículo, PLU vacío, unidad incompatible—
     * frenan la compra más arriba, y sus ingresos son lo que la vista previa
     * muestra como impacto futuro. Lo único que se retiró es la escritura.
     *
     * Si algún día vuelve a anotarse, los identificadores de renglón recién
     * existen acá adentro, así que el plan se recorre emparejado con
     * `createdItems` y la anotación va en ESTA transacción: anotarla afuera
     * dejaría la mercadería pagada acá y ausente allá tras una caída en el
     * medio.
     */
    if (seAnotanIngresosEnLaBandeja()) {
      await anotarIngresos(tx, {
        documentId: document.id,
        branchId: document.branchId,
        supplierId: supplier.id,
        requestedById: user.id,
        occurredAt: issueDate,
        ingresos: plan.ingresos.map((ingreso) => ({
          ...ingreso,
          documentItemId: createdItems[Number(ingreso.documentItemId)].id,
        })),
      });
    }

    /*
     * Agenda de pago. Vencer y pagar son eventos distintos: acá sólo se agenda.
     *
     * La fila se crea siempre, también cuando nadie decidió todavía cuándo
     * pagar: con `dueDate` nulo y estado PENDIENTE_DE_PROGRAMACION. Es lo que
     * hace que la factura del operador aparezca en Pagos en vez de quedar
     * esperando que alguien se acuerde de buscarla entre los comprobantes. Una
     * deuda que existe y no figura en la agenda es una deuda que se paga tarde.
     */
    const status = computePaymentStatus({ dueDate, plannedAmount: total, paidAmount: 0 });
    /*
     * Con "factura contra factura" la fecha queda marcada como provisoria.
     *
     * No es un detalle cosmético: mientras la próxima factura no llegue, esa
     * fecha es una estimación de cuándo pasa el camión, y en la agenda tiene que
     * poder distinguirse de las que salen de un plazo acordado. Cuando llega la
     * factura siguiente se confirma contra su fecha real y deja de ser
     * provisoria.
     */
    const provisoria = dueDate && conditions.term ? esFechaProvisoria(conditions.term) : false;

    /*
     * Lo que se decidió ahora, o lo que ya estaba decidido. Nunca el borrado.
     *
     * Si esta confirmación programa el pago, manda ella. Si no, y había una
     * agenda previa con fecha, se conserva íntegra: fecha, forma, marca de
     * provisoria y observaciones. Recalcular el estado contra esa fecha
     * conservada es lo que mantiene coherente el historial.
     */
    const conservaLaAgendaPrevia = !seProgramaElPago && Boolean(agendaPrevia?.dueDate);
    const agenda = conservaLaAgendaPrevia
      ? {
          dueDate: agendaPrevia!.dueDate,
          dueDateProvisional: agendaPrevia!.dueDateProvisional,
          plannedPaymentMethod: agendaPrevia!.plannedPaymentMethod,
          notes: agendaPrevia!.notes,
          status: computePaymentStatus({
            dueDate: agendaPrevia!.dueDate,
            plannedAmount: total,
            paidAmount: agendaPrevia!.paidAmount.toString(),
          }),
        }
      : {
          dueDate,
          dueDateProvisional: provisoria,
          plannedPaymentMethod: paymentMethod,
          notes: input.payment?.notes ?? null,
          status,
        };

    /*
     * UN REMITO NO SE PAGA. La deuda nace de la factura.
     *
     * Antes se agendaba el pago de cualquier comprobante, y un remito con
     * importes más la factura de la misma mercadería dejaban la deuda duplicada:
     * dos agendas y el doble en el saldo del proveedor. El remito documenta que
     * llegó mercadería; lo que se debe lo dice la factura.
     */
    const esRemito = (input.docType ?? 'FACTURA') === 'REMITO';
    const schedule = esRemito ? null : await tx.paymentSchedule.upsert({
      where: { documentId: document.id },
      update: {
        ...agenda,
        plannedAmount: total.toString(),
      },
      create: {
        documentId: document.id,
        ...agenda,
        plannedAmount: total.toString(),
        paidAmount: '0',
      },
    });

    /*
     * Antes de cerrar: que lo derivado haya quedado completo.
     *
     * Un comprobante VALIDADO cuyas estructuras derivadas quedaron a medias es
     * lo peor de los dos mundos: existe, se puede pagar, aparece en los
     * listados, y para Compras, Precios o la agenda no existe. Nadie lo nota
     * hasta que alguien busca un artículo y le dan cero kilos sobre una compra
     * que sí hizo.
     *
     * Se comprueba acá adentro, con la transacción abierta, para que fallar
     * signifique no guardar nada. Guardar y avisar después dejaría exactamente
     * el estado que esto viene a impedir.
     */
    await verificarDerivados(
      tx,
      document.id,
      costed.length,
      toDecimal(report.computed.totalCost),
      esRemito ? { agendasEsperadas: 0 } : {},
    );

    /*
     * Y el evento para Contabilidad, en esta misma transacción.
     *
     * Acá adentro y no después: el evento y el comprobante son el mismo hecho,
     * y si el proceso se cae entre guardar uno y encolar el otro, Contabilidad
     * nunca se enteraría de una factura que existe. Encolarlo es escribir una
     * fila en nuestra base; **el envío ocurre aparte**, así que esta
     * transacción no espera a nadie y Contabilidad no puede impedir que
     * Pueyrredón cargue una compra.
     *
     * Apagado por omisión: sin `CONTABILIDAD_EVENTOS_URL` no se encola nada y
     * esto no cambia en nada lo que hace el servicio.
     *
     * ACÁ VA SÓLO EL EVENTO DE COMPRAS: la obligación con el proveedor.
     *
     * La recepción de mercadería NO se emite desde acá. Se emitía, leyendo
     * `PurchaseMovement`, y estaba mal: un remito deja movimientos y la factura
     * que lo cubre deja los suyos, así que la misma mercadería salía informada
     * dos veces. Medido: un remito dejaba 1 PurchaseMovement y emitía su
     * RECEPCION_APLICADA, y después la factura emitía otra.
     *
     * Ahora la recepción se emite donde se registra de verdad, en
     * `stock-erp-recepcion.ts`, desde el libro de Stock ERP. Un remito y su
     * factura aplican UNA recepción, y el vínculo `StockDeliveryLink` es lo que
     * permite saber que la mercadería de la factura ya entró.
     */
    if (sePublicaAContabilidad()) {
      await encolarFacturaParaContabilidad(tx, document.id);
    }

    /*
     * La suba de costo, para que la decidan los propietarios.
     *
     * Se detecta acá, dentro de la transacción, comparando contra el último
     * precio **efectivamente abonado**. No frena nada: el operador ya guardó, y
     * una suba no es un error de carga. Y no toca el precio de venta, que es de
     * Ventas: lo único que deja es el aviso.
     */
    await detectarSubasDeCosto(tx, document.id, user.id);

    /*
     * Y el costo hacia Ventas, por la misma bandeja persistente.
     *
     * Apagado hasta que alguien verifique `compras.catalogo` v1 contra el
     * receptor: la bandeja guarda el sobre firmado y no lo rearma al
     * reintentar, así que encolar con la forma equivocada dejaría eventos
     * rechazados para siempre con la clave tomada.
     */
    if (sePublicaAVentas()) {
      await encolarCostosParaVentas(tx, document.id);
    }

    return { scheduleId: schedule?.id ?? null, dueDate: schedule?.dueDate ?? null };
  });

  /*
   * Y se intenta mandarlo YA, sin hacer esperar a quien guardó.
   *
   * El evento queda encolado dentro de la transacción, que es lo que garantiza
   * que no se pierda. Pero encolado no es enviado, y hasta ahora la bandeja
   * sólo se vaciaba cuando alguien llamaba a la ruta de envío: en un plan
   * gratuito, donde el servicio se duerme, eso quiere decir que una factura
   * podía quedar días sin llegar a Contabilidad sin que nada lo delatara.
   *
   * Tres decisiones, y las tres importan:
   *
   *  - va DESPUÉS del commit, no adentro: si el envío entrara en la
   *    transacción, una red lenta alargaría el bloqueo sobre las filas de la
   *    compra, y un fallo del receptor desharía una compra que ya está bien
   *    guardada;
   *  - NO se espera el resultado: quien guardó la factura no tiene por qué
   *    mirar una pantalla girando mientras hablamos con otro sistema;
   *  - un fallo NO se propaga. El evento se queda PENDIENTE con su próximo
   *    intento, que es exactamente lo que la bandeja existe para hacer. Que
   *    Contabilidad esté caída no puede volverse un error al guardar una
   *    compra.
   *
   * La red de seguridad sigue siendo la ruta de envío: esto acelera el caso
   * normal, no reemplaza al que reintenta.
   */
  if (sePublicaAContabilidad() && enviaAlConfirmar()) {
    void enviarPendientes().catch(() => {
      /* La bandeja reintenta. Un fallo acá no es asunto de quien guardó. */
    });
  }

  /*
   * Y el asiento de lo que una persona corrigió respecto de lo leído.
   *
   * Lo calcula el SERVIDOR comparando lo persistido contra lo que llegó. No se
   * le pregunta al navegador cuál era el valor original: el navegador es
   * exactamente quien acaba de cambiarlo, y una auditoría que le crea al que
   * hizo el cambio no audita nada.
   *
   * Va aparte del asiento de confirmación porque «se confirmó el comprobante» y
   * «se cambiaron estos siete valores respecto de lo leído» son dos preguntas
   * distintas, y la segunda es la que hay que poder contestar meses después
   * cuando alguien discute un costo.
   *
   * No pide motivo. Obligar a justificar cada campo haría impracticable cargar
   * una factura de veintitrés renglones, que es el caso que la revisión manual
   * existe para resolver; el motivo sigue siendo obligatorio donde ya lo era,
   * que es forzar una validación.
   */
  const correcciones = correccionesManuales({
    encabezadoGuardado: {
      supplierId: document.supplierId,
      docType: document.docType,
      letter: document.letter,
      pointOfSale: document.pointOfSale,
      number: document.number,
      issueDate: document.issueDate ? toISODate(toDateOnly(document.issueDate)) : null,
      netTotal: document.netTotal,
      ivaTotal: document.ivaTotal,
      perceptionsTotal: document.perceptionsTotal,
      total: document.total,
    },
    encabezadoEnviado: {
      supplierId: input.supplierId,
      docType: input.docType ?? 'FACTURA',
      letter: normalizarLetra(input.letter),
      pointOfSale,
      number,
      issueDate: input.issueDate,
      netTotal: input.printed.netTotal ?? null,
      ivaTotal: input.printed.ivaTotal ?? null,
      perceptionsTotal: input.printed.perceptionsTotal ?? null,
      total: input.printed.total ?? null,
    },
    renglonesGuardados,
    renglonesEnviados: input.items.map((i) => ({
      lineNumber: i.lineNumber,
      supplierCode: i.supplierCode ?? null,
      description: i.description ?? null,
      quantity: i.quantity ?? null,
      unit: i.unit ?? null,
      unitNetPrice: i.unitNetPrice ?? null,
      receivedWeightKg: i.receivedWeightKg ?? null,
      discountPct: i.discountPct ?? null,
      ivaRate: i.ivaRate ?? null,
      productId: i.productId ?? null,
      expenseKind: i.expenseKind ?? null,
    })),
  });

  if (correcciones.huboCorrecciones) {
    await recordAudit({
      userId: user.id,
      action: AUDIT_ACTIONS.DOCUMENT_CORRECTED,
      entity: 'Document',
      entityId: document.id,
      before: {
        origen: 'lo que estaba guardado de la lectura',
        renglones: renglonesGuardados.length,
      },
      after: {
        comprobante: `${pointOfSale}-${number}`,
        campos: correcciones.campos,
        renglonesAgregados: correcciones.renglonesAgregados,
        renglonesQuitados: correcciones.renglonesQuitados,
        asociacionesCambiadas: correcciones.asociacionesCambiadas,
        clasificacionesCambiadas: correcciones.clasificacionesCambiadas,
      },
    });
  }

  await recordAudit({
    userId: user.id,
    action: forced ? AUDIT_ACTIONS.DOCUMENT_OVERRIDDEN : AUDIT_ACTIONS.DOCUMENT_CONFIRMED,
    entity: 'Document',
    entityId: document.id,
    reason: forced ? input.override!.reason.trim() : null,
    after: {
      proveedor: supplier.tradeName,
      comprobante: `${pointOfSale}-${number}`,
      total: total.toString(),
      renglones: costed.length,
      estado: report.state,
      /*
       * Las dos fechas, por su nombre, en el asiento.
       *
       * `vencimiento` es del comprobante y sale del plazo del proveedor;
       * `fechaDePago` es la que se decidió, y puede no haberse decidido. Antes
       * había un solo campo llamado «vencimiento» que guardaba la segunda, así
       * que la auditoría de una factura pagada tarde decía que vencía el día en
       * que se eligió pagarla.
       */
      vencimiento: vencimientoDelComprobante
        ? vencimientoDelComprobante.toISOString().slice(0, 10)
        : null,
      fechaDePago: result.dueDate ? result.dueDate.toISOString().slice(0, 10) : null,
      pagoProgramado: result.dueDate ? 'sí' : 'no: pendiente de programación',
      /*
       * Las advertencias quedan escritas en el asiento, no sólo en el informe.
       *
       * Un comprobante se puede validar con advertencias —un renglón cuyo
       * importe no entró en el recorte, centavos conciliados, una relectura que
       * hizo falta—, y eso está bien: son cosas que no impiden pagar. Pero
       * tienen que poder buscarse después sin abrir el comprobante uno por uno,
       * porque son justamente las que uno quiere revisar cuando algo no cuadra
       * a fin de mes.
       */
      advertencias: report.checks.filter((c) => c.severity === 'WARN').map((c) => c.label),
      /*
       * Qué quedó sin cerrar, cuando se forzó el guardado.
       *
       * El motivo dice por qué alguien decidió guardarlo igual; esto dice qué
       * era lo que no cerraba, con el concepto y la plata. Sin eso, el asiento
       * de un forzado deja constancia de la decisión pero no de aquello sobre
       * lo que se decidió, y seis meses después nadie puede reconstruir si la
       * excepción estuvo bien tomada.
       *
       * Va sólo en los forzados: en un guardado normal no hay ninguna
       * diferencia pendiente, y una lista vacía en cada asiento es ruido.
       */
      ...(forced
        ? {
            diferenciasPendientes: report.checks
              .filter((c) => c.severity === 'ERROR')
              .map((c) => ({
                control: c.label,
                esperado: c.expected ?? null,
                leido: c.actual ?? null,
                diferencia: c.difference ?? null,
                detalle: c.message,
              })),
          }
        : {}),
    },
  });

  return {
    documentId: document.id,
    report,
    paymentScheduleId: result.scheduleId,
    // La de la agenda, que puede ser la que ya estaba decidida y se conservó.
    dueDate: result.dueDate,
    forced,
  };
}

function buildIvaLines(printed: PrintedSummary, rate?: string) {
  if (printed.ivaTotal === null || printed.ivaTotal === undefined) return [];
  return [
    {
      label: rate ? `IVA ${toDecimal(rate).times(100).toString()} %` : 'IVA',
      rate: rate ?? '0',
      base: printed.netTotal !== undefined && printed.netTotal !== null ? String(printed.netTotal) : null,
      amount: String(printed.ivaTotal),
    },
  ];
}

function buildPerceptionLines(printed: PrintedSummary, rate?: string) {
  if (printed.perceptionsTotal === null || printed.perceptionsTotal === undefined) return [];
  if (toDecimal(printed.perceptionsTotal).isZero()) return [];
  return [
    {
      label: rate ? `Percepción IIBB ${toDecimal(rate).times(100).toString()} %` : 'Percepciones',
      rate: rate ?? '0',
      base: printed.netTotal !== undefined && printed.netTotal !== null ? String(printed.netTotal) : null,
      amount: String(printed.perceptionsTotal),
    },
  ];
}

async function writeCostHistory(
  tx: Prisma.TransactionClient,
  input: {
    productId: string;
    supplierId: string;
    branchId: string;
    documentId: string;
    date: Date;
    unitNetPrice: Decimal;
    unitCost: Decimal;
  },
) {
  const previous = await tx.costHistory.findFirst({
    where: { productId: input.productId, date: { lte: input.date } },
    orderBy: [{ date: 'desc' }, { createdAt: 'desc' }],
  });

  const previousUnitCost = previous ? toDecimal(previous.unitCost.toString()) : null;
  const delta = previousUnitCost ? input.unitCost.minus(previousUnitCost) : null;
  const deltaPct =
    previousUnitCost && previousUnitCost.gt(0) ? delta!.div(previousUnitCost) : null;

  await tx.costHistory.create({
    data: {
      productId: input.productId,
      supplierId: input.supplierId,
      branchId: input.branchId,
      documentId: input.documentId,
      date: input.date,
      unitNetPrice: input.unitNetPrice.toString(),
      unitCost: input.unitCost.toString(),
      previousUnitCost: previousUnitCost?.toString() ?? null,
      deltaAmount: delta?.toString() ?? null,
      deltaPct: deltaPct?.toDecimalPlaces(6).toString() ?? null,
    },
  });
}

/**
 * Que lo que la confirmación deriva del comprobante haya quedado entero.
 *
 * Son las cinco cosas de las que dependen las otras pantallas. Ninguna es una
 * comprobación teórica: cada una corresponde a una forma concreta en que la
 * factura quedaría invisible para una parte de la aplicación.
 */
export async function verificarDerivados(
  tx: Prisma.TransactionClient,
  documentId: string,
  renglonesEsperados: number,
  totalDelComprobante: Decimal,
  /*
   * Qué se espera encontrar cuando el comprobante no es una factura.
   *
   * Una nota de crédito no se paga, así que no tiene agenda; y ajusta el costo
   * sólo de los renglones que corrigen precio, no de los que documentan una
   * devolución, así que sus entradas de costo son menos que sus renglones
   * asociados. Los valores por omisión son los de una factura, que es lo que
   * esta comprobación viene cuidando desde siempre.
   */
  esperado: { agendasEsperadas?: number; costosEsperados?: number } = {},
): Promise<void> {
  const falla = (motivo: string): never => {
    throw new AppError(
      `El comprobante no se guardó: ${motivo}. No se registró nada, para no dejarlo ` +
        'validado a medias.',
      { status: 500, code: 'DERIVADOS_INCOMPLETOS' },
    );
  };

  const renglones = await tx.documentItem.findMany({
    where: { documentId },
    select: { id: true, productId: true, expenseKind: true, totalCost: true },
  });
  if (renglones.length !== renglonesEsperados) {
    falla(`se esperaban ${renglonesEsperados} renglones y quedaron ${renglones.length}`);
  }

  /*
   * Los renglones que son gasto —las bolsas, un flete— se cuentan aparte.
   *
   * Se pagan igual y están en el comprobante, pero no mueven mercadería, así
   * que no les corresponde un movimiento de compra. Contarlos con los demás
   * haría fallar una factura correcta.
   */
  const mercaderia = renglones.filter((r) => r.expenseKind === null);
  const gastos = renglones.filter((r) => r.expenseKind !== null);

  // 1. Un movimiento de compra por renglón de mercadería: es lo que lee Compras.
  const movimientos = await tx.purchaseMovement.findMany({
    where: { documentId },
    select: { documentItemId: true, productId: true, totalCost: true },
  });
  if (movimientos.length !== mercaderia.length) {
    falla(
      `hay ${mercaderia.length} renglones de mercadería y ${movimientos.length} ` +
        'movimientos de compra',
    );
  }

  // 1 bis. Y ninguno de esos movimientos puede ser de un renglón de gasto.
  const esGasto = new Set(gastos.map((r) => r.id));
  if (movimientos.some((m) => esGasto.has(m.documentItemId ?? ''))) {
    falla('un renglón clasificado como gasto dejó un movimiento de mercadería');
  }

  // 2. Y el producto de cada movimiento es el de su renglón: el reporte mira el
  //    movimiento y la pantalla del comprobante mira el renglón, y no pueden
  //    decir cosas distintas.
  const productoDelRenglon = new Map(renglones.map((r) => [r.id, r.productId]));
  for (const movimiento of movimientos) {
    const esperado = productoDelRenglon.get(movimiento.documentItemId ?? '');
    if (esperado !== movimiento.productId) {
      falla('un movimiento de compra quedó con un producto distinto al de su renglón');
    }
  }

  // 3. Historial de costos para todo lo que quedó asociado: es lo que lee
  //    Precios. Sin esto el artículo existe y no tiene costo.
  const asociados = esperado.costosEsperados ?? mercaderia.filter((r) => r.productId).length;
  const costos = await tx.costHistory.count({ where: { documentId } });
  if (costos !== asociados) {
    falla(`se esperaban ${asociados} entradas de costo y quedaron ${costos}`);
  }

  // 4. La agenda de pago: es lo que lee Pagos. Una factura tiene exactamente
  //    una; una nota de crédito, ninguna, porque no se paga: se descuenta.
  const agendasEsperadas = esperado.agendasEsperadas ?? 1;
  const agendas = await tx.paymentSchedule.count({ where: { documentId } });
  if (agendas !== agendasEsperadas) {
    falla(`quedaron ${agendas} agendas de pago y tiene que haber ${agendasEsperadas}`);
  }

  /*
   * 5. Y la suma de los movimientos es el total del comprobante.
   *
   * Se compara contra el total **calculado** y no contra el impreso. Cuando el
   * comprobante cierra son el mismo número; cuando un administrador lo fuerza
   * son distintos a propósito —de eso se trata forzar— y comparar contra el
   * impreso haría fallar justamente el caso que la anulación administrativa
   * existe para permitir. Lo que se quiere detectar acá es un movimiento que
   * falta o que se duplicó, y para eso el calculado es la referencia correcta.
   *
   * El reparto de impuestos entre artículos deja un residuo de centavos que se
   * asigna de forma determinística, así que la tolerancia es de un peso.
   */
  const suma = movimientos
    .reduce((acc, m) => acc.plus(toDecimal(m.totalCost.toString())), new Decimal(0))
    /*
     * Los gastos entran en esta suma aunque no tengan movimiento.
     *
     * Es la comprobación que sostiene la promesa: lo que se le debe al
     * proveedor es la mercadería **más** las bolsas. Sumar sólo los movimientos
     * dejaría pasar un gasto que se perdió por el camino, que es plata que
     * alguien facturó y nadie va a pagar.
     */
    .plus(gastos.reduce((acc, r) => acc.plus(toDecimal(r.totalCost.toString())), new Decimal(0)));
  if (suma.minus(totalDelComprobante).abs().gt(1)) {
    falla(
      `los movimientos y los gastos suman ${suma.toFixed(2)} y el comprobante es de ` +
        `${totalDelComprobante.toFixed(2)}`,
    );
  }
}

/**
 * Aprende que este proveedor llama así —y con este código— a este producto.
 *
 * Son dos cosas distintas y se guardan como tales. La **descripción** es una
 * grafía del nombre, y de esas puede haber varias: "JAMON COCIDO MONT-BLANC" y
 * "JAMON COCIDO MONTBLANC" son el mismo fiambre escrito de dos maneras. El
 * **código** es una identificación, y de ésa hay una sola por proveedor: el
 * ART-00228 de Errecalde es el PLU 1211 y no puede ser otra cosa.
 *
 * De ahí la convención que sostiene el índice único: el código vive en una sola
 * fila de alias del producto, y las demás grafías lo dejan en nulo. Sin eso, un
 * producto con tres formas de escribirse tendría tres filas con el mismo código
 * y el índice no se podría crear.
 */
export async function learnProductAlias(
  tx: Prisma.TransactionClient,
  input: {
    productId: string;
    supplierId: string;
    supplierCode: string | null;
    description: string;
  },
) {
  const normalized = normalizeText(input.description);
  const codigo = input.supplierCode?.trim() || null;

  /*
   * El código primero, porque es lo que hace que la próxima factura se asocie
   * sola sin depender de cómo venga escrita la descripción.
   *
   * Si ese código ya está tomado por **otro** producto, no se toca nada: es el
   * conflicto que el índice impide, y resolverlo pisando lo que había sería
   * decidir por el operador a espaldas suyas. Se deja que lo arregle desde la
   * ficha del producto.
   */
  if (codigo) {
    const tomado = await tx.productAlias.findFirst({
      where: { supplierId: input.supplierId, supplierCode: codigo },
    });
    if (!tomado) {
      /*
       * La fila con esta misma grafía sirve para colgarle el código, pero sólo
       * si todavía no tiene uno.
       *
       * Un proveedor puede facturar el mismo artículo con dos códigos —la
       * muzzarella Barraza en plancha viene como ART-01611 de 10 kg y como
       * ART-82444 de 5 kg, y para Don Ginés las dos son el PLU 1317—. Si el
       * segundo código se escribiera encima del primero, el primero dejaría de
       * reconocerse y esa factura volvería a quedar sin asociar.
       *
       * Un código apunta a un artículo y a uno solo; al revés no: un artículo
       * puede tener varios códigos del mismo proveedor. La asimetría es la que
       * sostiene el índice único, y hay que respetarla en las dos direcciones.
       */
      const mismaGrafia = await tx.productAlias.findFirst({
        where: {
          productId: input.productId,
          supplierId: input.supplierId,
          normalized,
          supplierCode: null,
        },
      });
      if (mismaGrafia) {
        await tx.productAlias.update({
          where: { id: mismaGrafia.id },
          data: { supplierCode: codigo, origin: 'MANUAL' },
        });
        return;
      }

      /*
       * Si la grafía ya está usada por otro código del mismo artículo, la fila
       * nueva se identifica por el código.
       *
       * `normalized` es único por producto y proveedor, así que no puede
       * repetirse el texto. Al segundo código se le pone el propio código
       * normalizado: no va a coincidir nunca con una descripción de factura
       * —que es lo que busca el paso por grafía— y deja intacta la búsqueda por
       * código, que es para lo que existe esta fila.
       */
      const grafiaLibre = await tx.productAlias.findFirst({
        where: { productId: input.productId, supplierId: input.supplierId, normalized },
      });
      await tx.productAlias.create({
        data: {
          productId: input.productId,
          supplierId: input.supplierId,
          supplierCode: codigo,
          alias: input.description,
          normalized:
            grafiaLibre || normalized.length < 3 ? normalizeText(codigo) : normalized,
          origin: 'MANUAL',
        },
      });
      return;
    }
    if (tomado.productId !== input.productId) return;
  }

  // Sin código, o con el código ya guardado en otra fila del mismo producto:
  // queda la grafía, que es lo único que agrega.
  if (normalized.length < 3) return;
  const exists = await tx.productAlias.findFirst({
    where: { productId: input.productId, supplierId: input.supplierId, normalized },
  });
  if (exists) return;
  await tx.productAlias.create({
    data: {
      productId: input.productId,
      supplierId: input.supplierId,
      supplierCode: null,
      alias: input.description,
      normalized,
      origin: 'MANUAL',
    },
  });
}

// ---------------------------------------------------------------------------
// Anulación y rechazo
// ---------------------------------------------------------------------------

/**
 * Anula un comprobante ya confirmado. Exige motivo y queda en auditoría:
 * una factura nunca se invalida en silencio.
 */
export async function voidDocument(user: AuthUser, documentId: string, reason: string) {
  if (!hasPermission(user, PERMISSIONS.COMPROBANTES_ANULAR)) {
    throw new ForbiddenError('Sólo un administrador puede anular comprobantes.');
  }
  const clean = reason?.trim() ?? '';
  if (clean.length < 10) {
    throw new ValidationError('Explicá el motivo de la anulación (al menos 10 caracteres).');
  }

  const document = await prisma.document.findUnique({ where: { id: documentId } });
  if (!document) throw new NotFoundError('No encontramos ese comprobante.');
  if (document.status === 'ANULADO') throw new ConflictError('Ese comprobante ya está anulado.');

  await prisma.$transaction(async (tx) => {
    await tx.purchaseMovement.deleteMany({ where: { documentId } });
    await tx.paymentSchedule.updateMany({
      where: { documentId },
      data: { status: 'CANCELADO' },
    });
    await tx.document.update({
      where: { id: documentId },
      data: {
        status: 'ANULADO',
        voidReason: clean,
        voidedById: user.id,
        voidedAt: new Date(),
        // Libera el número para que se pueda volver a cargar bien.
        dedupeKey: documentId,
      },
    });

    /*
     * Y el evento para Contabilidad, en esta misma transacción.
     *
     * Después del update y no antes: el sobre lee el comprobante ya anulado
     * —necesita `voidedAt` y `voidReason`— y verifica que el estado sea ANULADO
     * antes de armarse.
     *
     * Lo que este evento NO dice: anular acá borra los movimientos de compra y
     * cancela la agenda, pero NO revierte el libro de existencias. Si el
     * comprobante tenía una recepción aplicada, la mercadería sigue en el saldo
     * de stock. Revertirla es una corrección de stock, con sus propias reglas y
     * permisos, y vive en Stock ERP: queda como etapa aparte y está escrito en
     * `encolarAnulacionParaContabilidad`.
     */
    if (sePublicaAContabilidad()) {
      await encolarAnulacionParaContabilidad(tx, documentId);
    }
  });

  await recordAudit({
    userId: user.id,
    action: AUDIT_ACTIONS.DOCUMENT_VOIDED,
    entity: 'Document',
    entityId: documentId,
    reason: clean,
    before: { estado: document.status, numero: document.fullNumber },
  });
}

/** Rechaza una carga que estuvo mal, liberando el número del comprobante. */
export async function rejectDocument(user: AuthUser, documentId: string, reason: string) {
  const document = await prisma.document.findUnique({ where: { id: documentId } });
  if (!document) throw new NotFoundError('No encontramos ese comprobante.');
  assertBranchAccess(user, document.branchId);
  if (document.status === 'VALIDADO') {
    throw new ConflictError('Este comprobante ya fue confirmado: para darlo de baja hay que anularlo.');
  }

  await prisma.document.update({
    where: { id: documentId },
    data: { status: 'RECHAZADO', dedupeKey: documentId, voidReason: reason?.trim() || null },
  });

  await recordAudit({
    userId: user.id,
    action: AUDIT_ACTIONS.DOCUMENT_REJECTED,
    entity: 'Document',
    entityId: documentId,
    reason: reason?.trim() || null,
  });
}

// ---------------------------------------------------------------------------
// Consulta
// ---------------------------------------------------------------------------

export async function getDocumentForReview(user: AuthUser, documentId: string) {
  const document = await prisma.document.findUnique({
    where: { id: documentId },
    include: {
      branch: true,
      supplier: true,
      files: { orderBy: { pageOrder: 'asc' } },
      items: { orderBy: { lineNumber: 'asc' }, include: { product: true } },
      taxLines: true,
      paymentSchedule: { include: { events: { orderBy: { createdAt: 'desc' } } } },
      ocrAttempts: { orderBy: { attemptNumber: 'asc' } },
      createdBy: { select: { id: true, name: true } },
      validatedBy: { select: { id: true, name: true } },
    },
  });
  if (!document) throw new NotFoundError('No encontramos ese comprobante.');
  assertBranchAccess(user, document.branchId);
  return document;
}

/**
 * Fecha de pago sugerida para un proveedor y una fecha de emisión.
 *
 * Devuelve `null` cuando no hay nada que sugerir, y eso pasa en dos casos: el
 * proveedor no tiene plazo configurado, o lo tiene pero no alcanza para dar una
 * fecha ("factura contra factura" sin próxima visita cargada, o fecha manual).
 *
 * Antes devolvía la fecha de emisión en los dos casos. Era el peor relleno
 * posible: proponía pagar el día en que se emitió la factura —casi siempre
 * antes de recibirla— y lo hacía con la misma cara con que presenta una fecha
 * que sale de un acuerdo, así que nada en la pantalla permitía distinguirlas.
 */
export async function suggestDueDate(supplierId: string, issueDateISO: string) {
  const issueDate = dateOnlyFromISO(issueDateISO);
  const conditions = await getSupplierConditions(supplierId, issueDate);
  const term = conditions.term;
  const proximaFactura = conditions.proximaFactura;
  /*
   * Una próxima visita ANTERIOR a la emisión no sirve para agendar.
   *
   * Pasa con el proveedor que cobra factura contra factura: la visita que
   * quedó cargada ya ocurrió, y calcular con ella da un vencimiento en el
   * pasado. Sin fecha utilizable se devuelve nulo y la pantalla lo deja vacío,
   * que es la misma regla de todo lo demás: una fecha que no eligió nadie no
   * se inventa.
   */
  const dueDate = term
    ? computeDueDate(issueDate, term, {
        proximaFactura: proximaFactura && proximaFactura >= issueDate ? proximaFactura : null,
      })
    : null;
  return { dueDate, term, conditions };
}

/**
 * Acepta un comprobante ya leído, con los datos que están guardados.
 *
 * Es la salida del callejón sin salida: un comprobante que se leyó bien queda en
 * REQUIERE_REVISION hasta que alguien lo confirma, y hasta ahora la única forma
 * de confirmarlo era terminar el asistente de carga. Si esa pantalla se cerraba
 * —se cambió de pantalla, se cortó la conexión, se dejó para después— el
 * comprobante quedaba en el detalle con dos botones: rechazar y volver. Un
 * comprobante correcto no puede tener como única salida tirarlo y sacar la foto
 * de nuevo.
 *
 * No cambia el estado a mano: **vuelve a correr todos los controles** con lo que
 * está en la base y confirma sólo si cierran. Por eso reconstruye la entrada
 * desde los renglones y los importes guardados y llama al mismo
 * `confirmDocument` que usa el asistente: si tuviera su propio camino, dentro de
 * seis meses habría dos criterios distintos para decidir si una factura cierra,
 * y el que se aplicaría dependería de por qué pantalla entró el operador.
 *
 * Las advertencias no frenan nada y no se pierden: quedan en el informe que se
 * guarda con el comprobante y en la auditoría. Lo que frena es un error.
 */
export async function acceptReadDocument(
  user: AuthUser,
  documentId: string,
  /** Lo que eligió una persona cuando el proveedor no tiene condición. */
  decision?: DecisionDePago | null,
): Promise<ConfirmResult> {
  /*
   * El permiso primero, antes de mirar el comprobante.
   *
   * `confirmDocument` lo vuelve a comprobar —es su responsabilidad y no se le
   * saca—, pero acá tiene que ir adelante de todo: si no, alguien sin permiso
   * recibe "falta el proveedor" o "falta la fecha" en vez de "no podés validar
   * comprobantes", y así se entera de cómo está el comprobante por dentro.
   */
  if (!hasPermission(user, PERMISSIONS.COMPROBANTES_VALIDAR)) {
    throw new ForbiddenError('Tu usuario no puede validar comprobantes.');
  }

  const document = await prisma.document.findUnique({
    where: { id: documentId },
    include: { items: { orderBy: { lineNumber: 'asc' } } },
  });
  if (!document) throw new NotFoundError('No encontramos ese comprobante.');
  assertBranchAccess(user, document.branchId);

  if (document.status === 'VALIDADO') {
    throw new ConflictError('Este comprobante ya está validado.');
  }
  if (document.status === 'ANULADO') {
    throw new ConflictError('Este comprobante está anulado.');
  }

  /*
   * Lo que falta para poder aceptarlo se dice por su nombre.
   *
   * Son datos del encabezado que la lectura puede no haber conseguido. Sin
   * ellos el comprobante no se puede guardar, pero el operador los puede
   * completar desde el asistente: conviene decirle cuál falta y no un genérico.
   */
  if (!document.supplierId) {
    throw new ValidationError(
      'El comprobante no tiene proveedor asignado. Abrilo desde la carga para elegirlo.',
    );
  }
  if (!document.issueDate) {
    throw new ValidationError(
      'El comprobante no tiene fecha de emisión. Abrilo desde la carga para completarla.',
    );
  }
  if (document.pointOfSale.trim() === '' || document.number.trim() === '') {
    throw new ValidationError(
      'El comprobante no tiene punto de venta o número. Abrilo desde la carga para completarlos.',
    );
  }
  if (document.items.length === 0) {
    throw new ValidationError('El comprobante no tiene ningún artículo cargado.');
  }

  /*
   * Una nota de crédito no se acepta por este camino.
   *
   * Le faltan dos decisiones que no están en el papel y que nadie puede tomar
   * por quien lo tiene delante: por qué la emitió el proveedor, y en qué
   * renglones —si en alguno— volvió mercadería. Aceptarla "con lo que está
   * guardado" significaría elegir un motivo por omisión y dar por hecho que no
   * volvió nada, que es exactamente la clase de suposición silenciosa que hay
   * que evitar en un comprobante que mueve plata y stock.
   */
  if (document.docType === 'NOTA_CREDITO') {
    throw new ValidationError(
      'Esta es una nota de crédito: abrila desde la carga para indicar el motivo y si hubo ' +
        'devolución de mercadería.',
    );
  }

  /*
   * Cuándo y cómo se paga: de la ficha del proveedor, o de quien aplica.
   *
   * Acá había una cadena de valores por omisión que terminaba en «vence el día
   * de emisión» y «Transferencia». Una factura de un proveedor sin condiciones
   * quedaba agendada y vencida el mismo día que se emitió, con una forma de
   * pago que nadie eligió. Eso es plata con fecha inventada.
   *
   * Ahora son dos caminos, los dos explícitos: si el proveedor tiene una
   * condición acordada, la fecha sale de ella y se puede reproducir; si no la
   * tiene, hace falta que alguien elija, y sin esa elección no se aplica nada.
   */
  const conditions = await getSupplierConditions(document.supplierId, document.issueDate);
  const deLaFicha = conditions.term
    ? computeDueDate(document.issueDate, conditions.term, {
        proximaFactura: conditions.proximaFactura,
      })
    : null;

  /*
   * Y un tercer camino, que es el de quien no decide pagos.
   *
   * El operador de sucursal puede aplicar la compra —revisó el comprobante,
   * sabe que cierra— y no puede programar su pago. Mandar una decisión sin ese
   * permiso se rechaza, igual que en `confirmDocument` y por lo mismo: este
   * servicio también se llama directo.
   */
  const puedeProgramarPagos = hasPermission(user, PERMISSIONS.PAGOS_REPROGRAMAR);
  if (!puedeProgramarPagos && decision) {
    throw new ForbiddenError(
      'Tu usuario puede aplicar la compra pero no decidir cuándo ni cómo se paga. Aplicala sin ' +
        'esa decisión: la factura queda pendiente de programación.',
    );
  }

  /*
   * «Factura contra factura» sin saber cuándo llega la próxima: caso modelado.
   *
   * No es un relleno. El proveedor TIENE condición acordada —se le paga cuando
   * pasa el camión— y lo único que falta es la fecha de esa visita. El sistema
   * ya lo modela: se agenda provisoriamente y la agenda lo marca como tal,
   * para poder distinguirlo de una fecha firme y corregirlo cuando se sepa.
   *
   * La diferencia con lo que había es de fondo: acá hay una condición acordada
   * y una marca que lo dice; allá no había nada y se rellenaba en silencio.
   */
  const esperandoLaProximaFactura = conditions.term?.termType === 'NEXT_INVOICE' && !deLaFicha;

  let dueDate =
    document.appliedDueDate ??
    deLaFicha ??
    (esperandoLaProximaFactura ? toDateOnly(document.issueDate) : null);
  let paymentMethod = document.appliedPaymentMethod ?? conditions.term?.paymentMethod ?? null;
  let plazoAplicado: { termType: TermType; days: number } | null = conditions.term
    ? { termType: conditions.term.termType, days: conditions.term.days }
    : null;
  let notaDelPago: string | null = null;

  if (decision) {
    /*
     * Lo que eligió una persona gana, y se vuelve a validar en el servidor.
     *
     * Que la pantalla haya frenado no alcanza: este servicio también se puede
     * llamar directo. La misma función que usa la pantalla resuelve la fecha
     * acá, así que no hay forma de que una decisión que la pantalla rechazaría
     * entre por la puerta de atrás.
     */
    const resuelto = resolverDecisionDePago(decision, document.issueDate);
    if (!resuelto.ok) throw new ValidationError(resuelto.motivo);
    dueDate = resuelto.pago.dueDate;
    paymentMethod = resuelto.pago.paymentMethod;
    plazoAplicado = {
      termType: resuelto.pago.term.termType,
      days: resuelto.pago.term.days ?? 0,
    };
    notaDelPago = resuelto.pago.fechaElegidaAMano
      ? `${resuelto.pago.comoSeCalculo} La eligió ${user.name} al aplicar la compra.`
      : resuelto.pago.comoSeCalculo;
  }

  /*
   * Sin fecha ni forma, la compra se aplica igual y el pago queda sin programar.
   *
   * Acá se frenaba: un proveedor sin condición configurada dejaba el
   * comprobante en un callejón —no se podía aplicar hasta elegir una fecha— y
   * el apuro por salir de ahí es justamente lo que hace que alguien ponga
   * cualquier fecha. La factura es deuda desde que se recibe, así que se
   * registra; lo que falta es una decisión, y la decisión figura como faltante
   * en Pagos en vez de resolverse con un relleno.
   */
  const programaElPago = puedeProgramarPagos && Boolean(dueDate) && Boolean(paymentMethod);

  return confirmDocument(user, {
    documentId,
    supplierId: document.supplierId,
    docType: document.docType === 'REMITO' ? 'REMITO' : 'FACTURA',
    letter: document.letter,
    pointOfSale: document.pointOfSale,
    number: document.number,
    issueDate: toISODate(document.issueDate),
    printed: {
      grossSubtotal: document.grossSubtotal?.toString() ?? null,
      discountTotal: document.discountTotal?.toString() ?? null,
      netTotal: document.netTotal?.toString() ?? null,
      ivaTotal: document.ivaTotal?.toString() ?? null,
      perceptionsTotal: document.perceptionsTotal?.toString() ?? null,
      total: document.total?.toString() ?? null,
      lineCount: document.printedLineCount,
      netWeightKg: document.printedNetWeightKg?.toString() ?? null,
      totalUnits: document.printedTotalUnits?.toString() ?? null,
    },
    /*
     * Los renglones se reconstruyen tal como se guardaron, con una salvedad:
     * `grossSubtotal` sólo se manda cuando salió impreso del papel.
     *
     * Un importe que se calculó como cantidad × precio no es un dato del
     * comprobante, y mandarlo como si lo fuera lo convertiría en verificado sin
     * que nadie lo haya verificado. El control tiene que volver a verlo por lo
     * que es: un renglón que no se pudo contrastar.
     */
    items: document.items.map((item) => ({
      lineNumber: item.lineNumber,
      supplierCode: item.supplierCode,
      description: item.description,
      quantity: item.quantity.toString(),
      unit: item.unit,
      pieceCount: item.pieceCount,
      totalWeightKg: item.totalWeightKg?.toString() ?? undefined,
      unitNetPrice: item.unitNetPrice.toString(),
      grossSubtotal: item.grossFromPrint ? item.grossSubtotal.toString() : undefined,
      discountPct: item.discountPct.toString(),
      ivaRate: item.ivaRate.toString(),
      /*
       * El producto ya asociado viaja de vuelta, y con él cómo se llegó a serlo.
       *
       * Sin esto, aceptar desde el detalle deshacía la clasificación: el
       * renglón volvía sin producto, el reconocimiento automático corría de
       * nuevo, y lo que una persona había asociado a mano quedaba en nulo. Con
       * ello se iban el movimiento de compra y el historial de costos, así que
       * el comprobante quedaba VALIDADO y no existía para Compras ni para
       * Precios.
       *
       * Revalidar importes es una cosa y clasificar artículos es otra. La
       * segunda no puede deshacerse por hacer la primera.
       */
      productId: item.productId,
      matchMethod: item.matchMethod,
    })),
    payment: programaElPago
      ? {
          dueDate: toISODate(dueDate!),
          paymentMethod: paymentMethod!,
          term: plazoAplicado,
          notes: notaDelPago,
        }
      : undefined,
  });
}
