import 'server-only';
import { createHash } from 'node:crypto';
import { prisma } from '@/lib/db';
import { controlDelArticulo } from './stock-erp-control';
import { Prisma } from '@prisma/client';
import { Decimal } from '@/lib/money';
import type { AuthUser } from '@/lib/auth/session';
import { branchScopeFilter, hasPermission } from '@/lib/auth/session';
import { PERMISSIONS } from '@/lib/auth/permissions';
import { ForbiddenError, NotFoundError, ValidationError, ConflictError } from '@/lib/errors';
import { AUDIT_ACTIONS, recordAudit } from '@/lib/services/audit';
import {
  instanteDesdeHoraArgentina,
  formatCorteAr,
  arTodayISO,
  horaArgentinaISO,
} from '@/lib/datetime';
import { esUnaBaseDePruebas } from '@/lib/base-de-pruebas';
import { convertirAUnidadDeExistencia } from '@/lib/services/stock-erp-unidades';
import {
  canonico,
  repartirPiezas,
  repartirProporcional,
  validarReparto,
  type ParteDelReparto,
} from '@/lib/domain/reparto-de-recepcion';
import {
  encolarRecepcionDesdeStock,
  sePublicaStockAContabilidad,
} from '@/lib/services/contabilidad/stock';

/**
 * **Stock ERP, fase 4: recibir la mercadería de una compra.**
 *
 * Validar una factura y recibir la mercadería son dos hechos distintos, y esta
 * fase existe para separarlos. `confirmDocument` sigue haciendo lo suyo —valida,
 * registra `PurchaseMovement`, actualiza costos, agenda la deuda— y **no ingresa
 * una sola unidad**. La recepción es un acto posterior, con su fecha física, su
 * permiso y su doble confirmación.
 *
 * Una factura validada sin recepción no es un error: es información. Significa
 * que el papel llegó y la mercadería todavía no, o que nadie la contó.
 *
 * SIN BANDEJA NUEVA. Los pendientes se calculan —VALIDADO, con mercadería, sin
 * fila en `stock_receipt`—. Lo que la base guarda es la decisión.
 *
 * EL RECEPTOR ES EL LIBRO LOCAL. Nunca `StockOutbox`, nunca HTTP. Control de
 * Stock sigue siendo otra aplicación y esta fase no le manda nada.
 *
 *
 * QUÉ HACE FALTA PARA HABILITAR ESTO CON MERCADERÍA REAL
 *
 * Nada de acá se activa solo, y ninguno de los pasos se puede automatizar sin
 * perder lo que los hace útiles. Queda escrito porque el día que se haga, quien
 * lo haga no va a tener a mano esta conversación:
 *
 *   1. **Las ventas tienen que descontar.** Es la condición de fondo, no un
 *      requisito administrativo: mientras el saldo sólo suba, un inventario que
 *      crece solo es peor que no tener inventario, porque parece un dato.
 *   2. **Asignar los permisos sensibles a mano**, desde Configuración → Roles, a
 *      personas nombradas. `stockerp.recepcion.confirmar`,
 *      `stockerp.modulo.configurar` y `stockerp.excepcion.historica` NO vienen
 *      en el rol administrador y no van a venir: un permiso que se hereda por
 *      ser administrador no dice quién se hizo cargo.
 *   3. **Encender el interruptor** con `cambiarInterruptorDeRecepciones`,
 *      escribiendo el motivo. No hay variable de entorno que lo haga, a
 *      propósito: una variable copiada de otro servicio no es una decisión.
 *   4. **Cada sucursal necesita su apertura confirmada antes de recibir.** Sin
 *      apertura no hay saldo sobre el cual sumar, y sus artículos no están en
 *      cero: están sin contar.
 */

export const VERSION_DE_LA_HUELLA_DE_RECEPCION = 1;

export type Resolucion = 'APLICADA' | 'INCLUIDA_EN_APERTURA' | 'EXCLUIDA';

/* ========================================================================== *
 * Permisos
 * ========================================================================== */

/**
 * Quién puede MIRAR las recepciones.
 *
 * Dos permisos, no uno: `stockerp.recepcion.ver` es el del perfil operativo, acotado a esta
 * bandeja; `stockerp.ver` es el del módulo entero, que tienen los propietarios. Quien tenga
 * cualquiera de los dos pasa. Se acepta el segundo para no obligar a reasignarle nada a quien ya
 * administraba el módulo.
 */
const PERMISOS_PARA_MIRAR_RECEPCIONES = [
  PERMISSIONS.STOCKERP_RECEPCION_VER,
  PERMISSIONS.STOCKERP_VER,
];

/** Como `exigirPermiso`, pero alcanza con tener uno de la lista. */
async function exigirAlgunPermiso(
  user: AuthUser,
  permisos: string[],
  contexto: { entity: string; entityId?: string; detalle?: string },
): Promise<void> {
  for (const permiso of permisos) {
    if (hasPermission(user, permiso)) return;
  }
  await exigirPermiso(user, permisos[0], contexto);
}

async function exigirPermiso(
  user: AuthUser,
  permiso: string,
  contexto: { entity: string; entityId?: string; detalle?: string },
): Promise<void> {
  if (hasPermission(user, permiso)) return;
  await recordAudit({
    userId: user.id,
    action: AUDIT_ACTIONS.STOCKERP_INTENTO_RECHAZADO,
    entity: contexto.entity,
    entityId: contexto.entityId,
    after: { permisoQueFaltaba: permiso, detalle: contexto.detalle ?? null },
  });
  throw new ForbiddenError(
    `Tu usuario no tiene el permiso «${permiso}». Se pide a un administrador desde Configuración → Roles.`,
  );
}

/* ========================================================================== *
 * El interruptor de recepciones reales
 * ========================================================================== */

export async function interruptorDeRecepcionesReales(): Promise<{
  encendido: boolean;
  cambiadoPor: string | null;
  cambiadoEl: Date | null;
  motivo: string | null;
}> {
  const fila = await prisma.stockModuleSetting.findFirst({
    include: { receiptsChangedBy: { select: { name: true } } },
  });
  return {
    encendido: fila?.realPurchaseReceiptsEnabled ?? false,
    cambiadoPor: fila?.receiptsChangedBy?.name ?? null,
    cambiadoEl: fila?.receiptsChangedAt ?? null,
    motivo: fila?.receiptsReason ?? null,
  };
}

export async function cambiarInterruptorDeRecepciones(
  user: AuthUser,
  input: { encender: boolean; motivo: string },
): Promise<void> {
  await exigirPermiso(user, PERMISSIONS.STOCKERP_MODULO_CONFIGURAR, {
    entity: 'StockModuleSetting',
    detalle: input.encender ? 'encender recepciones reales' : 'apagar recepciones reales',
  });
  if (!input.motivo?.trim()) {
    throw new ValidationError(
      'Cambiar el interruptor exige escribir por qué. Queda en la auditoría.',
    );
  }
  const antes = await prisma.stockModuleSetting.findFirst();
  const fila = await prisma.stockModuleSetting.upsert({
    where: { unica: true },
    create: {
      unica: true,
      realPurchaseReceiptsEnabled: input.encender,
      receiptsChangedById: user.id,
      receiptsChangedAt: new Date(),
      receiptsReason: input.motivo.trim(),
    },
    update: {
      realPurchaseReceiptsEnabled: input.encender,
      receiptsChangedById: user.id,
      receiptsChangedAt: new Date(),
      receiptsReason: input.motivo.trim(),
    },
  });
  await recordAudit({
    userId: user.id,
    action: AUDIT_ACTIONS.STOCKERP_RECEPCIONES_INTERRUPTOR,
    entity: 'StockModuleSetting',
    entityId: fila.id,
    before: { realPurchaseReceiptsEnabled: antes?.realPurchaseReceiptsEnabled ?? false },
    after: { realPurchaseReceiptsEnabled: input.encender, motivo: input.motivo.trim() },
  });
}

/* ========================================================================== *
 * La vista previa: dice qué pasaría y NO escribe nada
 * ========================================================================== */

/**
 * `CUBIERTO`: el renglón no ingresa por este comprobante porque esas unidades
 * entran (o ya entraron) por el otro papel de la misma compra, vinculado en
 * `stock_delivery_link`. Es lo que impide que remito y factura sumen dos veces.
 */
/**
 * `SIN_CONTROL` (22/12/2026, stock progresivo): el artículo todavía no tiene control de stock en
 * la sucursal (o en ninguna de las del reparto). La compra se registra igual —comprobante, costo y
 * deuda— y ese renglón no mueve el libro: desde que se lo pese, el peso ya incluye lo recibido.
 */
export type ClaseDeRenglon =
  | 'MERCADERIA'
  | 'GASTO_SIN_IMPACTO'
  | 'BLOQUEADO'
  | 'EXCLUIDO'
  | 'CUBIERTO'
  | 'SIN_CONTROL';

export interface RenglonDeRecepcion {
  documentItemId: string;
  lineNumber: number;
  descripcion: string;
  plu: string | null;
  productId: string | null;
  clase: ClaseDeRenglon;
  motivo: string | null;
  /**
   * Lo que entra POR ESTE PAPEL, en su unidad: lo impreso menos lo cubierto
   * por el otro papel vinculado. Texto exacto, nunca `number`. Es lo que queda
   * en `StockLedger.invoicedQuantity`.
   */
  cantidadFacturada: string;
  unidadFacturada: string;
  /** Lo que entra al libro, ya convertido. */
  cantidadDeExistencia: string | null;
  unidadDeExistencia: string | null;
  factorUsado: string | null;
  piezas: number | null;
  /**
   * El peso medido en la recepción, si alguien lo pesó en balanza. Es el único
   * peso que puede reemplazar la cantidad del comprobante.
   */
  pesoRealKg: string | null;
  /**
   * El peso impreso en el comprobante. No reemplaza la cantidad: es lo que el
   * proveedor dice que pesa, no lo que pesó la balanza.
   */
  pesoFacturadoKg: string | null;
  saldoAnterior: string | null;
  saldoPrevisto: string | null;
  /** Lo que entra por el otro papel vinculado (remito ↔ factura), en la unidad del papel. */
  cantidadCubierta: string;
  /** Qué papeles lo cubren, para mostrarlo. */
  cubiertoPor: string | null;
  /**
   * A qué sucursales se reparte este renglón, si alguien lo declaró.
   *
   * **Vacío significa «entero en la sucursal del comprobante»**, que es como
   * funcionó siempre y sigue siendo lo normal en la entrega directa. Un reparto
   * declarado reemplaza ese destino único: la suma de sus partes es exactamente
   * `cantidadDeExistencia`, y eso lo comprueba el servicio antes de escribir.
   */
  reparto: ParteDelReparto[];
}

/** Una sucursal a la que se le puede mandar mercadería de esta recepción. */
export interface SucursalParaRepartir {
  id: string;
  nombre: string;
  /** Sin apertura confirmada no puede recibir: no tiene saldo sobre el cual sumar. */
  conApertura: boolean;
  aperturaFicticia: boolean | null;
  cutoffAt: Date | null;
}

/**
 * Lo que realmente se va a escribir por un renglón: una entrada por sucursal.
 *
 * Es la única forma en que el resto del servicio mira el destino. Sin reparto
 * devuelve **una** entrada con la sucursal del comprobante y la cantidad
 * entera, que es exactamente lo que hacía antes: así el camino viejo y el nuevo
 * son el mismo código y no pueden divergir.
 *
 * Lo que acompaña a la cantidad —lo facturado, el peso, las piezas— se reparte
 * en proporción y sin perder nada (`repartirProporcional`). Son datos del
 * movimiento: si se copiaran enteros en cada sucursal, el libro diría que
 * entraron 40 kg facturados en cada una de las tres.
 */
