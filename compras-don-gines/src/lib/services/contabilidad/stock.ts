import 'server-only';
import type { Prisma } from '@prisma/client';
import { ahora, toISODate } from '@/lib/datetime';
import { destinoDeContabilidad } from './configuracion';
import { encolar } from './bandeja';
import {
  sobreDeDevolucionAProveedor,
  sobreDeRecepcion,
  sobreDeSalidaDeVenta,
} from './mapeadores-stock';

/**
 * El publicador de Stock: deja en la bandeja los movimientos físicos.
 *
 * Misma bandeja que Compras, misma ruta y mismo transporte. Lo que cambia es el
 * contrato (`contabilidad.stock`), el `sistemaOrigen` del sobre y, por lo
 * tanto, **el secreto con que se firma**. El publicador elige el secreto
 * leyendo `sistemaOrigen` del sobre; ver el comentario en `publicador.ts`.
 *
 * Se llama con el cliente de la transacción, igual que el de Compras: lee lo
 * que esa transacción acaba de escribir y el evento queda en la bandeja o no
 * queda nada. Un movimiento de stock aplicado sin su evento es un faltante que
 * nadie ve hasta que la conciliación no cierra.
 */

/** ¿Está encendida la publicación de Stock? */
export function sePublicaStockAContabilidad(): boolean {
  try {
    return destinoDeContabilidad('STOCK') !== null;
  } catch {
    /*
     * `destinoDeContabilidad` lanza si falta el secreto o si el ambiente es
     * producción. Acá eso se traduce a «no está lista», y quien encola decide
     * qué hacer: lo que no puede pasar es que una consulta de estado tire.
     */
    return false;
  }
}

/**
 * La recepción, **desde el libro de existencias de Stock ERP**.
 *
 * Se llama desde `aplicarIngresoDeCompra`, dentro de su transacción: el asiento
 * del libro y su evento son el mismo hecho, y un asiento sin evento es un
 * faltante que no se ve hasta que la conciliación no cierra.
 *
 * POR QUÉ NO LEE `PurchaseMovement`, QUE ES LO QUE HACÍA
 *
 *   Un remito deja movimientos de compra, y la factura que lo cubre deja los
 *   suyos. Leyendo de ahí, la misma mercadería salía informada dos veces: lo
 *   medí y un remito emitía su RECEPCION_APLICADA y después la factura emitía
 *   otra. El libro de existencias asienta la entrada UNA vez, y eso es lo que
 *   evita el duplicado: no un filtro por tipo de comprobante.
 *
 *   El filtro por tipo tampoco servía, y por eso no está: un remito y una
 *   factura pueden ser los dos la entrada física, según cuál llegó primero.
 *   Filtrar por el papel sería acertar en un orden y equivocarse en el otro.
 */
export async function encolarRecepcionDesdeStock(
  tx: Prisma.TransactionClient,
  documentId: string,
): Promise<{ encolado: boolean; motivo?: string }> {
  let destino;
  try {
    destino = destinoDeContabilidad('STOCK');
  } catch (err) {
    return { encolado: false, motivo: err instanceof Error ? err.message : String(err) };
  }
  if (!destino) return { encolado: false, motivo: 'la publicación está apagada' };

  const recibo = await tx.stockReceipt.findUnique({
    where: { documentId },
    select: {
      documentId: true,
      operationId: true,
      resolution: true,
      receivedAt: true,
      document: {
        select: { docType: true, branch: { select: { stockKey: true, code: true } } },
      },
    },
  });
  if (!recibo) {
    return { encolado: false, motivo: 'el comprobante todavía no tiene recepción registrada' };
  }
  if (!recibo.operationId) {
    /*
     * Sin operación no hay hecho operativo que informar, y el contrato exige
     * `operationId`. Pasa con una recepción vieja cuya operación se borró:
     * informarla con un identificador inventado sería peor que no informarla.
     */
    return { encolado: false, motivo: 'la recepción no tiene operación asociada' };
  }

  const asientos = await tx.stockLedger.findMany({
    where: { operationId: recibo.operationId },
    select: {
      id: true,
      productId: true,
      quantity: true,
      unit: true,
      type: true,
      direction: true,
      documentItemId: true,
      /* Para la compra general repartida: cada asiento dice en qué local entró. */
      branch: { select: { stockKey: true, code: true } },
    },
    orderBy: { seq: 'asc' },
  });

  /*
   * Una recepción sin asientos no es un error: es el caso de la mercadería que
   * ya entró por el papel vinculado, o del comprobante que no mueve
   * existencias. Igual se informa, porque la DECISIÓN es el dato: `resolution`
   * dice `INCLUIDA_EN_APERTURA` o `EXCLUIDA` y Contabilidad necesita saber que
   * la recepción se resolvió y no que se perdió.
   */

  /*
   * Los vínculos remito-factura de este comprobante, en los dos sentidos.
   *
   * Es lo que le permite a Contabilidad ver que los renglones de una factura
   * corresponden a mercadería que ya entró con un remito, y con qué cantidad
   * cubierta: las entregas parciales.
   */
  const vinculos = await tx.stockDeliveryLink.findMany({
    where: {
      OR: [
        { invoiceItem: { documentId } },
        { deliveryItem: { documentId } },
      ],
    },
    select: { invoiceItemId: true, deliveryItemId: true, quantity: true },
    orderBy: { createdAt: 'asc' },
  });

  const sobre = sobreDeRecepcion(
    {
      documentId: recibo.documentId,
      docType: recibo.document.docType,
      operationId: recibo.operationId,
      branch: recibo.document.branch,
      receivedAt: recibo.receivedAt,
      resolution: recibo.resolution,
      asientos: asientos.map((a) => {
        /*
         * La sucursal del asiento viaja SÓLO si no es la del comprobante.
         *
         * Pasa en una compra general repartida, donde una misma factura deja
         * entradas en varios locales. En todo lo demás el sobre sale idéntico
         * al de siempre, que es lo que mantiene válidos los vectores firmados
         * del contrato.
         */
        const propia = a.branch.stockKey ?? a.branch.code;
        const delComprobante = recibo.document.branch.stockKey ?? recibo.document.branch.code;
        return {
          id: a.id,
          productId: a.productId,
          quantity: a.quantity,
          unit: String(a.unit),
          type: String(a.type),
          direction: a.direction === 'OUT' ? ('OUT' as const) : ('IN' as const),
          documentItemId: a.documentItemId,
          ...(propia !== delComprobante ? { branchStockKey: propia } : {}),
        };
      }),
      vinculos: vinculos.map((v) => ({
        remitoItemId: v.deliveryItemId,
        facturaItemId: v.invoiceItemId,
        cantidad: v.quantity,
      })),
    },
    {
      ambiente: destino.ambiente,
      sintetico: destino.sintetico,
      emitidoEn: ahora(),
      fechaEconomica: toISODate(recibo.receivedAt),
    },
  );

  return encolar(tx, 'CONTABILIDAD', sobre, { documentId });
}

