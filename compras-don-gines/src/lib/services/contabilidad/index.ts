import 'server-only';
import type { Prisma } from '@prisma/client';
import { ahora } from '@/lib/datetime';
import { destinoDeContabilidad } from './configuracion';
import { encolar } from './bandeja';
import { sobreDeFactura, type FacturaParaContabilidad } from './mapeadores';

export { enviarPendientes, reencolar, estadoDeLaBandeja } from './publicador';
export { sePublicaAContabilidad } from './configuracion';

/**
 * Lee el comprobante ya escrito y deja su evento en la bandeja.
 *
 * Se llama con el cliente de la transacción, así que lee lo que esa transacción
 * acaba de escribir: los renglones, las líneas de impuesto y la agenda son los
 * definitivos, no los que había antes de confirmar.
 *
 * El CUIT del comprador va **nulo**, y eso es a propósito. Compras guarda el
 * CUIT del proveedor y ningún dato fiscal propio: `Branch` tiene código,
 * nombre, dirección y teléfono. Falta saber si los tres locales facturan bajo
 * el mismo CUIT o cada uno con el suyo, y de eso depende el crédito fiscal.
 * Mandarlo nulo deja el faltante a la vista; completarlo por parecido lo
 * esconde en un asiento.
 */
export async function encolarFacturaParaContabilidad(
  tx: Prisma.TransactionClient,
  documentId: string,
): Promise<{ encolado: boolean; motivo?: string }> {
  const destino = destinoDeContabilidad('COMPRAS');
  if (!destino) return { encolado: false, motivo: 'la publicación está apagada' };

  const doc = (await tx.document.findUnique({
    where: { id: documentId },
    include: {
      branch: { select: { stockKey: true, code: true } },
      items: { orderBy: { lineNumber: 'asc' } },
      taxLines: true,
      paymentSchedule: { include: { events: true } },
    },
  })) as unknown as FacturaParaContabilidad | null;

  if (!doc) {
    throw new Error(`No se puede encolar el evento de ${documentId}: el comprobante no existe.`);
  }

  const sobre = sobreDeFactura(doc, {
    ambiente: destino.ambiente,
    sintetico: destino.sintetico,
    emitidoEn: ahora(),
    buyerCuit: null,
  });

  return encolar(tx, 'CONTABILIDAD', sobre, { documentId });
}