export interface DestinoDeRenglon {
  branchId: string;
  cantidad: string;
  cantidadFacturada: string;
  piezas: number | null;
  pesoKg: string | null;
}

export function destinosDeRenglon(
  renglon: RenglonDeRecepcion,
  branchIdDelComprobante: string,
): DestinoDeRenglon[] {
  if (renglon.cantidadDeExistencia === null) return [];
  if (renglon.reparto.length === 0) {
    return [
      {
        branchId: branchIdDelComprobante,
        cantidad: renglon.cantidadDeExistencia,
        cantidadFacturada: renglon.cantidadFacturada,
        piezas: renglon.piezas,
        pesoKg: pesoQueEntraAlLibro(renglon),
      },
    ];
  }

  /* Orden por sucursal: dos corridas tienen que escribir lo mismo. */
  const partes = [...renglon.reparto].sort((a, b) => a.branchId.localeCompare(b.branchId));
  const pesos = partes.map((p) => new Decimal(p.cantidad));
  const facturadas = repartirProporcional(new Decimal(renglon.cantidadFacturada), pesos, 4);
  const peso = pesoQueEntraAlLibro(renglon);
  const pesosKg = peso === null ? null : repartirProporcional(new Decimal(peso), pesos, 3);
  const piezas = renglon.piezas === null ? null : repartirPiezas(renglon.piezas, pesos);

  return partes.map((p, i) => ({
    branchId: p.branchId,
    cantidad: new Decimal(p.cantidad).toString(),
    cantidadFacturada: facturadas[i].toString(),
    piezas: piezas === null ? null : piezas[i],
    pesoKg: pesosKg === null ? null : pesosKg[i].toString(),
  }));
}

/**
 * El peso físico que queda escrito en `StockLedger.realWeightKg`. Si la
 * recepción se pesó, ese peso manda; si no, el peso impreso en el comprobante
 * es el único dato de peso que existe y se guarda igual, porque perderlo
 * dejaría el movimiento sin peso para valorizar. Nunca suma los dos.
 */
export function pesoQueEntraAlLibro(renglon: {
  pesoRealKg: string | null;
  pesoFacturadoKg: string | null;
}): string | null {
  return renglon.pesoRealKg ?? renglon.pesoFacturadoKg;
}

export interface VistaPreviaDeRecepcion {
  documentId: string;
  numero: string;
  proveedor: string;
  branchId: string;
  sucursal: string;
  /** Si ya se decidió, esto es lo que se decidió. */
  yaDecidida: { resolucion: Resolucion; receivedAt: Date; decididaPor: string | null } | null;
  cutoffAt: Date | null;
  /**
   * El corte como hora de pared argentina, `YYYY-MM-DDTHH:MM`.
   *
   * Existe para que la pantalla pueda comparar contra lo que la persona escribe
   * en los campos de fecha y hora sin suponer ningún desfase horario. La
   * comparación que vale es la del servidor, sobre instantes; ésta es para que
   * el resumen diga lo mismo antes de confirmar.
   */
  corteLocal: string | null;
  sucursalConApertura: boolean;
  aperturaFicticia: boolean | null;
  /** `GENERAL` cuando la compra es de la empresa y no de un local puntual. */
  esCompraGeneral: boolean;
  /**
   * Si esta persona puede declarar el reparto, y a qué sucursales.
   *
   * Vacío no quiere decir que no haya sucursales: quiere decir que para esta
   * persona la mercadería entra donde se cargó el papel. Repartir es decidir
   * qué local se queda con qué, y esa decisión es de quien ve las tres.
   */
  puedeRepartir: boolean;
  sucursalesParaRepartir: SucursalParaRepartir[];
  renglones: RenglonDeRecepcion[];
  /** Lo que impide aplicar. Vacío = se puede. */
  impedimentos: string[];
  /** La resolución que corresponde con la fecha de recepción propuesta. */
  resolucionPrevista: Resolucion | null;
}

/**
 * Qué pasaría si se recibiera este comprobante en esa fecha.
 *
 * **No escribe nada.** Ni una fila, ni un contador, ni una marca de «visto».
 * Mirar no puede cambiar el estado de nada: si lo hiciera, dos personas
 * consultando la misma pantalla producirían resultados distintos.
 */
