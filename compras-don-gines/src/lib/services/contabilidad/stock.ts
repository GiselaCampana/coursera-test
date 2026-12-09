import 'server-only';
import type { Prisma } from '@prisma/client';
import { ahora, toISODate } from '@/lib/datetime';
import { destinoDeContabilidad } from './configuracion';
import { encolar } from './bandeja';
import {
  sobreDeDevolucionAProveedor,
  sobreDeRecepcion,
  sobreDeSalidaDeVenta,
  type MovimientoDeCompraParaStock,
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
 * La recepción de una compra: la mercadería que entró.
 *
 * Un evento por comprobante, no uno por renglón. La recepción de un
 * comprobante es un solo hecho aunque mueva veinte renglones, y así la clave es
 * estable: `stock:recepcion:<documentId>:0`.
 *
 * Devuelve el motivo en vez de lanzar cuando la publicación está apagada o
 * cuando no hay movimientos: ninguna de las dos cosas es un error de la compra,
 * y hacer fallar la confirmación de una factura por un problema de integración
 * sería dejar a una sucursal sin poder cargar una compra.
 */
export async function encolarRecepcionParaStock(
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

  const doc = await tx.document.findUnique({
    where: { id: documentId },
    select: {
      id: true,
      docType: true,
      issueDate: true,
      branch: { select: { stockKey: true, code: true } },
    },
  });
  if (!doc) {
    throw new Error(`No se puede encolar la recepción de ${documentId}: el comprobante no existe.`);
  }
  if (!doc.issueDate) {
    throw new Error(
      `El comprobante ${documentId} no tiene fecha de emisión, así que su recepción no tiene ` +
        'fecha económica: no se puede armar su evento de stock.',
    );
  }

  const movimientos = (await tx.purchaseMovement.findMany({
    where: { documentId },
    select: { id: true, documentId: true, documentItemId: true, productId: true, quantity: true, date: true },
    orderBy: { documentItemId: 'asc' },
  })) as MovimientoDeCompraParaStock[];

  /*
   * Sin movimientos no hay recepción, y no es un error.
   *
   * Pasa de verdad y es legítimo: una factura de puro gasto —flete, acarreo— no
   * mueve mercadería, así que no deja movimientos de compra. Informar una
   * recepción vacía sería informar una entrada que no ocurrió.
   */
  if (movimientos.length === 0) {
    return { encolado: false, motivo: 'el comprobante no movió mercadería' };
  }

  const sobre = sobreDeRecepcion(
    {
      documentId: doc.id,
      docType: doc.docType,
      branch: doc.branch,
      receivedAt: doc.issueDate,
      movimientos,
    },
    {
      ambiente: destino.ambiente,
      sintetico: destino.sintetico,
      emitidoEn: ahora(),
      fechaEconomica: toISODate(doc.issueDate),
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
