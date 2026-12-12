import 'server-only';
import type { Prisma } from '@prisma/client';
import { Decimal, QTY_DP } from '@/lib/money';
import { ahora, toISODate } from '@/lib/datetime';
import { encolar } from '../contabilidad/bandeja';
import { clave, type Sobre } from '../contabilidad/sobre';
import { CONTRATO_CATALOGO, destinoDeVentas, sePublicaAVentas } from './configuracion';

/**
 * **Lo que Compras le debe a Ventas: el costo y el pedido de revisión.**
 *
 * Dos eventos, los dos por la bandeja persistente con clave estable:
 *
 * - `COSTO`: el costo de cada artículo comprado en una factura confirmada, con
 *   el precio neto facturado y —cuando hay medición— el costo por kilo limpio.
 *   Un costo que no se puede calcular viaja **nulo con su motivo**, nunca en
 *   cero: un cero inventado se confundiría con un regalo del proveedor.
 * - `REVISION_DE_PRECIO`: el pedido que un propietario decidió abrir. Es un
 *   pedido, no una orden: Ventas es el maestro del precio de venta y lo
 *   publica con su propia aprobación.
 *
 * Nada de esto cambia un precio de venta desde acá, ni cuando el propietario
 * pide la revisión.
 */

export interface RenglonDeCosto {
  articuloId: string;
  plu: string | null;
  codigoDelProveedor: string | null;
  descripcion: string;
  unidad: string;
  cantidadFacturada: string;
  precioNetoUnitario: string;
  costoUnitario: string;
  /** Los kilos netos que efectivamente entraron, si se midieron. */
  pesoNetoRecibidoKg: string | null;
  origenDelPeso: string | null;
  /** `costo_atribuible ÷ kilos_netos_recibidos`. Nulo si falta medición. */
  costoPorKgLimpio: string | null;
  /** Por qué el costo físico quedó pendiente. Nulo cuando se pudo calcular. */
  costoFisicoPendientePor: string | null;
}

/**
 * El costo por kilo limpio de un renglón, o el motivo de que no se pueda.
 *
 * `costo_atribuible` es `totalCost`, que es el costo que ya arma el dominio de
 * costeo con la política vigente de descuentos, gastos e impuestos: no se
 * recalcula acá para no tener dos políticas.
 */
export function costoPorKgLimpio(renglon: {
  unidad: string;
  costoAtribuible: string;
  pesoNetoRecibidoKg: string | null;
  cantidadRecibidaDeStock?: string | null;
}): { valor: string | null; pendientePor: string | null } {
  const peso = renglon.pesoNetoRecibidoKg;
  if (peso === null) {
    return { valor: null, pendientePor: 'SIN_MEDICION' };
  }
  const kilos = new Decimal(peso);
  if (kilos.lte(0)) {
    return { valor: null, pendientePor: 'SIN_KILOS_RECIBIDOS' };
  }
  if (renglon.unidad !== 'KG') {
    return { valor: null, pendientePor: 'UNIDAD_NO_PESABLE' };
  }
  return {
    valor: new Decimal(renglon.costoAtribuible).div(kilos).toDecimalPlaces(4).toString(),
    pendientePor: null,
  };
}

interface Opciones {
  ambiente: string;
  sintetico: boolean;
  emitidoEn: Date;
}

export function sobreDeCostos(
  doc: {
    id: string;
    docType: string;
    fullNumber: string;
    issueDate: Date | null;
    supplierId: string | null;
    branch: { stockKey: string | null } | null;
    purchaseMode: string;
  },
  renglones: RenglonDeCosto[],
  opciones: Opciones,
): Sobre {
  return {
    contrato: CONTRATO_CATALOGO.nombre,
    version: CONTRATO_CATALOGO.version,
    ambiente: opciones.ambiente,
    sintetico: opciones.sintetico,
    clave: clave('compras', 'costo', doc.id, 1),
    tipo: 'COSTO',
    emitidoEn: opciones.emitidoEn.toISOString(),
    metadatos: {
      sistemaOrigen: 'COMPRAS',
      operacion: { tipo: 'CONFIRMAR_COMPROBANTE', id: doc.id },
      comprobante: { tipo: doc.docType, numero: doc.fullNumber || null, id: doc.id },
      sucursal: doc.branch?.stockKey ?? null,
      entidadCuit: null,
      fechaEconomica: toISODate(doc.issueDate ?? opciones.emitidoEn),
      fechaRegistro: toISODate(opciones.emitidoEn),
    },
    contenido: {
      proveedorId: doc.supplierId,
      modalidadCompra: doc.purchaseMode,
      renglones,
    },
  };
}