export async function vistaPreviaDeRecepcion(
  user: AuthUser,
  input: { documentId: string; receivedAt?: Date | null; otraEntrega?: boolean },
): Promise<VistaPreviaDeRecepcion> {
  await exigirAlgunPermiso(user, PERMISOS_PARA_MIRAR_RECEPCIONES, {
    entity: 'StockReceipt',
    entityId: input.documentId,
  });

  const doc = await prisma.document.findUnique({
    where: { id: input.documentId },
    include: {
      supplier: { select: { tradeName: true } },
      branch: { select: { id: true, name: true } },
      stockReceipt: { include: { decidedBy: { select: { name: true } } } },
      items: {
        orderBy: { id: 'asc' },
        include: {
          product: {
            select: {
              id: true,
              internalCode: true,
              active: true,
              stockConfig: { select: { status: true, stockUnit: true } },
            },
          },
        },
      },
    },
  });
  if (!doc) throw new NotFoundError('No existe ese comprobante.');

  /*
   * La sucursal, también acá y no sólo en el listado.
   *
   * El listado ya filtra, pero a esta pantalla se llega por su dirección, con el identificador
   * del comprobante a la vista. Sin este control, alguien de una sucursal podría abrir —y
   * confirmar— la recepción de otra escribiendo la URL. Se contesta «no existe» y no «no podés»:
   * para quien no tiene alcance sobre esa sucursal, ese comprobante no existe.
   */
  const alcance = branchScopeFilter(user);
  if (alcance.branchId && doc.branchId !== alcance.branchId) {
    throw new NotFoundError('No existe ese comprobante.');
  }

  const apertura = await prisma.stockCountSession.findFirst({
    where: { branchId: doc.branchId, status: 'CONFIRMADA' },
    select: { cutoffAt: true, ficticia: true },
  });

  const impedimentos: string[] = [];
  /*
   * UNA NOTA DE CRÉDITO NO ES UNA RECEPCIÓN.
   *
   * Antes entraba en los pendientes como cualquier comprobante validado con
   * mercadería, y recibirla escribía PURCHASE_IN: la mercadería que volvió al
   * proveedor SUMABA existencias. Si hubo devolución física, se registra como
   * salida (`stock-erp-devoluciones.ts`), vinculada a la factura original.
   */
  if (doc.docType === 'NOTA_CREDITO') {
    impedimentos.push(
      'Es una nota de crédito: no se recibe. Si volvió mercadería al proveedor, se registra como devolución (salida), vinculada a la factura original.',
    );
  }
  if (doc.status !== 'VALIDADO') {
    impedimentos.push(
      `El comprobante está en ${doc.status}. Sólo se recibe la mercadería de un comprobante validado.`,
    );
  }
  if (!apertura) {
    impedimentos.push(
      'La sucursal no tiene apertura de Stock ERP confirmada. Sin apertura no hay saldo sobre el cual recibir: sus artículos no están en cero, están sin contar.',
    );
  }

  /*
   * El reparto declarado, si lo hay, y las sucursales a las que se puede
   * mandar mercadería.
   *
   * Las dos consultas se hacen siempre y no sólo en la compra general: un
   * reparto declarado tiene que verse aunque después alguien cambie la
   * modalidad del comprobante, porque si no quedaría escrito en la base y
   * mudo en la pantalla.
   */
  const repartoGuardado = await prisma.stockReceiptSplit.findMany({
    where: { documentId: doc.id },
    orderBy: [{ documentItemId: 'asc' }, { branchId: 'asc' }],
    select: { documentItemId: true, branchId: true, quantity: true },
  });
  const repartoPorRenglon = new Map<string, ParteDelReparto[]>();
  for (const fila of repartoGuardado) {
    const partes = repartoPorRenglon.get(fila.documentItemId) ?? [];
    partes.push({ branchId: fila.branchId, cantidad: fila.quantity.toString() });
    repartoPorRenglon.set(fila.documentItemId, partes);
  }

  /*
   * Quién puede repartir: quien ve las tres sucursales.
   *
   * No es una comodidad de la pantalla. El reparto decide qué local se queda
   * con qué, y quien tiene alcance sobre una sola sucursal podría mandarle
   * kilos a otra —kilos que después le van a faltar a ESA otra en su recuento,
   * no a él—. Mientras eso sea una decisión de los propietarios, el servidor lo
   * exige acá y no lo esconde en la pantalla.
   */
  const puedeRepartir =
    user.scopeAllBranches && hasPermission(user, PERMISSIONS.STOCKERP_RECEPCION_PREPARAR);
  const sucursalesParaRepartir: SucursalParaRepartir[] = [];
  if (puedeRepartir) {
    const todas = await prisma.branch.findMany({
      orderBy: { name: 'asc' },
      select: { id: true, name: true },
    });
    const aperturas = await prisma.stockCountSession.findMany({
      where: { status: 'CONFIRMADA', branchId: { in: todas.map((b) => b.id) } },
      select: { branchId: true, cutoffAt: true, ficticia: true },
    });
    const porSucursal = new Map(aperturas.map((a) => [a.branchId, a]));
    for (const b of todas) {
      const ap = porSucursal.get(b.id);
      sucursalesParaRepartir.push({
        id: b.id,
        nombre: b.name,
        conApertura: !!ap,
        aperturaFicticia: ap?.ficticia ?? null,
        cutoffAt: ap?.cutoffAt ?? null,
      });
    }
  }

  const renglones: RenglonDeRecepcion[] = [];
  const cobertura = await coberturaDeVinculos(
    prisma,
    doc.items.map((i) => i.id),
    doc.docType,
  );
  /* El saldo previsto se acumula por producto: dos renglones del mismo
     artículo tienen que verse encadenados, no cada uno desde el mismo saldo. */
  const saldoAcumulado = new Map<string, Decimal>();

  for (const it of doc.items) {
    const base = {
      documentItemId: it.id,
      lineNumber: it.lineNumber,
      descripcion: it.description,
      plu: it.product?.internalCode ?? null,
      productId: it.productId,
      cantidadFacturada: it.quantity.toString(),
      unidadFacturada: it.unit,
      cantidadDeExistencia: null as string | null,
      unidadDeExistencia: null as string | null,
      factorUsado: null as string | null,
      piezas: it.pieceCount,
      pesoRealKg: it.receivedWeightKg?.toString() ?? null,
      pesoFacturadoKg: it.totalWeightKg?.toString() ?? null,
      saldoAnterior: null as string | null,
      saldoPrevisto: null as string | null,
      cantidadCubierta: '0',
      cubiertoPor: null as string | null,
      reparto: repartoPorRenglon.get(it.id) ?? [],
    };

    /* Los gastos salen primero y sin condiciones: no son mercadería. */
    if (it.expenseKind) {
      renglones.push({
        ...base,
        clase: 'GASTO_SIN_IMPACTO',
        motivo: `Gasto del comprobante (${it.expenseKind}): se paga con la factura y no mueve existencias.`,
      });
      continue;
    }

    if (!it.productId || !it.product) {
      renglones.push({
        ...base,
        clase: 'BLOQUEADO',
        motivo:
          'El renglón no tiene artículo asociado. No se crea ninguno acá: el alta del catálogo pasa por su sincronización.',
      });
      continue;
    }
    if (!it.product.active) {
      renglones.push({
        ...base,
        clase: 'BLOQUEADO',
        motivo: 'El artículo está inactivo en el catálogo.',
      });
      continue;
    }
    /*
     * Lo vinculado con el otro papel de la misma compra no entra por éste.
     * FACTURA: lo vinculado llega con el remito. REMITO: lo que ya había entrado
     * por la factura cuando se vinculó (`coveredByInvoice`).
     */
    const cub = cobertura.get(it.id);
    if (cub && cub.cantidad.greaterThan(0)) {
      const recibible = it.quantity.minus(cub.cantidad);
      base.cantidadCubierta = cub.cantidad.toString();
      base.cubiertoPor = cub.por.join(', ');
      if (recibible.lessThanOrEqualTo(0)) {
        renglones.push({
          ...base,
          clase: 'CUBIERTO',
          motivo: `${it.quantity.toString()} ${it.unit} ya ingresan por ${base.cubiertoPor}: no se suman dos veces.`,
        });
        continue;
      }
      base.cantidadFacturada = recibible.toString();
    }

    /*
     * Stock progresivo: el renglón mueve el libro sólo en las sucursales donde el artículo tiene
     * control. Si no lo tiene en ninguna, se registra y no bloquea la recepción. Si está pesado y
     * con el alta sin confirmar, se pide confirmarla antes: recibir en el medio partiría el corte.
     */
    const destinosDelRenglon =
      base.reparto.length > 0 ? base.reparto.map((p) => p.branchId) : [doc.branchId];
    const controles = await Promise.all(
      destinosDelRenglon.map((b) => controlDelArticulo(prisma, it.productId!, b)),
    );
    if (controles.some((c) => c.estado === 'EN_CONTEO')) {
      renglones.push({
        ...base,
        clase: 'BLOQUEADO',
        motivo:
          'El artículo está pesado y su alta de control todavía no se confirmó. Confirmala en Stock ERP › Control por artículo antes de recibir.',
      });
      continue;
    }
    /* Si el artículo no tiene control en ningún destino, el renglón no mueve el libro. */
    const sinControlEnNingunDestino = controles.every((c) => c.estado === 'SIN_CONTROL');
    const motivoSinControl =
      doc.purchaseMode === 'GENERAL' && base.reparto.length === 0
            ? 'Compra general todavía sin repartir: repartila entre las sucursales. Donde el artículo no tenga control, se registra sin mover el libro.'
            : 'Sin control de stock en esta sucursal: la compra se registra igual y este renglón no mueve el libro. Desde que se lo pese, el peso ya incluye lo recibido.';

    const cfg = it.product.stockConfig;
    if (cfg?.status !== 'APROBADA' || !cfg.stockUnit) {
      renglones.push({
        ...base,
        clase: sinControlEnNingunDestino ? 'SIN_CONTROL' : 'BLOQUEADO',
        motivo:
          sinControlEnNingunDestino
            ? motivoSinControl
            : 'El artículo no tiene unidad de existencia aprobada. Hasta que alguien la apruebe no se puede recibir: no se sabría en qué contar lo que entra.',
      });
      continue;
    }

    if (base.pesoRealKg !== null && cfg.stockUnit === 'KG' && base.cantidadCubierta !== '0') {
      renglones.push({
        ...base,
        clase: 'BLOQUEADO',
        motivo:
          'El peso medido abarca el renglón y una parte ya ingresó. Registrá el peso de cada entrega en su propio comprobante.',
      });
      continue;
    }

    const conv = await convertirAUnidadDeExistencia({
      productId: it.productId,
      /*
       * La unidad del papel se pasa tal cual. El ternario que había acá
       * —`=== 'UNIT' ? 'UNIT' : 'KG'`— mandaba a KG cualquier valor inesperado,
       * y un valor por omisión silencioso en la unidad es justo lo que no puede
       * haber: convertiría una caja en un kilo sin que nadie se entere.
       * `PurchaseUnit` y `StockUnit` son KG|UNIT las dos, así que no hay nada
       * que traducir.
       */
      unidadFacturada: it.unit,
      cantidad:
        cfg.stockUnit === 'KG' && base.pesoRealKg !== null
          ? base.pesoRealKg
          : base.cantidadFacturada,
      proveedorId: doc.supplierId,
      codigoDelProveedor: it.supplierCode,
    });
    if (!conv.ok) {
      renglones.push(
        sinControlEnNingunDestino
          ? { ...base, clase: 'SIN_CONTROL', motivo: motivoSinControl }
          : { ...base, clase: 'BLOQUEADO', motivo: conv.motivo },
      );
      continue;
    }

    const cantidad = conv.cantidadEnUnidadDeExistencia;
    if (!cantidad.equals(cantidad.toDecimalPlaces(3))) {
      renglones.push({
        ...base,
        clase: 'BLOQUEADO',
        motivo: `La cantidad convertida (${cantidad.toString()}) tiene más de tres decimales. Redondearla en silencio sería inventar existencias.`,
      });
      continue;
    }

    if (sinControlEnNingunDestino) {
      renglones.push({
        ...base,
        clase: 'SIN_CONTROL',
        motivo: motivoSinControl,
        cantidadDeExistencia: cantidad.toString(),
        unidadDeExistencia: conv.unidad,
        factorUsado: conv.factor,
      });
      continue;
    }

    const saldo = await prisma.stockBalance.findUnique({
      where: { productId_branchId: { productId: it.productId, branchId: doc.branchId } },
    });
    const anterior =
      saldoAcumulado.get(it.productId) ?? new Decimal(saldo?.quantity?.toString() ?? '0');
    const previsto = anterior.plus(cantidad);
    saldoAcumulado.set(it.productId, previsto);

    /*
     * Con reparto, el saldo del comprobante no significa nada.
     *
     * `anterior` y `previsto` se calculan contra la sucursal donde se cargó el
     * papel, y un renglón repartido no entra entero ahí: mostrarlos diría que
     * en esa sucursal van a quedar cuarenta kilos cuando le tocan dieciocho.
     * Se dejan en nulo y la pantalla muestra lo que de verdad entra en cada
     * una, que es el número con el que alguien va a controlar la descarga.
     */
    const repartido = base.reparto.length > 0;

    renglones.push({
      ...base,
      clase: 'MERCADERIA',
      motivo: null,
      cantidadDeExistencia: cantidad.toString(),
      unidadDeExistencia: conv.unidad,
      factorUsado: conv.factor,
      saldoAnterior: repartido ? null : anterior.toString(),
      saldoPrevisto: repartido ? null : previsto.toString(),
    });
  }

  /*
   * POSIBLE DOBLE INGRESO. Si el mismo artículo del mismo proveedor ya entró
   * por el otro papel (remito ↔ factura) y ese papel tiene cantidad sin
   * vincular, recibir esto sin vincularlos lo sumaría dos veces. Se frena hasta
   * que alguien los vincule o declare, con motivo, que es otra entrega.
   */
  if (
    !input.otraEntrega &&
    (doc.docType === 'FACTURA' || doc.docType === 'REMITO') &&
    doc.supplierId
  ) {
    for (const aviso of await posiblesDoblesIngresos(prisma, doc, renglones))
      impedimentos.push(aviso);
  }

  const bloqueados = renglones.filter((r) => r.clase === 'BLOQUEADO');
  for (const b of bloqueados) {
    impedimentos.push(`Renglón ${b.lineNumber} (${b.descripcion}): ${b.motivo}`);
  }

  /*
   * EL REPARTO SE VUELVE A VALIDAR ACÁ, aunque ya se validó al guardarlo.
   *
   * Entre que se guardó y que alguien aplica puede haber pasado cualquier cosa:
   * que se corrija el peso de la balanza, que se vincule un remito y el renglón
   * pase a entrar por la mitad, que una sucursal pierda su apertura. Un reparto
   * que ayer cerraba hoy puede sumar de menos, y aplicarlo así dejaría kilos
   * comprados sin sucursal. Si no cierra, no se aplica: se vuelve a repartir.
   */
  const sucursalesDelReparto = new Set<string>();
  for (const r of renglones) for (const p of r.reparto) sucursalesDelReparto.add(p.branchId);

  /*
   * Los nombres salen de una consulta propia y no de `sucursalesParaRepartir`:
   * esa lista existe sólo para quien puede repartir, y los mensajes de error
   * los tiene que entender también quien no puede —si no, lee «esa sucursal»—.
   */
  const sucursalesDestino =
    sucursalesDelReparto.size > 0
      ? await prisma.branch.findMany({
          where: { id: { in: [...sucursalesDelReparto] } },
          select: { id: true, name: true },
        })
      : [];
  const nombresDeSucursal = new Map(sucursalesDestino.map((b) => [b.id, b.name]));

  for (const r of renglones) {
    if (r.reparto.length === 0) continue;
    if (r.clase === 'SIN_CONTROL') continue;

    if (r.clase !== 'MERCADERIA' || r.cantidadDeExistencia === null) {
      impedimentos.push(
        `Renglón ${r.lineNumber} (${r.descripcion}): tiene un reparto declarado pero ya no entra mercadería por él. Borralo antes de recibir.`,
      );
      continue;
    }
    const errores = validarReparto({
      cantidadQueEntra: r.cantidadDeExistencia,
      partes: r.reparto,
      /* Acá no se juzga el permiso: lo guardado está guardado y se mira si cierra. */
      sucursalesPermitidas: r.reparto.map((p) => p.branchId),
      nombres: Object.fromEntries(nombresDeSucursal),
    });
    for (const e of errores) {
      impedimentos.push(`Renglón ${r.lineNumber} (${r.descripcion}): ${e.mensaje}`);
    }
  }

  /*
   * Cada sucursal de destino necesita lo mismo que necesitaría si el camión
   * hubiera descargado en ella: apertura confirmada, y del mismo tipo.
   *
   * Lo de «del mismo tipo» no es burocracia: una apertura ficticia es de datos
   * de prueba y una real es del inventario de verdad. Repartir una compra entre
   * las dos mezcla en un mismo hecho mercadería que existe y mercadería que no.
   */
  if (sucursalesDelReparto.size > 0) {
    const aperturas = await prisma.stockCountSession.findMany({
      where: { status: 'CONFIRMADA', branchId: { in: [...sucursalesDelReparto] } },
      select: { branchId: true, cutoffAt: true, ficticia: true },
    });
    const porSucursal = new Map(aperturas.map((a) => [a.branchId, a]));
    const ficticias = new Set<boolean>();

    /*
     * Stock progresivo (22/12/2026): una sucursal sin control, o un artículo pesado después de
     * que llegó la mercadería, no es un impedimento. Esa parte se registra en la compra y no mueve
     * el libro: el peso ya la incluye. Lo que sigue impidiendo es mezclar datos reales y de ensayo.
     */
    for (const b of sucursalesDestino) {
      const ap = porSucursal.get(b.id);
      if (ap) ficticias.add(ap.ficticia);
    }
    if (ficticias.size > 1) {
      impedimentos.push(
        'El reparto mezcla sucursales con apertura ficticia y sucursales con apertura real. No se puede recibir una misma compra mitad en datos de prueba y mitad en datos reales.',
      );
    }
  }

  const conMercaderia = renglones.some((r) => r.clase === 'MERCADERIA');
  const receivedAt = input.receivedAt ?? null;

  let resolucionPrevista: Resolucion | null = null;
  if (!conMercaderia && bloqueados.length === 0) {
    resolucionPrevista = 'EXCLUIDA';
  } else if (receivedAt && apertura?.cutoffAt) {
    resolucionPrevista =
      receivedAt.getTime() <= apertura.cutoffAt.getTime() ? 'INCLUIDA_EN_APERTURA' : 'APLICADA';
  } else if (receivedAt && conMercaderia) {
    /* La sucursal del comprobante no inició el control, pero alguna del reparto sí. */
    resolucionPrevista = 'APLICADA';
  }

  if (conMercaderia && !receivedAt) {
    impedimentos.push(
      'Falta la fecha y hora en que llegó físicamente la mercadería. No se toma de la fecha del comprobante: son dos cosas distintas.',
    );
  }

  return {
    documentId: doc.id,
    numero: doc.fullNumber ?? `${doc.pointOfSale ?? ''}-${doc.number ?? ''}`,
    proveedor: doc.supplier?.tradeName ?? '—',
    branchId: doc.branchId,
    sucursal: doc.branch.name,
    yaDecidida: doc.stockReceipt
      ? {
          resolucion: doc.stockReceipt.resolution as Resolucion,
          receivedAt: doc.stockReceipt.receivedAt,
          decididaPor: doc.stockReceipt.decidedBy?.name ?? null,
        }
      : null,
    cutoffAt: apertura?.cutoffAt ?? null,
    corteLocal: apertura?.cutoffAt
      ? `${arTodayISO(apertura.cutoffAt)}T${horaArgentinaISO(apertura.cutoffAt)}`
      : null,
    sucursalConApertura: !!apertura,
    aperturaFicticia: apertura?.ficticia ?? null,
    esCompraGeneral: doc.purchaseMode === 'GENERAL',
    puedeRepartir,
    sucursalesParaRepartir,
    /*
     * **El saldo del libro no sale de acá para el perfil operativo.**
     *
     * Cada renglón se calcula con `saldoAnterior` y `saldoPrevisto` porque el propietario que
     * revisa una recepción quiere ver en qué queda el libro. Pero eso es exactamente la
     * existencia teórica, y el empleado que recibe no tiene que conocerla: si la ve al recibir,
     * la recuerda cuando lo mandan a contar, y el recuento ciego deja de serlo.
     *
     * Para controlar contra el papel no hace falta: el remito dice cuánto llegó, y lo que se
     * compara es eso contra lo que hay en la caja. Los dos campos se borran, no se esconden en la
     * pantalla: así tampoco viajan por la API ni aparecen en ninguna exportación.
     */
    renglones: hasPermission(user, PERMISSIONS.STOCKERP_VER)
      ? renglones
      : renglones.map((r) => ({ ...r, saldoAnterior: null, saldoPrevisto: null })),
    impedimentos,
    resolucionPrevista,
  };
}

