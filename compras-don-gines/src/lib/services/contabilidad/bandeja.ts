import 'server-only';
import { createHash } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import { canonico, type Sobre } from './sobre';

/**
 * Encolar un evento. Se llama DENTRO de la transacción del hecho.
 *
 * Es la mitad que hace que Contabilidad no pueda frenar a Compras: la fila
 * entra con el comprobante, en el mismo `BEGIN`, y el envío ocurre después por
 * su cuenta. Si el proceso se cae entre guardar y enviar, el evento queda
 * pendiente y sale solo en la próxima pasada; si Contabilidad está caída, la
 * factura ya está guardada.
 *
 * Por eso esta función **no habla con la red**. Ni siquiera indirectamente: un
 * `fetch` adentro de la transacción la mantendría abierta mientras un servicio
 * ajeno piensa, y una transacción abierta en espera de una red es cómo se
 * bloquea una base.
 */

export function hashDelSobre(sobre: Sobre): string {
  return createHash('sha256').update(canonico(sobre)).digest('hex');
}

/**
 * Deja el sobre en la bandeja, o no hace nada si ya estaba.
 *
 * «Ya estaba» se decide por `(destino, eventKey)`, que es único en la base. Dos
 * pedidos concurrentes que intenten encolar el mismo hecho no escriben dos
 * filas: el segundo choca con la restricción y no pasa nada, que es exactamente
 * lo que se quiere.
 *
 * Si el mismo hecho se intenta encolar con un contenido **distinto**, eso no es
 * un reintento sino un error de nuestro lado, y se avisa acá. El contrato
 * contestaría 422 —definitivo, a revisión— y descubrirlo por un rechazo del
 * receptor es tarde: la transacción ya estaría cerrada y el comprobante
 * guardado con un evento que nunca va a salir.
 */
export async function encolar(
  tx: Prisma.TransactionClient,
  destino: 'CONTABILIDAD' | 'VENTAS',
  sobre: Sobre,
  referencias: { documentId?: string | null; paymentEventId?: string | null } = {},
): Promise<{ encolado: boolean; motivo?: string }> {
  const sobreHash = hashDelSobre(sobre);

  const previo = await tx.integrationOutbox.findUnique({
    where: { destino_eventKey: { destino, eventKey: sobre.clave } },
    select: { id: true, sobreHash: true, estado: true },
  });

  if (previo) {
    if (previo.sobreHash !== sobreHash) {
      throw new Error(
        `El evento ${sobre.clave} ya está en la bandeja con otro contenido. Una corrección es ` +
          'un hecho nuevo y lleva una clave nueva: el contrato rechaza la misma clave con ' +
          'contenido distinto, así que esto se frena acá y no al enviarlo.',
      );
    }
    return { encolado: false, motivo: `ya estaba en la bandeja (${previo.estado})` };
  }

  await tx.integrationOutbox.create({
    data: {
      destino,
      eventKey: sobre.clave,
      contrato: sobre.contrato,
      contratoVersion: sobre.version,
      tipo: sobre.tipo,
      ambiente: sobre.ambiente,
      sintetico: sobre.sintetico,
      sobre: sobre as unknown as Prisma.InputJsonValue,
      sobreHash,
      documentId: referencias.documentId ?? null,
      paymentEventId: referencias.paymentEventId ?? null,
      estado: 'PENDIENTE',
      intentos: 0,
    },
  });

  return { encolado: true };
}
