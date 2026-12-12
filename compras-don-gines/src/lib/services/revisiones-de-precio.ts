import 'server-only';
import { Prisma as Sql, type Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { Decimal } from '@/lib/money';
import { ahora } from '@/lib/datetime';
import { aumentoPorcentual } from '@/lib/domain/pesos';
import { puedeVerPreciosAbonados } from './precios-abonados';
import { encolarRevisionDePrecioParaVentas } from './ventas/salida';
import { recordAudit, AUDIT_ACTIONS } from './audit';
import type { AuthUser } from '@/lib/auth/session';

/**
 * **La suba de costo y la decisión de los propietarios.**
 *
 * Al confirmar una factura, cada renglón de mercadería se compara contra el
 * último precio **efectivamente abonado** del mismo proveedor, artículo y
 * unidad. Si subió, queda un aviso agrupado por factura para que Gisela y
 * Mathías decidan si quieren que Ventas revise el precio de venta.
 *
 * Tres cosas que este módulo no hace, a propósito:
 *
 * - **No frena la factura.** El operador guarda normalmente; una suba no es un
 *   error de carga.
 * - **No toca el precio de venta.** Ni siquiera cuando el propietario pide la
 *   revisión: eso sale como pedido hacia Ventas, que es su maestro.
 * - **No inventa referencias.** Sin un precio anterior pagado no hay
 *   porcentaje, y entonces no hay aviso: «sin referencia» no es «aumentó».
 *
 * Y una que sí hace: comparar contra lo **pagado**, no contra lo facturado. Una
 * factura en discusión, impaga o anulada no es un antecedente de precio.
 */

export const MINIMO_PARA_AVISAR_PCT = () => {
  const v = Number(process.env.COMPRAS_AUMENTO_MINIMO_PCT);
  return Number.isFinite(v) && v >= 0 ? v : 0;
};

export class ReferenciaCambiadaError extends Error {
  constructor(
    readonly esperada: string | null,
    readonly vigente: string | null,
  ) {
    super(
      `El costo anterior cambió durante la carga: la pantalla mostraba ${esperada ?? 'sin referencia'} ` +
        `y ahora la referencia vigente es ${vigente ?? 'sin referencia'}. Revisá el comparativo ` +
        'antes de decidir.',
    );
    this.name = 'ReferenciaCambiadaError';
  }
}

/**
 * El último precio neto efectivamente abonado de cada artículo, por unidad.
 *
 * Dos decisiones:
 *
 * - **Interna**: no pasa por el permiso de propietario, porque esto no le
 *   muestra nada a nadie —calcula el porcentaje del aviso en el servidor—. Lo
 *   que está restringido es la lectura, en `ultimosPreciosAbonados`.
 * - **Una consulta para todos los renglones.** Corre dentro de la transacción
 *   que confirma la factura, y una consulta por renglón alargaría el bloqueo de
 *   una factura de veinte renglones por veinte viajes a la base.
 *
 * La clave del mapa es `<productId>|<unidad>`.
 */
export async function ultimosPreciosAbonadosDeArticulos(
  tx: Prisma.TransactionClient,
  proveedorId: string,
  productIds: string[],
  excluyendoDocumentId?: string,
): Promise<Map<string, string>> {
  if (productIds.length === 0) return new Map();

  const excluir = excluyendoDocumentId
    ? Sql.sql`AND d.id <> ${excluyendoDocumentId}`
    : Sql.empty;

  const filas = await tx.$queryRaw<
    { productoId: string; unidad: string; neto: Decimal; cantidad: Decimal }[]
  >(Sql.sql`
    SELECT DISTINCT ON (m."productId", m.unit)
      m."productId" AS "productoId", m.unit::text AS unidad,
      m."netAmount" AS neto, m.quantity AS cantidad
    FROM purchase_movements m
    JOIN documents d ON d.id = m."documentId"
    JOIN payment_schedules p ON p."documentId" = d.id
    JOIN LATERAL (
      SELECT MAX(e."effectiveDate") AS fecha
      FROM payment_events e
      WHERE e."scheduleId" = p.id AND e.kind = 'CONFIRMACION'
        AND e."effectiveDate" <= CURRENT_DATE
    ) ultimo_pago ON ultimo_pago.fecha IS NOT NULL
    WHERE m."supplierId" = ${proveedorId}
      AND m."productId" IN (${Sql.join(productIds)})
      AND m.quantity > 0 AND m."netAmount" > 0
      AND d.status = 'VALIDADO' AND d."docType" = 'FACTURA'
      AND p.status = 'PAGADO' AND p."paidAmount" >= p."plannedAmount"
      ${excluir}
    ORDER BY m."productId", m.unit, ultimo_pago.fecha DESC, m.date DESC, m.id DESC
  `);

  const mapa = new Map<string, string>();
  for (const f of filas) {
    mapa.set(
      `${f.productoId}|${f.unidad}`,
      new Decimal(f.neto.toString()).div(f.cantidad.toString()).toDecimalPlaces(4).toString(),
    );
  }
  return mapa;
}

/**
 * Deja un aviso por cada artículo de la factura cuyo precio subió.
 *
 * Idempotente por `(documentId, productId, unit)`: reconfirmar o reintentar no
 * duplica el aviso ni pisa una decisión ya tomada.
 */
export async function detectarSubasDeCosto(
  tx: Prisma.TransactionClient,
  documentId: string,
  requestedById: string,
): Promise<{ avisos: number }> {
  const doc = await tx.document.findUnique({
    where: { id: documentId },
    select: {
      id: true,
      supplierId: true,
      docType: true,
      items: {
        select: {
          productId: true,
          unit: true,
          quantity: true,
          netAmount: true,
          expenseKind: true,
        },
      },
    },
  });
  /* Sólo una factura fija un precio. Un remito no trae importes. */
  if (!doc || !doc.supplierId || doc.docType !== 'FACTURA') return { avisos: 0 };

  const minimo = new Decimal(MINIMO_PARA_AVISAR_PCT());
  let avisos = 0;

  const referencias = await ultimosPreciosAbonadosDeArticulos(
    tx,
    doc.supplierId,
    [...new Set(doc.items.filter((i) => !i.expenseKind && i.productId).map((i) => i.productId!))],
    documentId,
  );

  for (const it of doc.items) {
    if (it.expenseKind || !it.productId) continue;
    const cantidad = new Decimal(it.quantity.toString());
    if (cantidad.lte(0)) continue;

    const actual = new Decimal(it.netAmount.toString()).div(cantidad).toDecimalPlaces(4);
    if (actual.lte(0)) continue;

    const anterior = referencias.get(`${it.productId}|${it.unit}`) ?? null;
    /* Sin antecedente pagado no hay suba que informar: hay falta de referencia. */
    if (anterior === null) continue;

    const pct = aumentoPorcentual(anterior, actual.toString());
    if (pct === null || new Decimal(pct).lte(minimo)) continue;

    const existente = await tx.priceReview.findUnique({
      where: {
        documentId_productId_unit: {
          documentId,
          productId: it.productId,
          unit: it.unit,
        },
      },
      select: { id: true },
    });
    if (existente) continue;

    await tx.priceReview.create({
      data: {
        documentId,
        productId: it.productId,
        supplierId: doc.supplierId,
        unit: it.unit,
        previousUnitNetPrice: anterior,
        currentUnitNetPrice: actual.toString(),
        increasePct: pct,
        requestedById,
      },
    });
    avisos += 1;
  }

  return { avisos };
}

export interface RevisionParaPropietario {
  id: string;
  documentId: string;
  comprobante: string;
  proveedor: string | null;
  plu: string;
  articulo: string;
  unidad: string;
  precioAnterior: string | null;
  precioActual: string;
  aumentoPct: string | null;
  decision: string;
}

/**
 * Los avisos de suba, agrupados por factura. Sólo para los propietarios.
 *
 * El permiso se verifica acá, en el servidor, y la lista vuelve vacía para
 * cualquier otro usuario: estos datos son precios pagados a proveedores.
 */
export async function revisionesDeCosto(
  user: AuthUser,
  opciones: { soloPendientes?: boolean } = {},
): Promise<{ facturas: { documentId: string; comprobante: string; proveedor: string | null; renglones: RevisionParaPropietario[] }[] }> {
  if (!puedeVerPreciosAbonados(user)) return { facturas: [] };

  const filas = await prisma.priceReview.findMany({
    where: opciones.soloPendientes ? { decision: 'PENDIENTE' } : {},
    orderBy: [{ createdAt: 'desc' }],
    include: {
      document: { select: { fullNumber: true } },
      product: { select: { normalizedName: true, internalCode: true } },
      supplier: { select: { legalName: true } },
    },
  });

  const porFactura = new Map<string, { documentId: string; comprobante: string; proveedor: string | null; renglones: RevisionParaPropietario[] }>();
  for (const f of filas) {
    const grupo = porFactura.get(f.documentId) ?? {
      documentId: f.documentId,
      comprobante: f.document.fullNumber,
      proveedor: f.supplier?.legalName ?? null,
      renglones: [],
    };
    grupo.renglones.push({
      id: f.id,
      documentId: f.documentId,
      comprobante: f.document.fullNumber,
      proveedor: f.supplier?.legalName ?? null,
      plu: f.product.internalCode,
      articulo: f.product.normalizedName,
      unidad: f.unit,
      precioAnterior: f.previousUnitNetPrice?.toString() ?? null,
      precioActual: f.currentUnitNetPrice.toString(),
      aumentoPct: f.increasePct?.toString() ?? null,
      decision: f.decision,
    });
    porFactura.set(f.documentId, grupo);
  }

  return { facturas: [...porFactura.values()] };
}

/**
 * El propietario decide: revisar el precio de venta, o mantenerlo.
 *
 * `referenciaEsperada` es el precio anterior que la pantalla le mostró. Si
 * mientras decidía entró el pago de otra factura y la referencia cambió, esto
 * falla con `ReferenciaCambiadaError` en vez de aplicar una decisión tomada
 * sobre un comparativo que ya no es el vigente.
 *
 * «Mantener» registra la decisión y nada más: el costo real ya quedó
 * registrado al confirmar la factura, y el precio de venta sigue como estaba.
 */
export async function decidirRevisionDePrecio(
  user: AuthUser,
  entrada: {
    id: string;
    decision: 'REVISAR_VENTA' | 'MANTENER_PRECIO';
    referenciaEsperada?: string | null;
  },
): Promise<{ id: string; decision: string; publicado: boolean; motivoSinPublicar?: string }> {
  if (!puedeVerPreciosAbonados(user)) {
    throw new Error('Sólo los propietarios habilitados deciden sobre una suba de costo.');
  }

  return prisma.$transaction(async (tx) => {
    const revision = await tx.priceReview.findUnique({ where: { id: entrada.id } });
    if (!revision) throw new Error(`No existe la revisión de precio ${entrada.id}.`);

    if (entrada.referenciaEsperada !== undefined) {
      const vigente = revision.previousUnitNetPrice?.toString() ?? null;
      const esperada = entrada.referenciaEsperada;
      const iguales =
        (vigente === null && esperada === null) ||
        (vigente !== null && esperada !== null && new Decimal(vigente).equals(new Decimal(esperada)));
      if (!iguales) throw new ReferenciaCambiadaError(esperada, vigente);
    }

    const actualizada = await tx.priceReview.update({
      where: { id: revision.id },
      data: { decision: entrada.decision, decidedById: user.id, decidedAt: ahora() },
    });

    let publicado = false;
    let motivoSinPublicar: string | undefined;
    if (entrada.decision === 'REVISAR_VENTA') {
      const r = await encolarRevisionDePrecioParaVentas(tx, revision.id);
      publicado = r.encolado;
      motivoSinPublicar = r.encolado ? undefined : r.motivo;
    }

    await recordAudit({
      userId: user.id,
      action: AUDIT_ACTIONS.PRICE_REVIEW_DECIDED,
      entity: 'PriceReview',
      entityId: revision.id,
      before: { decision: revision.decision },
      after: {
        decision: actualizada.decision,
        precioAnterior: revision.previousUnitNetPrice?.toString() ?? null,
        precioActual: revision.currentUnitNetPrice.toString(),
        publicadoAVentas: publicado,
        motivoSinPublicar: motivoSinPublicar ?? null,
      },
    }, tx);

    return { id: revision.id, decision: actualizada.decision, publicado, motivoSinPublicar };
  });
}