/* ========================================================================== *
 * Remito ↔ factura: lo que cubre el otro papel
 * ========================================================================== */

type Lector = Pick<Prisma.TransactionClient, 'stockDeliveryLink' | 'documentItem'>;

/**
 * Cuánto de cada renglón entra por el OTRO papel de la misma compra.
 *
 * - Renglón de FACTURA: todo lo vinculado a remitos (la mercadería llega con
 *   el remito, que es el papel que la acompaña).
 * - Renglón de REMITO: sólo lo que la factura ya había ingresado cuando se
 *   vinculó (`coveredByInvoice`): la factura se recibió primero.
 */
export async function coberturaDeVinculos(
  cliente: Lector,
  itemIds: string[],
  docType: string,
): Promise<Map<string, { cantidad: Decimal; por: string[] }>> {
  const salida = new Map<string, { cantidad: Decimal; por: string[] }>();
  if (itemIds.length === 0 || (docType !== 'FACTURA' && docType !== 'REMITO')) return salida;
  const esFactura = docType === 'FACTURA';
  const vinculos = await cliente.stockDeliveryLink.findMany({
    where: esFactura ? { invoiceItemId: { in: itemIds } } : { deliveryItemId: { in: itemIds } },
    include: {
      invoiceItem: { select: { document: { select: { fullNumber: true } } } },
      deliveryItem: { select: { document: { select: { fullNumber: true } } } },
    },
    orderBy: { createdAt: 'asc' },
  });
  for (const v of vinculos) {
    const item = esFactura ? v.invoiceItemId : v.deliveryItemId;
    const cantidad = new Decimal((esFactura ? v.quantity : v.coveredByInvoice).toString());
    if (cantidad.isZero()) continue;
    const otro = esFactura
      ? `el remito ${v.deliveryItem.document.fullNumber}`
      : `la factura ${v.invoiceItem.document.fullNumber}`;
    const previo = salida.get(item) ?? { cantidad: new Decimal(0), por: [] };
    salida.set(item, { cantidad: previo.cantidad.plus(cantidad), por: [...previo.por, otro] });
  }
  return salida;
}

/**
 * Renglones del otro papel (remito si esto es factura, y al revés) del mismo
 * proveedor y artículo, YA RECIBIDOS en Stock ERP y con cantidad sin vincular.
 * Recibir esto sin vincularlos ingresaría la misma mercadería dos veces.
 */
async function posiblesDoblesIngresos(
  cliente: Pick<typeof prisma, 'documentItem'>,
  doc: { id: string; docType: string; supplierId: string | null },
  renglones: RenglonDeRecepcion[],
): Promise<string[]> {
  const otroTipo = doc.docType === 'FACTURA' ? 'REMITO' : 'FACTURA';
  const productos = [
    ...new Set(renglones.filter((r) => r.clase === 'MERCADERIA').map((r) => r.productId!)),
  ];
  if (productos.length === 0 || !doc.supplierId) return [];
  const candidatos = await cliente.documentItem.findMany({
    where: {
      productId: { in: productos },
      documentId: { not: doc.id },
      document: {
        supplierId: doc.supplierId,
        docType: otroTipo,
        status: 'VALIDADO',
        stockReceipt: { resolution: 'APLICADA' },
      },
    },
    include: {
      document: { select: { fullNumber: true } },
      deliveryLinksAsInvoice: { select: { quantity: true } },
      deliveryLinksAsDelivery: { select: { quantity: true } },
    },
  });
  const avisos: string[] = [];
  for (const c of candidatos) {
    const vinculado = [...c.deliveryLinksAsInvoice, ...c.deliveryLinksAsDelivery].reduce(
      (a, v) => a.plus(new Decimal(v.quantity.toString())),
      new Decimal(0),
    );
    const libre = new Decimal(c.quantity.toString()).minus(vinculado);
    if (libre.lessThanOrEqualTo(0)) continue;
    avisos.push(
      `El artículo «${c.description}» ya entró con ${otroTipo === 'REMITO' ? 'el remito' : 'la factura'} ` +
        `${c.document.fullNumber} (${libre.toString()} ${c.unit} sin vincular). Vinculá los dos papeles para ` +
        'no ingresarlo dos veces, o confirmá con motivo que es otra entrega.',
    );
  }
  return avisos;
}

/* ========================================================================== *
 * Los pendientes, calculados
 * ========================================================================== */

export interface RecepcionPendiente {
  documentId: string;
  numero: string;
  proveedor: string;
  sucursal: string;
  branchId: string;
  issueDate: Date | null;
  renglonesDeMercaderia: number;
}

export async function recepcionesPendientes(
  user: AuthUser,
  filtro: { texto?: string; branchId?: string; limite?: number } = {},
): Promise<RecepcionPendiente[]> {
  await exigirAlgunPermiso(user, PERMISOS_PARA_MIRAR_RECEPCIONES, { entity: 'StockReceipt' });

  /*
   * El alcance por sucursal, en la consulta y no en la pantalla.
   *
   * Desde que el perfil operativo entra a Stock ERP, esta lista la abre gente de una sola
   * sucursal. Sin este filtro, un operador de Devoto vería —y podría abrir— las recepciones
   * pendientes de las tres. El filtro explícito por `branchId` que llega de la pantalla se
   * aplica además, nunca en lugar de éste.
   */
  const texto = filtro.texto?.trim();
  const docs = await prisma.document.findMany({
    where: {
      ...branchScopeFilter(user),
      status: 'VALIDADO',
      /* Las notas de crédito no se reciben: su devolución es una salida. */
      docType: { in: ['FACTURA', 'REMITO'] },
      /* Sin decisión registrada: eso, y no una cola, es «pendiente». */
      stockReceipt: null,
      /* Con al menos un renglón que podría ser mercadería. */
      items: { some: { expenseKind: null } },
      ...(filtro.branchId ? { branchId: filtro.branchId } : {}),
      ...(texto
        ? {
            OR: [
              { fullNumber: { contains: texto, mode: 'insensitive' } },
              { number: { contains: texto, mode: 'insensitive' } },
              { supplier: { tradeName: { contains: texto, mode: 'insensitive' } } },
              { branch: { name: { contains: texto, mode: 'insensitive' } } },
              { items: { some: { description: { contains: texto, mode: 'insensitive' } } } },
              { items: { some: { product: { internalCode: { contains: texto } } } } },
            ],
          }
        : {}),
    },
    include: {
      supplier: { select: { tradeName: true } },
      branch: { select: { name: true } },
      items: { where: { expenseKind: null }, select: { id: true } },
    },
    orderBy: { issueDate: 'desc' },
    take: filtro.limite ?? 100,
  });

  return docs.map((d) => ({
    documentId: d.id,
    numero: d.fullNumber ?? `${d.pointOfSale ?? ''}-${d.number ?? ''}`,
    proveedor: d.supplier?.tradeName ?? '—',
    sucursal: d.branch.name,
    branchId: d.branchId,
    issueDate: d.issueDate,
    renglonesDeMercaderia: d.items.length,
  }));
}

/**
 * Comprobantes validados **sin un solo renglón de mercadería**: puros gastos.
 *
 * NO son pendientes, y por eso van aparte: no hay nada que recibir en una
 * factura de flete. Pero tienen que poder verse y decidirse igual, y el motivo
 * es concreto: si no aparecieran en ninguna parte, `EXCLUIDA` sería una
 * resolución que el código sabe escribir y nadie puede alcanzar, y el grupo de
 * excluidas de la pantalla estaría siempre vacío. Una función que no se puede
 * ejercer es una función que no está.
 *
 * Decidirlas sirve para algo concreto: deja dicho, con nombre y fecha, que
 * alguien miró ese comprobante y comprobó que no traía mercadería. Sin eso, la
 * pregunta «¿y esta factura?» no tiene respuesta guardada en ningún lado.
 */
export async function recepcionesSinMercaderia(
  user: AuthUser,
  filtro: { texto?: string; branchId?: string; limite?: number } = {},
): Promise<RecepcionPendiente[]> {
  await exigirAlgunPermiso(user, PERMISOS_PARA_MIRAR_RECEPCIONES, { entity: 'StockReceipt' });
  const texto = filtro.texto?.trim();
  const docs = await prisma.document.findMany({
    where: {
      ...branchScopeFilter(user),
      status: 'VALIDADO',
      docType: { in: ['FACTURA', 'REMITO'] },
      stockReceipt: null,
      /* Ni un renglón que no sea gasto, y al menos un renglón. */
      items: { none: { expenseKind: null }, some: {} },
      ...(filtro.branchId ? { branchId: filtro.branchId } : {}),
      ...(texto
        ? {
            OR: [
              { fullNumber: { contains: texto, mode: 'insensitive' } },
              { number: { contains: texto, mode: 'insensitive' } },
              { supplier: { tradeName: { contains: texto, mode: 'insensitive' } } },
              { branch: { name: { contains: texto, mode: 'insensitive' } } },
              { items: { some: { description: { contains: texto, mode: 'insensitive' } } } },
            ],
          }
        : {}),
    },
    include: {
      supplier: { select: { tradeName: true } },
      branch: { select: { name: true } },
      items: { select: { id: true } },
    },
    orderBy: { issueDate: 'desc' },
    take: filtro.limite ?? 40,
  });

  return docs.map((d) => ({
    documentId: d.id,
    numero: d.fullNumber ?? `${d.pointOfSale ?? ''}-${d.number ?? ''}`,
    proveedor: d.supplier?.tradeName ?? '—',
    sucursal: d.branch.name,
    branchId: d.branchId,
    issueDate: d.issueDate,
    /* Cero, por definición: es lo que las pone en este grupo y no en otro. */
    renglonesDeMercaderia: 0,
  }));
}

