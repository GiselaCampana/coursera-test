import 'server-only';
import { prisma } from '@/lib/db';
import { Prisma } from '@prisma/client';
import { Decimal } from '@/lib/money';
import type { AuthUser } from '@/lib/auth/session';
import { hasPermission } from '@/lib/auth/session';
import { PERMISSIONS } from '@/lib/auth/permissions';
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from '@/lib/errors';
import { AUDIT_ACTIONS, recordAudit } from '@/lib/services/audit';

/**
 * **Remito ↔ factura: la misma mercadería, dos papeles.**
 *
 * Un renglón de FACTURA se vincula con uno o más renglones de REMITO (y al
 * revés), cada vínculo con su cantidad: así se cubren las entregas parciales, el
 * orden en que lleguen los papeles y las sucursales distintas (el remito queda
 * en la sucursal que recibió la mercadería; la factura, en la que la cargó).
 *
 * La regla que el vínculo hace cumplir en la recepción
 * (`stock-erp-recepcion.ts`): **cada unidad entra al libro una sola vez**.
 *
 *  - Lo vinculado entra por el REMITO, que es el papel que acompaña la
 *    mercadería. La factura sólo recibe lo que no está vinculado.
 *  - Si la factura ya se había recibido cuando se vincula, lo que ella ya
 *    ingresó queda registrado en `coveredByInvoice` y el remito no lo vuelve a
 *    ingresar.
 *  - Si los DOS ya se habían recibido por esas mismas unidades, el doble
 *    ingreso ya ocurrió: vincular no lo arregla en silencio. Se rechaza y se
 *    corrige primero con una reversión.
 *
 * La deuda no participa: sale sólo de la factura (un remito no agenda pago).
 */

export interface VincularInput {
  facturaItemId: string;
  remitoItemId: string;
  /** Cantidad en la unidad del papel (la de los dos renglones, que debe coincidir). */
  cantidad: string;
  motivo?: string | null;
}

export interface ResultadoDelVinculo {
  vinculoId: string;
  cantidad: string;
  /** Lo que ya había entrado por la factura: el remito no lo vuelve a ingresar. */
  cubiertoPorLaFactura: string;
  /** Lo que todavía falta que entre, y por qué papel. */
  entraPorElRemito: string;
  remitoYaRecibido: boolean;
  facturaYaRecibida: boolean;
}

function exigir(user: AuthUser) {
  if (!hasPermission(user, PERMISSIONS.STOCKERP_RECEPCION_CONFIRMAR)) {
    throw new ForbiddenError(
      `Tu usuario no tiene el permiso «${PERMISSIONS.STOCKERP_RECEPCION_CONFIRMAR}». Vincular decide qué mercadería entra al libro.`,
    );
  }
}

const suma = (xs: { toString(): string }[]) => xs.reduce<Decimal>((a, x) => a.plus(new Decimal(x.toString())), new Decimal(0));

/** Lo que un renglón ingresó al libro, en la unidad del papel (entradas menos reversiones). */
async function ingresadoPor(tx: Prisma.TransactionClient, documentItemId: string): Promise<Decimal> {
  const movs = await tx.stockLedger.findMany({
    where: { documentItemId, type: 'PURCHASE_IN' },
    select: { direction: true, invoicedQuantity: true },
  });
  return movs.reduce(
    (a, m) => (m.direction === 'IN' ? a.plus(new Decimal(m.invoicedQuantity?.toString() ?? '0')) : a.minus(new Decimal(m.invoicedQuantity?.toString() ?? '0'))),
    new Decimal(0),
  );
}