export function sobreDeRevisionDePrecio(
  revision: {
    id: string;
    documentId: string;
    productId: string;
    supplierId: string | null;
    unit: string;
    previousUnitNetPrice: Decimal | null;
    currentUnitNetPrice: Decimal;
    increasePct: Decimal | null;
  },
  doc: {
    docType: string;
    fullNumber: string;
    issueDate: Date | null;
    branch: { stockKey: string | null } | null;
  },
  opciones: Opciones,
): Sobre {
  return {
    contrato: CONTRATO_CATALOGO.nombre,
    version: CONTRATO_CATALOGO.version,
    ambiente: opciones.ambiente,
    sintetico: opciones.sintetico,
    clave: clave('compras', 'revision', revision.id, 0),
    tipo: 'REVISION_DE_PRECIO',
    emitidoEn: opciones.emitidoEn.toISOString(),
    metadatos: {
      sistemaOrigen: 'COMPRAS',
      operacion: { tipo: 'DECIDIR_REVISION_DE_PRECIO', id: revision.id },
      comprobante: { tipo: doc.docType, numero: doc.fullNumber || null, id: revision.documentId },
      sucursal: doc.branch?.stockKey ?? null,
      entidadCuit: null,
      fechaEconomica: toISODate(doc.issueDate ?? opciones.emitidoEn),
      fechaRegistro: toISODate(opciones.emitidoEn),
      dependeDe: [clave('compras', 'costo', revision.documentId, 1)],
    },
    contenido: {
      articuloId: revision.productId,
      proveedorId: revision.supplierId,
      unidad: revision.unit,
      precioNetoAnterior: revision.previousUnitNetPrice?.toString() ?? null,
      precioNetoActual: revision.currentUnitNetPrice.toString(),
      aumentoPct: revision.increasePct?.toString() ?? null,
      /* Un pedido: Ventas decide y publica con su propia aprobación. */
      accion: 'REVISAR_PRECIO_DE_VENTA',
    },
  };
}

/** Deja el costo de la factura en la bandeja. Se llama dentro de la transacción. */
export async function encolarCostosParaVentas(
  tx: Prisma.TransactionClient,
  documentId: string,
): Promise<{ encolado: boolean; motivo?: string }> {
  if (!sePublicaAVentas()) {
    return { encolado: false, motivo: 'la publicación a Ventas está apagada' };
  }
  const destino = destinoDeVentas();
  if (!destino) return { encolado: false, motivo: 'la publicación a Ventas está apagada' };

  const doc = await tx.document.findUnique({
    where: { id: documentId },
    include: {
      branch: { select: { stockKey: true } },
      items: {
        orderBy: { lineNumber: 'asc' },
        include: { product: { select: { internalCode: true } } },
      },
    },
  });
  if (!doc) {
    throw new Error(`No se puede encolar el costo de ${documentId}: el comprobante no existe.`);
  }

  const renglones: RenglonDeCosto[] = [];
  for (const it of doc.items) {
    /* Un gasto no es un artículo: se paga, no se costea como mercadería. */
    if (it.expenseKind || !it.productId) continue;

    const cantidad = new Decimal(it.quantity.toString());
    const neto = new Decimal(it.netAmount.toString());
    const peso = it.receivedWeightKg === null ? null : it.receivedWeightKg.toString();
    const fisico = costoPorKgLimpio({
      unidad: it.unit,
      costoAtribuible: it.totalCost.toString(),
      pesoNetoRecibidoKg: peso,
    });

    renglones.push({
      articuloId: it.productId,
      plu: it.product?.internalCode ?? null,
      codigoDelProveedor: it.supplierCode ?? null,
      descripcion: it.description,
      unidad: it.unit,
      cantidadFacturada: cantidad.toDecimalPlaces(QTY_DP).toString(),
      precioNetoUnitario: cantidad.lte(0) ? '0' : neto.div(cantidad).toDecimalPlaces(4).toString(),
      costoUnitario: it.unitCost.toString(),
      pesoNetoRecibidoKg: peso,
      origenDelPeso: it.weightOrigin ?? null,
      costoPorKgLimpio: fisico.valor,
      costoFisicoPendientePor: fisico.pendientePor,
    });
  }

  if (renglones.length === 0) {
    return { encolado: false, motivo: 'el comprobante no tiene renglones de mercadería asociados' };
  }

  const sobre = sobreDeCostos(
    { ...doc, docType: doc.docType, purchaseMode: doc.purchaseMode },
    renglones,
    { ambiente: destino.ambiente, sintetico: destino.sintetico, emitidoEn: ahora() },
  );
  return encolar(tx, 'VENTAS', sobre, { documentId });
}

/** Deja el pedido de revisión en la bandeja. Se llama dentro de la transacción. */
export async function encolarRevisionDePrecioParaVentas(
  tx: Prisma.TransactionClient,
  priceReviewId: string,
): Promise<{ encolado: boolean; motivo?: string }> {
  if (!sePublicaAVentas()) {
    return { encolado: false, motivo: 'la publicación a Ventas está apagada' };
  }
  const destino = destinoDeVentas();
  if (!destino) return { encolado: false, motivo: 'la publicación a Ventas está apagada' };

  const revision = await tx.priceReview.findUnique({
    where: { id: priceReviewId },
    include: {
      document: {
        select: {
          docType: true,
          fullNumber: true,
          issueDate: true,
          branch: { select: { stockKey: true } },
        },
      },
    },
  });
  if (!revision) {
    throw new Error(`No existe la revisión de precio ${priceReviewId}.`);
  }
  if (revision.decision !== 'REVISAR_VENTA') {
    return { encolado: false, motivo: `la decisión es ${revision.decision}` };
  }

  const sobre = sobreDeRevisionDePrecio(revision, revision.document, {
    ambiente: destino.ambiente,
    sintetico: destino.sintetico,
    emitidoEn: ahora(),
  });
  return encolar(tx, 'VENTAS', sobre, { documentId: revision.documentId });
}