/** Las decisiones ya tomadas, para el listado. */
export async function recepcionesDecididas(user: AuthUser, limite = 100) {
  await exigirAlgunPermiso(user, PERMISOS_PARA_MIRAR_RECEPCIONES, { entity: 'StockReceipt' });
  return prisma.stockReceipt.findMany({
    /* Lo ya decidido también es de una sucursal: quien ve una, ve la suya. */
    where: { ...branchScopeFilter(user) },
    include: {
      document: { select: { fullNumber: true, supplier: { select: { tradeName: true } } } },
      branch: { select: { name: true } },
      decidedBy: { select: { name: true } },
      operation: { select: { movementCount: true } },
    },
    orderBy: { decidedAt: 'desc' },
    take: limite,
  });
}

/* ========================================================================== *
 * El listado, en sus seis grupos
 * ========================================================================== */

export interface FilaPendiente extends RecepcionPendiente {
  /** Vacío si no hay nada que lo frene. */
  motivos: string[];
  cutoffAt: Date | null;
}

export interface ListadoDeRecepciones {
  /** Listas para recibir: nada las frena. */
  pendientes: FilaPendiente[];
  /** Algo las frena, y el motivo está a la vista. */
  bloqueadas: FilaPendiente[];
  /** El comprobante es anterior o igual al corte de su sucursal. */
  anterioresAlCorte: FilaPendiente[];
  /** Puros gastos: no hay nada que recibir, pero se puede dejar constancia. */
  sinMercaderia: FilaPendiente[];
  decididas: Awaited<ReturnType<typeof recepcionesDecididas>>;
  /** Cuántos pendientes se miraron. Si se llegó al tope, hay más. */
  mirados: number;
  tope: number;
}

/**
 * Los seis grupos de la pantalla.
 *
 * Los tres primeros se calculan **con la misma vista previa** que después se
 * muestra al abrir el comprobante, y no con una versión resumida. Tener dos
 * clasificadores distintos es cómo se llega a que el listado diga «lista para
 * recibir» y la pantalla siguiente diga «bloqueada»: se pagan más consultas a
 * cambio de que no puedan contradecirse.
 *
 * El grupo «anteriores al corte» usa la fecha del COMPROBANTE, y es sólo un
 * aviso. La decisión la toma la fecha en que llegó físicamente la mercadería,
 * que la carga una persona en la pantalla siguiente y puede ser posterior.
 */
export async function listadoDeRecepciones(
  user: AuthUser,
  filtro: { texto?: string; branchId?: string; tope?: number } = {},
): Promise<ListadoDeRecepciones> {
  const tope = filtro.tope ?? 40;
  const pendientes = await recepcionesPendientes(user, { ...filtro, limite: tope });

  const listas: FilaPendiente[] = [];
  const bloqueadas: FilaPendiente[] = [];
  const anteriores: FilaPendiente[] = [];

  for (const p of pendientes) {
    const previa = await vistaPreviaDeRecepcion(user, { documentId: p.documentId });
    /*
     * La falta de fecha física NO es un impedimento del comprobante: es lo que
     * la persona va a cargar. Se saca de la lista de motivos para que no
     * aparezcan todos los pendientes marcados como bloqueados.
     */
    const motivos = previa.impedimentos.filter((m) => !m.startsWith('Falta la fecha y hora'));
    const fila: FilaPendiente = { ...p, motivos, cutoffAt: previa.cutoffAt };

    if (motivos.length > 0) bloqueadas.push(fila);
    else if (previa.cutoffAt && p.issueDate && p.issueDate.getTime() <= previa.cutoffAt.getTime())
      anteriores.push(fila);
    else listas.push(fila);
  }

  return {
    pendientes: listas,
    bloqueadas,
    anterioresAlCorte: anteriores,
    sinMercaderia: (await recepcionesSinMercaderia(user, { ...filtro, limite: tope })).map((p) => ({
      ...p,
      motivos: [],
      cutoffAt: null,
    })),
    decididas: await recepcionesDecididas(user, 100),
    mirados: pendientes.length,
    tope,
  };
}

/* ========================================================================== *
 * El reparto: a qué sucursales entra la mercadería de una compra general
 * ========================================================================== */

export interface RepartoDeRenglon {
  documentItemId: string;
  /** Vacío borra el reparto de ese renglón: vuelve a entrar entero donde se cargó. */
  partes: ParteDelReparto[];
}

/**
 * **Declarar a qué sucursales entra la mercadería, antes de recibirla.**
 *
 * No mueve nada. Escribe la declaración y nada más: los movimientos los hace
 * `recibirComprobante`, leyendo esto. Están separados por la misma razón por
 * la que están separadas la factura y la recepción —el papel llega un día y la
 * mercadería otro—: el reparto se decide con la lista de pedidos a la vista, y
 * la recepción se confirma con el camión en la puerta.
 *
 * Se puede corregir todas las veces que haga falta mientras la recepción no se
 * haya decidido. Después no: aplicada la recepción, el reparto ya es historia
 * y los movimientos del libro son su prueba.
 */
export async function guardarRepartoDeRecepcion(
  user: AuthUser,
  input: { documentId: string; renglones: RepartoDeRenglon[] },
): Promise<{ ok: true; renglonesConReparto: number }> {
  if (!hasPermission(user, PERMISSIONS.STOCKERP_RECEPCION_PREPARAR)) {
    throw new ForbiddenError(
      'No tenés permiso para preparar recepciones. El permiso «stockerp.recepcion.preparar» se pide desde Configuración → Roles.',
    );
  }
  /*
   * Repartir exige ver las tres sucursales, y se exige acá: en el servidor.
   *
   * Quien tiene alcance sobre una sola podría mandarle kilos a otra, y esos
   * kilos le van a faltar a ESA otra cuando la cuenten, no a él. Mientras
   * quién se queda con qué sea una decisión de los propietarios, el que recibe
   * recibe lo suyo y el reparto lo declara quien ve las tres.
   */
  if (!user.scopeAllBranches) {
    throw new ForbiddenError(
      'Repartir una compra entre sucursales es una decisión de quien tiene alcance sobre todas. Tu usuario está asignado a una sola.',
    );
  }

  const previa = await vistaPreviaDeRecepcion(user, { documentId: input.documentId });
  if (previa.yaDecidida) {
    throw new ConflictError(
      'La recepción de este comprobante ya se decidió: el reparto no se puede cambiar. Lo que entró está en el libro.',
    );
  }

  const sucursales = await prisma.branch.findMany({ select: { id: true, name: true } });
  const permitidas = sucursales.map((b) => b.id);
  const nombres = Object.fromEntries(sucursales.map((b) => [b.id, b.name]));

  const porRenglon = new Map(previa.renglones.map((r) => [r.documentItemId, r]));
  const errores: string[] = [];
  const antes: Record<string, string> = {};
  const despues: Record<string, string> = {};

  for (const pedido of input.renglones) {
    const renglon = porRenglon.get(pedido.documentItemId);
    if (!renglon) {
      errores.push('Hay un renglón del reparto que no pertenece a este comprobante.');
      continue;
    }
    antes[String(renglon.lineNumber)] = renglon.reparto
      .map((p) => `${nombres[p.branchId] ?? p.branchId}=${p.cantidad}`)
      .join(' · ');
    despues[String(renglon.lineNumber)] = pedido.partes
      .map((p) => `${nombres[p.branchId] ?? p.branchId}=${p.cantidad}`)
      .join(' · ');

    if (pedido.partes.length === 0) continue;

    if (renglon.clase !== 'MERCADERIA' || renglon.cantidadDeExistencia === null) {
      errores.push(
        `Renglón ${renglon.lineNumber} (${renglon.descripcion}): no entra mercadería por él, así que no hay nada que repartir.`,
      );
      continue;
    }
    for (const e of validarReparto({
      cantidadQueEntra: renglon.cantidadDeExistencia,
      partes: pedido.partes,
      sucursalesPermitidas: permitidas,
      nombres,
    })) {
      errores.push(`Renglón ${renglon.lineNumber} (${renglon.descripcion}): ${e.mensaje}`);
    }
  }

  if (errores.length > 0) throw new ValidationError(errores.join(' '));

  const conReparto = input.renglones.filter((r) => r.partes.length > 0);

  await prisma.$transaction(async (tx) => {
    /*
     * Se borra y se vuelve a escribir, en la misma transacción.
     *
     * No se actualiza fila por fila a propósito: un reparto es un conjunto
     * —«18, 12 y 10»—, no tres números sueltos, y actualizarlos de a uno deja
     * estados intermedios que no suman. Si algo falla, no queda ninguno.
     */
    await tx.stockReceiptSplit.deleteMany({
      where: { documentItemId: { in: input.renglones.map((r) => r.documentItemId) } },
    });
    for (const r of conReparto) {
      await tx.stockReceiptSplit.createMany({
        data: r.partes.map((p) => ({
          documentId: input.documentId,
          documentItemId: r.documentItemId,
          branchId: p.branchId,
          quantity: new Decimal(p.cantidad.replace(',', '.')).toDecimalPlaces(3).toString(),
          createdById: user.id,
        })),
      });
    }
    await recordAudit(
      {
        userId: user.id,
        action: AUDIT_ACTIONS.STOCKERP_RECEPCION_REPARTIDA,
        entity: 'StockReceiptSplit',
        entityId: input.documentId,
        before: antes,
        after: despues,
      },
      tx,
    );
  });

  return { ok: true, renglonesConReparto: conReparto.length };
}

/* ========================================================================== *
 * La huella
 * ========================================================================== */

export function claveDeRecepcion(documentId: string): string {
  return `recepcion:${documentId}`;
}