export async function vincularRemitoConFactura(user: AuthUser, input: VincularInput): Promise<ResultadoDelVinculo> {
  exigir(user);
  let cantidad: Decimal;
  try {
    cantidad = new Decimal(input.cantidad);
  } catch {
    throw new ValidationError('La cantidad a vincular no es un número.');
  }
  if (cantidad.lessThanOrEqualTo(0)) throw new ValidationError('La cantidad a vincular tiene que ser mayor que cero.');
  if (!cantidad.equals(cantidad.toDecimalPlaces(4))) throw new ValidationError('La cantidad admite hasta cuatro decimales, como el papel.');

  return prisma.$transaction(
    async (tx) => {
      const items = await tx.documentItem.findMany({
        where: { id: { in: [input.facturaItemId, input.remitoItemId] } },
        select: { id: true, documentId: true },
      });
      const docIds = [...new Set(items.map((i) => i.documentId))].sort();
      /* Candado sobre los dos comprobantes, en orden: una recepción en vuelo espera. */
      for (const id of docIds) await tx.$executeRaw`SELECT id FROM "documents" WHERE id = ${id} FOR UPDATE`;

      const leer = (id: string) =>
        tx.documentItem.findUnique({
          where: { id },
          include: {
            document: { select: { id: true, docType: true, status: true, supplierId: true, fullNumber: true, branchId: true, stockReceipt: { select: { resolution: true } } } },
            deliveryLinksAsInvoice: { select: { quantity: true, coveredByInvoice: true } },
            deliveryLinksAsDelivery: { select: { quantity: true } },
          },
        });
      const f = await leer(input.facturaItemId);
      const r = await leer(input.remitoItemId);
      if (!f || !r) throw new NotFoundError('No existe alguno de los dos renglones.');
      if (f.document.docType !== 'FACTURA') throw new ValidationError('El primer renglón tiene que ser de una FACTURA.');
      if (r.document.docType !== 'REMITO') throw new ValidationError('El segundo renglón tiene que ser de un REMITO.');
      if (f.document.status !== 'VALIDADO' || r.document.status !== 'VALIDADO') {
        throw new ValidationError('Los dos comprobantes tienen que estar validados.');
      }
      if (!f.document.supplierId || f.document.supplierId !== r.document.supplierId) {
        throw new ValidationError('Remito y factura tienen que ser del mismo proveedor.');
      }
      if (!f.productId || f.productId !== r.productId) {
        throw new ValidationError('Los dos renglones tienen que ser del mismo artículo.');
      }
      if (f.unit !== r.unit) {
        throw new ValidationError(`La factura está en ${f.unit} y el remito en ${r.unit}: no se convierte solo.`);
      }
      if (f.expenseKind || r.expenseKind) throw new ValidationError('Un gasto no se vincula: no es mercadería.');

      const libreFactura = new Decimal(f.quantity.toString()).minus(suma(f.deliveryLinksAsInvoice.map((v) => v.quantity)));
      const libreRemito = new Decimal(r.quantity.toString()).minus(suma(r.deliveryLinksAsDelivery.map((v) => v.quantity)));
      if (cantidad.greaterThan(libreFactura)) {
        throw new ValidationError(`Al renglón de la factura ${f.document.fullNumber} le quedan ${libreFactura.toString()} ${f.unit} sin vincular.`);
      }
      if (cantidad.greaterThan(libreRemito)) {
        throw new ValidationError(`Al renglón del remito ${r.document.fullNumber} le quedan ${libreRemito.toString()} ${r.unit} sin vincular.`);
      }

      const facturaRecibida = f.document.stockReceipt?.resolution === 'APLICADA';
      const remitoRecibido = r.document.stockReceipt?.resolution === 'APLICADA';
      let cubierto = new Decimal(0);
      if (facturaRecibida) {
        const ingresado = await ingresadoPor(tx, f.id);
        const yaCubierto = suma(f.deliveryLinksAsInvoice.map((v) => v.coveredByInvoice));
        const disponible = Decimal.max(new Decimal(0), ingresado.minus(yaCubierto));
        cubierto = Decimal.min(cantidad, disponible);
      }
      if (remitoRecibido && cubierto.greaterThan(0)) {
        throw new ConflictError(
          `La factura ${f.document.fullNumber} y el remito ${r.document.fullNumber} ya se recibieron los dos: ` +
            `${cubierto.toString()} ${f.unit} entraron dos veces. Vincular no lo corrige en silencio: primero hay que ` +
            'revertir una de las dos recepciones (o ajustar) y después vincular. Ver la consulta de datos históricos.',
        );
      }

      const vinculo = await tx.stockDeliveryLink.create({
        data: {
          invoiceItemId: f.id,
          deliveryItemId: r.id,
          quantity: cantidad.toString(),
          coveredByInvoice: cubierto.toString(),
          reason: input.motivo?.trim() || null,
          createdById: user.id,
        },
      });
      const resultado: ResultadoDelVinculo = {
        vinculoId: vinculo.id,
        cantidad: cantidad.toString(),
        cubiertoPorLaFactura: cubierto.toString(),
        entraPorElRemito: cantidad.minus(cubierto).toString(),
        remitoYaRecibido: remitoRecibido,
        facturaYaRecibida: facturaRecibida,
      };
      await recordAudit(
        {
          userId: user.id,
          action: AUDIT_ACTIONS.STOCKERP_VINCULO_REMITO_FACTURA,
          entity: 'StockDeliveryLink',
          entityId: vinculo.id,
          after: { ...resultado, factura: f.document.fullNumber, remito: r.document.fullNumber, articulo: f.productId },
          reason: input.motivo?.trim() || undefined,
        },
        tx,
      );
      return resultado;
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
  );
}

/** Renglones del otro papel del mismo proveedor y artículo con cantidad sin vincular. */
export async function candidatosParaVincular(user: AuthUser, documentItemId: string) {
  if (!hasPermission(user, PERMISSIONS.STOCKERP_VER)) throw new ForbiddenError(`Falta el permiso «${PERMISSIONS.STOCKERP_VER}».`);
  const it = await prisma.documentItem.findUnique({ where: { id: documentItemId }, include: { document: true } });
  if (!it || !it.productId) throw new NotFoundError('No existe ese renglón de mercadería.');
  const otro = it.document.docType === 'FACTURA' ? 'REMITO' : 'FACTURA';
  const candidatos = await prisma.documentItem.findMany({
    where: { productId: it.productId, unit: it.unit, document: { supplierId: it.document.supplierId, docType: otro, status: 'VALIDADO' } },
    include: {
      document: { select: { id: true, fullNumber: true, issueDate: true, branch: { select: { name: true } }, stockReceipt: { select: { resolution: true } } } },
      deliveryLinksAsInvoice: { select: { quantity: true } },
      deliveryLinksAsDelivery: { select: { quantity: true } },
    },
    orderBy: { document: { issueDate: 'asc' } },
  });
  return candidatos
    .map((c) => ({
      documentItemId: c.id,
      comprobante: c.document.fullNumber,
      sucursal: c.document.branch.name,
      recibido: c.document.stockReceipt?.resolution === 'APLICADA',
      libre: new Decimal(c.quantity.toString()).minus(suma([...c.deliveryLinksAsInvoice, ...c.deliveryLinksAsDelivery].map((v) => v.quantity))).toString(),
      unidad: c.unit,
    }))
    .filter((c) => new Decimal(c.libre).greaterThan(0));
}