/**
 * La devolución de una nota de crédito: la mercadería que salió del negocio.
 *
 * Se arma **sólo con los renglones marcados `stockReturn`** y no se encola si
 * no hay ninguno. Una nota de crédito que corrige un precio no mueve
 * mercadería: publicarla como devolución sacaría del stock de Contabilidad algo
 * que nunca salió del negocio.
 */
export async function encolarDevolucionParaStock(
  tx: Prisma.TransactionClient,
  creditNoteId: string,
): Promise<{ encolado: boolean; motivo?: string }> {
  let destino;
  try {
    destino = destinoDeContabilidad('STOCK');
  } catch (err) {
    return { encolado: false, motivo: err instanceof Error ? err.message : String(err) };
  }
  if (!destino) return { encolado: false, motivo: 'la publicación está apagada' };

  const nota = await tx.document.findUnique({
    where: { id: creditNoteId },
    select: {
      id: true,
      docType: true,
      issueDate: true,
      relatedDocumentId: true,
      branch: { select: { stockKey: true, code: true } },
      items: {
        where: { stockReturn: true },
        orderBy: { lineNumber: 'asc' },
        select: { id: true, productId: true, quantity: true, description: true },
      },
    },
  });
  if (!nota) {
    throw new Error(
      `No se puede encolar la devolución de ${creditNoteId}: el comprobante no existe.`,
    );
  }
  if (nota.docType !== 'NOTA_CREDITO') {
    throw new Error(
      `El comprobante ${creditNoteId} es ${nota.docType} y no una nota de crédito: una ` +
        'devolución al proveedor sale de una nota de crédito.',
    );
  }
  if (!nota.issueDate) {
    throw new Error(
      `La nota de crédito ${creditNoteId} no tiene fecha de emisión, así que su devolución no ` +
        'tiene fecha económica: no se puede armar su evento de stock.',
    );
  }

  /*
   * Ninguna devolución, y no es un error: es el caso más común.
   *
   * La mayoría de las notas de crédito corrigen plata y no mercadería. Que no
   * haya evento es el resultado correcto, no una falla que haya que informar.
   */
  if (nota.items.length === 0) {
    return { encolado: false, motivo: 'la nota de crédito no movió mercadería' };
  }

  const sobre = sobreDeDevolucionAProveedor(
    {
      creditNoteId: nota.id,
      relatedDocumentId: nota.relatedDocumentId,
      branch: nota.branch,
      returnedAt: nota.issueDate,
      renglonesDevueltos: nota.items,
    },
    {
      ambiente: destino.ambiente,
      sintetico: destino.sintetico,
      emitidoEn: ahora(),
      fechaEconomica: toISODate(nota.issueDate),
    },
  );

  return encolar(tx, 'CONTABILIDAD', sobre, { documentId: creditNoteId });
}

/**
 * Una salida por venta: la mercadería que salió.
 *
 * Un evento por movimiento, porque cada renglón de venta es una salida propia
 * con su producto y su cantidad.
 */
export async function encolarSalidaDeVentaParaStock(
  tx: Prisma.TransactionClient,
  salesMovementId: string,
): Promise<{ encolado: boolean; motivo?: string }> {
  let destino;
  try {
    destino = destinoDeContabilidad('STOCK');
  } catch (err) {
    return { encolado: false, motivo: err instanceof Error ? err.message : String(err) };
  }
  if (!destino) return { encolado: false, motivo: 'la publicación está apagada' };

  const mov = await tx.salesMovement.findUnique({
    where: { id: salesMovementId },
    select: {
      id: true,
      productId: true,
      quantity: true,
      date: true,
      source: true,
      externalId: true,
      branch: { select: { stockKey: true, code: true } },
    },
  });
  if (!mov) {
    throw new Error(
      `No se puede encolar la salida ${salesMovementId}: el movimiento de venta no existe.`,
    );
  }

  const sobre = sobreDeSalidaDeVenta(mov, {
    ambiente: destino.ambiente,
    sintetico: destino.sintetico,
    emitidoEn: ahora(),
    fechaEconomica: toISODate(mov.date),
  });

  return encolar(tx, 'CONTABILIDAD', sobre);
}