export function huellaDeRecepcion(datos: {
  documentId: string;
  branchId: string;
  receivedAt: Date;
  resolucion: Resolucion;
  renglones: RenglonDeRecepcion[];
}): string {
  const ordenadas = [...datos.renglones].sort((a, b) =>
    a.documentItemId.localeCompare(b.documentItemId),
  );
  const texto = [
    `v${VERSION_DE_LA_HUELLA_DE_RECEPCION}`,
    'tipo:RECEPCION_COMPRA',
    `documento:${datos.documentId}`,
    `sucursal:${datos.branchId}`,
    `recibido:${datos.receivedAt.toISOString()}`,
    `resolucion:${datos.resolucion}`,
    ...ordenadas.map((r) =>
      [
        r.documentItemId,
        r.productId ?? 'sin-producto',
        r.plu ?? 'sin-plu',
        datos.branchId,
        r.clase,
        r.motivo ?? 'sin-motivo',
        r.clase === 'MERCADERIA' ? 'PURCHASE_IN' : 'sin-tipo',
        r.clase === 'MERCADERIA' ? 'IN' : 'sin-direccion',
        /* Canónica a tres decimales: «3» y «3.000» son la misma cantidad. */
        r.cantidadDeExistencia === null
          ? 'sin-cantidad'
          : new Decimal(r.cantidadDeExistencia).toDecimalPlaces(3).toString(),
        r.unidadDeExistencia ?? 'sin-unidad',
        new Decimal(r.cantidadFacturada).toString(),
        r.unidadFacturada,
        r.piezas === null ? 'sin-piezas' : String(r.piezas),
        pesoQueEntraAlLibro(r) === null
          ? 'sin-peso'
          : new Decimal(pesoQueEntraAlLibro(r)!).toString(),
        r.factorUsado ?? 'sin-presentacion',
        datos.receivedAt.toISOString(),
        /*
         * El reparto se agrega SÓLO si existe, y por eso no hubo que subir la
         * versión de la huella.
         *
         * Una recepción sin reparto produce exactamente el mismo texto que
         * antes, así que las que ya están aplicadas siguen teniendo su misma
         * huella: reintentar una de ellas la sigue reconociendo como la misma
         * en vez de contestar «con un contenido distinto». Subir la versión
         * habría roto eso por un cambio que para ellas no cambia nada.
         */
        ...(r.reparto.length > 0
          ? [
              [...r.reparto]
                .sort((a, b) => a.branchId.localeCompare(b.branchId))
                .map(
                  (p) => `${p.branchId}=${new Decimal(p.cantidad).toDecimalPlaces(3).toString()}`,
                )
                .join(','),
            ]
          : []),
      ].join('|'),
    ),
  ].join('\n');
  return createHash('sha256').update(texto).digest('hex');
}

/* ========================================================================== *
 * Aplicar: todo o nada
 * ========================================================================== */

export interface ResultadoDeRecepcion {
  ok: true;
  yaEstabaAplicada: boolean;
  operationId: string | null;
  documentId: string;
  resolucion: Resolucion;
  movimientos: number;
  receivedAt: string;
}

export interface RecibirInput {
  documentId: string;
  /** Fecha y hora **argentinas** en que llegó la mercadería. */
  fecha: string;
  hora: string;
  confirmado: boolean;
  /** Motivo, obligatorio si la resolución no escribe libro. */
  motivo?: string | null;
  /**
   * Dejar constancia de que la mercadería anterior al corte está discutida:
   * alguien sostiene que no se contó en la apertura.
   *
   * Exige `stockerp.excepcion.historica` y **no cambia lo que se escribe**: la
   * resolución sigue siendo `INCLUIDA_EN_APERTURA`, con cero movimientos. Lo
   * único que agrega es el motivo, la marca de decisión forzada y la auditoría.
   * La diferencia de existencias que eso implique se arregla con un
   * `INVENTORY_CORRECTION`, que es de una fase futura y todavía no existe.
   */
  excepcionHistorica?: boolean;
  /**
   * El mismo artículo ya entró por otro papel del proveedor sin vincular, y
   * quien recibe afirma que ES OTRA ENTREGA. Exige motivo y queda como decisión
   * forzada (`manualOverride`) y en la auditoría.
   */
  otraEntrega?: boolean;
}

/**
 * Revalidar adentro de la transacción, después de tomar el bloqueo.
 *
 * La vista previa se calcula AFUERA —es cara y no tiene por qué ocupar la
 * transacción— así que entre que se calculó y que se tomó el bloqueo alguien
 * pudo haber cambiado lo que ella dio por cierto: desaprobar una unidad de
 * existencia, dar de baja un artículo, apagar el interruptor. Un movimiento
 * escrito con una clasificación vieja no se distingue de uno bueno la semana
 * siguiente.
 *
 * Se revisa con `tx`, no con el cliente global, que es lo único que garantiza
 * leer dentro del mismo bloqueo. Y no escribe nada: si algo cambió, aborta.
 */
async function revalidarDentroDeLaTransaccion(
  tx: Prisma.TransactionClient,
  previa: VistaPreviaDeRecepcion,
  resolucion: Resolucion,
): Promise<void> {
  /* La apertura de la sucursal: su corte y si es ficticia. */
  const apertura = await tx.stockCountSession.findFirst({
    where: { branchId: previa.branchId, status: 'CONFIRMADA' },
    select: { cutoffAt: true, ficticia: true },
  });
  if (!apertura) {
    throw new ConflictError(
      'La sucursal dejó de tener una apertura confirmada mientras se confirmaba la recepción. No se escribió nada.',
    );
  }
  if (apertura.cutoffAt?.toISOString() !== previa.cutoffAt?.toISOString()) {
    throw new ConflictError(
      'El corte de la apertura cambió mientras se confirmaba la recepción. No se escribió nada: volvé a mirar la vista previa.',
    );
  }
  if (apertura.ficticia !== previa.aperturaFicticia) {
    throw new ConflictError(
      'La apertura de la sucursal cambió de ficticia a real (o al revés) mientras se confirmaba. No se escribió nada.',
    );
  }

  /* El interruptor, releído: apagarlo tiene que frenar lo que está en vuelo. */
  if (resolucion === 'APLICADA' && !apertura.ficticia) {
    const fila = await tx.stockModuleSetting.findFirst();
    if (fila?.realPurchaseReceiptsEnabled !== true) {
      throw new ConflictError(
        'El interruptor de recepciones reales se apagó mientras se confirmaba. No se escribió nada.',
      );
    }
  }

  /* Lo cubierto por vínculos, releído: alguien pudo vincular en el medio. */
  const docTipo = await tx.document.findUnique({
    where: { id: previa.documentId },
    select: { docType: true },
  });
  const cobertura = await coberturaDeVinculos(
    tx,
    previa.renglones.map((r) => r.documentItemId),
    docTipo?.docType ?? '',
  );
  for (const r of previa.renglones) {
    const ahora = cobertura.get(r.documentItemId)?.cantidad ?? new Decimal(0);
    if (!ahora.equals(new Decimal(r.cantidadCubierta))) {
      throw new ConflictError(
        `El renglón ${r.lineNumber} se vinculó con otro papel mientras se confirmaba. No se escribió nada: volvé a mirar la vista previa.`,
      );
    }
  }

  /* Cada renglón que iba a mover existencias, releído. */
  for (const r of previa.renglones.filter((x) => x.clase === 'MERCADERIA')) {
    const producto = await tx.product.findUnique({
      where: { id: r.productId! },
      select: {
        active: true,
        internalCode: true,
        stockConfig: { select: { status: true, stockUnit: true } },
      },
    });
    if (!producto?.active) {
      throw new ConflictError(
        `El artículo del renglón ${r.lineNumber} se dio de baja mientras se confirmaba. No se escribió nada.`,
      );
    }
    if (producto.stockConfig?.status !== 'APROBADA') {
      throw new ConflictError(
        `La unidad de existencia del renglón ${r.lineNumber} dejó de estar aprobada mientras se confirmaba. No se escribió nada.`,
      );
    }
    if (producto.stockConfig.stockUnit !== r.unidadDeExistencia) {
      throw new ConflictError(
        `La unidad de existencia del renglón ${r.lineNumber} cambió de ${r.unidadDeExistencia} a ` +
          `${producto.stockConfig.stockUnit} mientras se confirmaba. No se escribió nada: la cantidad ` +
          'convertida ya no significaría lo mismo.',
      );
    }
    if (producto.internalCode !== (r.plu ?? '')) {
      throw new ConflictError(
        `El PLU del renglón ${r.lineNumber} cambió mientras se confirmaba. No se escribió nada.`,
      );
    }
  }

  /*
   * El reparto, releído adentro del bloqueo.
   *
   * Es el mismo riesgo que el resto de esta función, con una consecuencia
   * peor: entre la vista previa y la confirmación, otra persona puede haber
   * cambiado a qué sucursal va cada kilo. Escribir con el reparto viejo
   * mandaría mercadería a un local al que ya nadie decidió mandarla, y el
   * resultado se vería recién en la auditoría de los dos locales.
   *
   * Se compara el conjunto entero —sucursales y cantidades— y no sólo la suma:
   * dos repartos que suman lo mismo no son el mismo reparto.
   */
  const repartoAhora = await tx.stockReceiptSplit.findMany({
    where: { documentId: previa.documentId },
    select: { documentItemId: true, branchId: true, quantity: true },
  });
  const comoTexto = (partes: { branchId: string; cantidad: string }[]) =>
    [...partes]
      .sort((a, b) => a.branchId.localeCompare(b.branchId))
      .map((p) => `${p.branchId}=${new Decimal(p.cantidad).toDecimalPlaces(3).toString()}`)
      .join(',');

  const ahoraPorRenglon = new Map<string, { branchId: string; cantidad: string }[]>();
  for (const f of repartoAhora) {
    const lista = ahoraPorRenglon.get(f.documentItemId) ?? [];
    lista.push({ branchId: f.branchId, cantidad: f.quantity.toString() });
    ahoraPorRenglon.set(f.documentItemId, lista);
  }

  for (const r of previa.renglones) {
    const antes = comoTexto(r.reparto);
    const ahora = comoTexto(ahoraPorRenglon.get(r.documentItemId) ?? []);
    if (antes !== ahora) {
      throw new ConflictError(
        `El reparto entre sucursales del renglón ${r.lineNumber} cambió mientras se confirmaba. No se escribió nada: volvé a mirar la vista previa.`,
      );
    }
  }

  /*
   * Y el inicio del control de cada sucursal de destino: todas las que lo
   * tienen, del mismo tipo. 22/12/2026, stock progresivo: una sucursal del
   * reparto sin control no frena; su parte se registra sin mover el libro.
   */
  const destinos = [...new Set(previa.renglones.flatMap((r) => r.reparto.map((p) => p.branchId)))];
  if (destinos.length > 0) {
    const aperturas = await tx.stockCountSession.findMany({
      where: { status: 'CONFIRMADA', kind: 'APERTURA', branchId: { in: destinos } },
      select: { branchId: true, ficticia: true },
    });
    if (new Set(aperturas.map((a) => a.ficticia)).size > 1) {
      throw new ConflictError(
        'Las sucursales del reparto dejaron de tener aperturas del mismo tipo mientras se confirmaba. No se escribió nada.',
      );
    }
  }
}

/**
 * Un comprobante que ya tiene decisión: comparar y contestar.
 *
 * Una sola función para las dos veces que hace falta —antes de abrir la
 * transacción y adentro, después de bloquear— porque si las dos comparaciones
 * no dijeran exactamente lo mismo, el resultado dependería de quién llegó
 * primero.
 *
 * Nunca escribe. Un conflicto es una respuesta, no un asiento.
 */
async function compararConLoGuardado(
  cliente: Pick<typeof prisma, 'stockReceipt' | 'stockOperation'>,
  documentId: string,
  huellaEsperada: string,
  receivedAt: Date,
): Promise<ResultadoDeRecepcion> {
  const recibo = await cliente.stockReceipt.findUnique({
    where: { documentId },
    include: { operation: true },
  });
  if (!recibo) {
    /* Se decidió y desapareció entre dos lecturas: no se inventa un resultado. */
    throw new ConflictError(
      'La decisión de recepción cambió mientras se confirmaba. No se escribió nada: volvé a mirar la vista previa.',
    );
  }
  const op = recibo.operation;
  if (
    op &&
    op.hashVersion === VERSION_DE_LA_HUELLA_DE_RECEPCION &&
    op.contentHash === huellaEsperada
  ) {
    return {
      ok: true,
      yaEstabaAplicada: true,
      operationId: op.id,
      documentId,
      resolucion: recibo.resolution as Resolucion,
      movimientos: op.movementCount,
      receivedAt: recibo.receivedAt.toISOString(),
    };
  }
  throw new ConflictError(
    `Este comprobante ya tiene una recepción registrada (${recibo.resolution}, recibida el ` +
      `${formatCorteAr(recibo.receivedAt)}) con un contenido distinto del que estás confirmando ` +
      `(${formatCorteAr(receivedAt)}). No se escribió nada. La fecha de recepción no se cambia ` +
      `después de decidida.`,
  );
}

export async function aplicarIngresoDeCompra(
  user: AuthUser,
  input: RecibirInput,
): Promise<ResultadoDeRecepcion> {
  await exigirPermiso(user, PERMISSIONS.STOCKERP_RECEPCION_CONFIRMAR, {
    entity: 'StockReceipt',
    entityId: input.documentId,
    detalle: 'confirmar recepción',
  });
  if (input.excepcionHistorica) {
    await exigirPermiso(user, PERMISSIONS.STOCKERP_EXCEPCION_HISTORICA, {
      entity: 'StockReceipt',
      entityId: input.documentId,
      detalle: 'documentar una excepción histórica',
    });
    if (!input.motivo?.trim()) {
      throw new ValidationError(
        'Documentar una excepción histórica exige escribir por qué. Es lo único que la excepción produce: una constancia.',
      );
    }
  }
  if (!input.confirmado) {
    throw new ValidationError(
      'Falta la segunda confirmación. Recibir mercadería escribe el libro de existencias y no se deshace.',
    );
  }

  const receivedAt = instanteDesdeHoraArgentina(input.fecha, input.hora);

  /*
   * Ante un fallo de serialización se reintenta la operación entera, con la
   * MISMA clave: es lo que hace que el reintento sea inofensivo. Tres veces y
   * después se rinde, porque un cuarto intento que falla igual ya no es una
   * carrera sino un problema.
   */
  for (let intento = 1; intento <= 3; intento += 1) {
    try {
      return await aplicar(user, input, receivedAt);
    } catch (e) {
      const codigo = e instanceof Prisma.PrismaClientKnownRequestError ? e.code : null;
      if (codigo === 'P2002') return await resolverCarrera(user, input, receivedAt);
      const serializacion =
        e instanceof Prisma.PrismaClientUnknownRequestError &&
        /40001|could not serialize/i.test(e.message);
      if (serializacion && intento < 3) continue;
      throw e;
    }
  }
  throw new ConflictError('La recepción no se pudo aplicar después de tres intentos.');
}

async function aplicar(
  user: AuthUser,
  input: RecibirInput,
  receivedAt: Date,
): Promise<ResultadoDeRecepcion> {
  /* La vista previa se calcula FUERA de la transacción y se revalida adentro. */
  if (input.otraEntrega && !input.motivo?.trim()) {
    throw new ValidationError(
      'Declarar que es otra entrega exige escribir por qué: si no lo es, la mercadería entraría dos veces.',
    );
  }
  const previa = await vistaPreviaDeRecepcion(user, {
    documentId: input.documentId,
    receivedAt,
    otraEntrega: input.otraEntrega === true,
  });

  /*
   * YA DECIDIDA: antes de contestar «ya estaba aplicada» hay que COMPARAR.
   *
   * Contestar que ya estaba aplicada sin mirar el contenido es lo que hace que
   * una segunda confirmación con otra fecha de recepción parezca haber sido
   * atendida cuando en realidad se ignoró. El reintento legítimo manda la misma
   * fecha y hora, así que da la misma huella; cualquier otra cosa es un
   * conflicto y se contesta como tal, sin escribir nada.
   *
   * Va antes del control del interruptor a propósito: si alguien lo apagó
   * después de aplicar, el reintento tiene que seguir devolviendo lo que ya
   * pasó, no un rechazo.
   */
  if (previa.yaDecidida) {
    if (!previa.resolucionPrevista) {
      throw new ConflictError(
        'Este comprobante ya tiene una recepción decidida y no se pudo recalcular para compararla. No se escribió nada.',
      );
    }
    return await compararConLoGuardado(
      prisma,
      input.documentId,
      huellaDeRecepcion({
        documentId: input.documentId,
        branchId: previa.branchId,
        receivedAt,
        resolucion: previa.resolucionPrevista,
        renglones: previa.renglones,
      }),
      receivedAt,
    );
  }

  if (previa.impedimentos.length > 0) {
    throw new ValidationError(`No se puede recibir: ${previa.impedimentos.join(' · ')}`);
  }
  if (!previa.resolucionPrevista) {
    throw new ValidationError('No se pudo determinar qué corresponde hacer con este comprobante.');
  }

  const resolucion = previa.resolucionPrevista;

  /*
   * La excepción histórica NO es una llave que abra el corte.
   *
   * Si la mercadería llegó después del corte, no hay nada histórico que
   * documentar: entra por la puerta normal. Y si llegó antes, lo único que la
   * excepción hace es dejar constancia de una decisión SIN movimientos. En
   * ninguno de los dos casos escribe un asiento con fecha anterior al corte:
   * eso sumaría historia vieja sobre un saldo que ya la contiene.
   */
  if (input.excepcionHistorica && resolucion !== 'INCLUIDA_EN_APERTURA') {
    throw new ValidationError(
      'La excepción histórica sólo aplica a mercadería que llegó en la fecha del corte o antes. ' +
        'Esta recepción es posterior al corte y entra por el camino normal.',
    );
  }

  /* El interruptor, antes de tocar nada. La base lo vuelve a comprobar. */
  if (resolucion === 'APLICADA') {
    if (previa.aperturaFicticia) {
      if (!esUnaBaseDePruebas(process.env.DATABASE_URL)) {
        throw new ForbiddenError(
          'Esta base no admite datos de homologación, y la apertura de la sucursal es ficticia.',
        );
      }
    } else {
      const { encendido } = await interruptorDeRecepcionesReales();
      if (!encendido) {
        await recordAudit({
          userId: user.id,
          action: AUDIT_ACTIONS.STOCKERP_BLOQUEADO_INTERRUPTOR,
          entity: 'StockReceipt',
          entityId: input.documentId,
          after: { motivo: 'El interruptor de recepciones reales está apagado.' },
        });
        throw new ForbiddenError(
          'El interruptor de recepciones reales de Stock ERP está apagado. Los saldos todavía no incluyen ventas, así que recibir mercadería real haría crecer un inventario que nada descuenta.',
        );
      }
    }
  }

  const clave = claveDeRecepcion(input.documentId);
  const huella = huellaDeRecepcion({
    documentId: input.documentId,
    branchId: previa.branchId,
    receivedAt,
    resolucion,
    renglones: previa.renglones,
  });

  return prisma.$transaction(async (tx) => {
    /* 1. Bloquear y releer el comprobante. */
    await tx.$executeRaw`SELECT id FROM "documents" WHERE id = ${input.documentId} FOR UPDATE`;
    const doc = await tx.document.findUnique({
      where: { id: input.documentId },
      include: { stockReceipt: true },
    });
    if (!doc) throw new NotFoundError('No existe ese comprobante.');

    /* 2. Sigue validado. */
    if (doc.status !== 'VALIDADO') {
      throw new ValidationError(`El comprobante cambió a ${doc.status} mientras se confirmaba.`);
    }
    /*
     * Alguien decidió entre que se calculó la vista previa y que se tomó el
     * bloqueo. Misma comparación que afuera: la huella decide, no el hecho de
     * que exista una fila.
     */
    if (doc.stockReceipt) {
      return await compararConLoGuardado(tx, doc.id, huella, receivedAt);
    }

    /*
     * 3. Revalidar TODO lo que la vista previa dio por cierto, con `tx`.
     *
     * Sucursal, apertura, corte, interruptor, artículos, unidades y la
     * clasificación de cada renglón. La vista previa se calculó afuera del
     * bloqueo y pudo quedar vieja.
     */
    await revalidarDentroDeLaTransaccion(tx, previa, resolucion);

    /* 4. La operación con la misma clave, si ya existe. */
    const opPrevia = await tx.stockOperation.findUnique({ where: { operationKey: clave } });
    if (opPrevia) {
      if (
        opPrevia.hashVersion === VERSION_DE_LA_HUELLA_DE_RECEPCION &&
        opPrevia.contentHash === huella
      ) {
        return {
          ok: true as const,
          yaEstabaAplicada: true,
          operationId: opPrevia.id,
          documentId: doc.id,
          resolucion,
          movimientos: opPrevia.movementCount,
          receivedAt: receivedAt.toISOString(),
        };
      }
      throw new ConflictError(
        'Ya se aplicó una recepción para este comprobante con un contenido distinto. No se escribe nada: revisá qué cambió.',
      );
    }

    /*
     * Las resoluciones que NO escriben libro se registran igual, con su
     * operación y su huella. Que no muevan existencias no las hace menos
     * decisiones: «esto ya estaba en la apertura» es exactamente lo que impide
     * que alguien lo reciba después por las dudas.
     */
    if (resolucion !== 'APLICADA') {
      const operacion = await tx.stockOperation.create({
        data: {
          operationKey: clave,
          kind: 'RECEPCION_COMPRA',
          hashVersion: VERSION_DE_LA_HUELLA_DE_RECEPCION,
          contentHash: huella,
          documentId: doc.id,
          branchId: doc.branchId,
          requestedById: user.id,
          receivedAt,
          movementCount: 0,
          result: { resolucion, movimientos: 0, receivedAt: receivedAt.toISOString() },
        },
      });
      await tx.stockReceipt.create({
        data: {
          documentId: doc.id,
          branchId: doc.branchId,
          receivedAt,
          resolution: resolucion,
          operationId: operacion.id,
          decidedById: user.id,
          reason:
            input.motivo?.trim() ||
            (resolucion === 'INCLUIDA_EN_APERTURA'
              ? 'La mercadería llegó en la fecha del corte o antes: ya está contada en la apertura.'
              : previa.renglones.some((r) => r.clase === 'CUBIERTO')
                ? `La mercadería de este comprobante entra por el papel vinculado (${[...new Set(previa.renglones.filter((r) => r.cubiertoPor).map((r) => r.cubiertoPor))].join(', ')}).`
                : 'El comprobante no tiene mercadería con impacto en existencias.'),
          manualOverride: input.excepcionHistorica === true,
        },
      });

      /*
       * Y el evento para Contabilidad, en esta misma transacción.
       *
       * Acá y no en `confirmDocument`: la recepción es un hecho de STOCK y se
       * registra acá. Antes se emitía leyendo `PurchaseMovement` al confirmar
       * el comprobante, y eso informaba la misma mercadería dos veces —una por
       * el remito y otra por la factura que lo cubre—.
       *
       * Dentro de la transacción porque el asiento del libro y su evento son el
       * mismo hecho. Si Stock no está configurado, devuelve el motivo y no
       * lanza: la recepción se aplica igual.
       */
      if (sePublicaStockAContabilidad()) {
        await encolarRecepcionDesdeStock(tx, doc.id);
      }
      await recordAudit(
        {
          userId: user.id,
          action: AUDIT_ACTIONS.STOCKERP_RECEPCION_DECIDIDA,
          entity: 'StockReceipt',
          entityId: doc.id,
          after: {
            resolucion,
            receivedAt: receivedAt.toISOString(),
            movimientos: 0,
            huella,
            excepcionHistorica: input.excepcionHistorica === true,
            motivo: input.motivo?.trim() ?? null,
          },
        },
        tx,
      );
      return {
        ok: true as const,
        yaEstabaAplicada: false,
        operationId: operacion.id,
        documentId: doc.id,
        resolucion,
        movimientos: 0,
        receivedAt: receivedAt.toISOString(),
      };
    }

    /* --- APLICADA: acá sí se escribe el libro --------------------------- */

    const operacion = await tx.stockOperation.create({
      data: {
        operationKey: clave,
        kind: 'RECEPCION_COMPRA',
        hashVersion: VERSION_DE_LA_HUELLA_DE_RECEPCION,
        contentHash: huella,
        documentId: doc.id,
        branchId: doc.branchId,
        requestedById: user.id,
        receivedAt,
      },
    });

    /*
     * Orden determinístico por `documentItemId`.
     *
     * Dos renglones del MISMO producto generan dos movimientos, cada uno con su
     * `documentItemId`, y el saldo se encadena: el `balanceAfterSeq` del
     * segundo parte del primero. Agruparlos en uno solo perdería de qué renglón
     * salió cada cosa, que es justo lo que después nadie puede reconstruir.
     */
    const aEscribir = previa.renglones
      .filter((r) => r.clase === 'MERCADERIA')
      .sort((a, b) => a.documentItemId.localeCompare(b.documentItemId));

    /*
     * Un movimiento por renglón Y POR SUCURSAL.
     *
     * Sin reparto hay un destino —la sucursal del comprobante— y esto escribe
     * exactamente lo que escribía antes. Con reparto hay uno por sucursal, y
     * cada uno es un movimiento completo: su cantidad, su parte de lo
     * facturado, su parte del peso y de las piezas. Repartir en la cabeza y
     * escribir un solo movimiento «de la empresa» sería inventar una sucursal
     * que no existe, y después nadie sabría de dónde sacar lo que le toca a
     * cada local.
     */
    /*
     * Stock progresivo: cada destino mueve el libro sólo si el artículo tiene control en esa
     * sucursal y la mercadería llegó después de su pesaje. Lo demás queda registrado en la compra.
     */
    const todas = aEscribir.flatMap((r) =>
      destinosDeRenglon(r, doc.branchId).map((d) => ({ renglon: r, destino: d })),
    );
    const aplicaciones: typeof todas = [];
    const sinMovimiento: { documentItemId: string; branchId: string; motivo: string }[] = [];
    for (const a of todas) {
      const c = await controlDelArticulo(tx, a.renglon.productId!, a.destino.branchId);
      if (c.estado === 'CONTROLADO' && receivedAt.getTime() > c.cutoffAt.getTime()) {
        aplicaciones.push(a);
      } else {
        sinMovimiento.push({
          documentItemId: a.renglon.documentItemId,
          branchId: a.destino.branchId,
          motivo: c.estado === 'CONTROLADO' ? 'ANTERIOR_AL_PESAJE' : 'SIN_CONTROL',
        });
      }
    }

    /* Bloqueo de saldos en orden determinístico, para no abrazarse. */
    const saldosATomar = [
      ...new Set(aplicaciones.map((a) => `${a.renglon.productId!}|${a.destino.branchId}`)),
    ].sort();
    for (const llave of saldosATomar) {
      const [pid, bid] = llave.split('|');
      await tx.$executeRaw`SELECT id FROM "stock_balance" WHERE "productId" = ${pid} AND "branchId" = ${bid} FOR UPDATE`;
    }

    /* El saldo vivo es por artículo Y sucursal: son libros distintos. */
    const saldoVivo = new Map<string, Decimal>();
    let movimientos = 0;

    for (const { renglon: r, destino } of aplicaciones) {
      const pid = r.productId!;
      const bid = destino.branchId;
      const cantidad = new Decimal(destino.cantidad);
      const saldoActual = await tx.stockBalance.findUnique({
        where: { productId_branchId: { productId: pid, branchId: bid } },
      });
      const anterior =
        saldoVivo.get(`${pid}|${bid}`) ?? new Decimal(saldoActual?.quantity?.toString() ?? '0');
      const posterior = anterior.plus(cantidad);
      saldoVivo.set(`${pid}|${bid}`, posterior);

      /*
       * El identificador del movimiento y su clave de idempotencia sólo llevan
       * la sucursal cuando el renglón se repartió.
       *
       * Así una recepción sin reparto escribe los mismos identificadores que
       * antes —los que ya tienen las recepciones aplicadas— y reintentarla la
       * sigue reconociendo como la misma. Con reparto hacen falta: dos
       * movimientos del mismo renglón necesitan dos claves distintas, o la
       * base rechaza el segundo por repetido.
       */
      const sufijo = r.reparto.length > 0 ? `-${bid}` : '';
      const movId = `${operacion.id}-${r.documentItemId}${sufijo}`;
      const claveIdempotente = `${clave}:${r.documentItemId}${r.reparto.length > 0 ? `:${bid}` : ''}`;

      await tx.$executeRaw`
        INSERT INTO "stock_ledger"
          ("id","txId","productId","pluHistorico","branchId","type","direction",
           "quantity","unit","effectiveAt","operationId","userId","idempotencyKey",
           "balanceAfterSeq","documentId","documentItemId","invoicedQuantity",
           "invoicedUnit","pieceCount","realWeightKg","conversionFactorUsed",
           "reason","createdAt")
        VALUES (${movId}, txid_current(), ${pid}, ${r.plu ?? ''}, ${bid},
                'PURCHASE_IN'::"StockMovementType", 'IN'::"StockDirection",
                ${cantidad.toString()}::numeric, ${r.unidadDeExistencia!}::"StockUnit",
                ${receivedAt}, ${operacion.id}, ${user.id},
                ${claveIdempotente}, ${posterior.toString()}::numeric,
                ${doc.id}, ${r.documentItemId},
                ${destino.cantidadFacturada}::numeric, ${r.unidadFacturada}::"StockUnit",
                ${destino.piezas}, ${destino.pesoKg}::numeric, ${r.factorUsado}::numeric,
                ${r.reparto.length > 0 ? 'Recepción de compra (reparto entre sucursales)' : 'Recepción de compra'},
                now())`;

      if (saldoActual) {
        await tx.stockBalance.update({
          where: { id: saldoActual.id },
          data: {
            quantity: posterior.toString(),
            lastLedgerId: movId,
            lastOperationId: operacion.id,
            version: { increment: 1 },
          },
        });
      } else {
        /*
         * Un artículo que entró al catálogo después del corte nunca tuvo
         * apertura. Su saldo nace acá, y se marca como tal: mezclarlo con los
         * que vienen de un conteo borraría la diferencia entre «se contó» y
         * «apareció después».
         */
        await tx.stockBalance.create({
          data: {
            productId: pid,
            branchId: bid,
            quantity: posterior.toString(),
            unit: r.unidadDeExistencia! as 'KG' | 'UNIT',
            lastLedgerId: movId,
            lastOperationId: operacion.id,
            openingSource: 'POSTERIOR_AL_CORTE',
          },
        });
      }
      movimientos += 1;
    }

    const resultado = {
      resolucion,
      movimientos,
      receivedAt: receivedAt.toISOString(),
      documentId: doc.id,
      ...(sinMovimiento.length > 0 ? { sinMovimiento } : {}),
      renglones: aEscribir.map((r) => ({
        documentItemId: r.documentItemId,
        plu: r.plu,
        cantidad: r.cantidadDeExistencia,
        unidad: r.unidadDeExistencia,
        /* Con reparto, el resultado dice adónde fue cada parte. Sin él, nada. */
        ...(r.reparto.length > 0
          ? {
              reparto: destinosDeRenglon(r, doc.branchId).map((d) => ({
                branchId: d.branchId,
                cantidad: d.cantidad,
              })),
            }
          : {}),
      })),
    };
    await tx.stockOperation.update({
      where: { id: operacion.id },
      data: { movementCount: movimientos, result: resultado },
    });
    await tx.stockReceipt.create({
      data: {
        documentId: doc.id,
        branchId: doc.branchId,
        receivedAt,
        resolution: 'APLICADA',
        operationId: operacion.id,
        decidedById: user.id,
        reason: input.motivo?.trim() || null,
        manualOverride: input.otraEntrega === true,
      },
    });

    /*
     * Y el evento para Contabilidad, en esta misma transacción.
     *
     * Acá y no en `confirmDocument`: la recepción es un hecho de STOCK y se
     * registra acá. Antes se emitía leyendo `PurchaseMovement` al confirmar
     * el comprobante, y eso informaba la misma mercadería dos veces —una por
     * el remito y otra por la factura que lo cubre—.
     *
     * Dentro de la transacción porque el asiento del libro y su evento son el
     * mismo hecho. Si Stock no está configurado, devuelve el motivo y no
     * lanza: la recepción se aplica igual.
     */
    if (sePublicaStockAContabilidad()) {
      await encolarRecepcionDesdeStock(tx, doc.id);
    }
    await recordAudit(
      {
        userId: user.id,
        action: AUDIT_ACTIONS.STOCKERP_RECEPCION_APLICADA,
        entity: 'StockReceipt',
        entityId: doc.id,
        after: { ...resultado, huella },
      },
      tx,
    );

    return {
      ok: true as const,
      yaEstabaAplicada: false,
      operationId: operacion.id,
      documentId: doc.id,
      resolucion,
      movimientos,
      receivedAt: receivedAt.toISOString(),
    };
  });
}

/**
 * Dos confirmaciones a la vez: una ganó y la otra chocó con la unicidad.
 *
 * Una violación de unicidad **no demuestra** idempotencia por sí sola: sólo
 * dice que hubo un choque. Hay que releer en una transacción NUEVA —la anterior
 * abortó— y comparar versión y huella.
 */
async function resolverCarrera(
  user: AuthUser,
  input: RecibirInput,
  receivedAt: Date,
): Promise<ResultadoDeRecepcion> {
  const clave = claveDeRecepcion(input.documentId);
  const op = await prisma.stockOperation.findUnique({ where: { operationKey: clave } });
  const recibo = await prisma.stockReceipt.findUnique({ where: { documentId: input.documentId } });

  const previa = await vistaPreviaDeRecepcion(user, { documentId: input.documentId, receivedAt });
  const resolucion = previa.yaDecidida?.resolucion ?? previa.resolucionPrevista;
  if (!resolucion) {
    throw new ConflictError('Otra confirmación se adelantó y no se pudo resolver el estado.');
  }
  const huella = huellaDeRecepcion({
    documentId: input.documentId,
    branchId: previa.branchId,
    receivedAt: recibo?.receivedAt ?? receivedAt,
    resolucion,
    renglones: previa.renglones,
  });

  if (op && op.hashVersion === VERSION_DE_LA_HUELLA_DE_RECEPCION && op.contentHash === huella) {
    await recordAudit({
      userId: user.id,
      action: AUDIT_ACTIONS.STOCKERP_RECEPCION_SIMULTANEA,
      entity: 'StockReceipt',
      entityId: input.documentId,
      after: { resuelto: 'ALREADY_APPLIED', operationId: op.id },
    });
    return {
      ok: true,
      yaEstabaAplicada: true,
      operationId: op.id,
      documentId: input.documentId,
      resolucion,
      movimientos: op.movementCount,
      receivedAt: (recibo?.receivedAt ?? receivedAt).toISOString(),
    };
  }

  await recordAudit({
    userId: user.id,
    action: AUDIT_ACTIONS.STOCKERP_CONFLICTO_DE_HUELLA,
    entity: 'StockReceipt',
    entityId: input.documentId,
    after: { huellaEsperada: huella, huellaGuardada: op?.contentHash ?? null },
  });
  throw new ConflictError(
    'Otra confirmación se adelantó con un contenido distinto. No se escribió nada: mirá la vista previa antes de volver a intentar.',
  );
}
