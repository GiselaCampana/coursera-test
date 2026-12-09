import 'server-only';
import type { Prisma } from '@prisma/client';
import { ahora } from '@/lib/datetime';
import { cuitDelComprador, destinoDeContabilidad } from './configuracion';
import { encolar } from './bandeja';
import { clave } from './sobre';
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
 * El CUIT del comprador sale de la configuración, y va **nulo** mientras no
 * esté resuelto. Probado contra Contabilidad: el nulo NO frena nada —esa
 * aplicación resuelve la entidad por sucursal y fecha con sus propias reglas, y
 * el CUIT del origen le sirve de contraste—. Informarlo cuando se sepa es lo
 * que hace que una sucursal mal asignada del otro lado se note.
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
    buyerCuit: cuitDelComprador(),
  });

  return encolar(tx, 'CONTABILIDAD', sobre, { documentId });
}

/**
 * La nota de crédito, del lado de Compras: el efecto financiero.
 *
 * Reusa el mapeador de factura a propósito. El contrato le da a
 * `NOTA_CREDITO_PROVEEDOR` el mismo esquema de contenido que a
 * `FACTURA_PROVEEDOR` —mismos campos obligatorios, más `creditReason` y
 * `relatedDocumentId`, que ya viajaban— así que lo único que cambia es el
 * rótulo, y ése sale del `docType` del comprobante.
 *
 * Va junto con la devolución de Stock, cuando hubo devolución, y sola cuando la
 * nota sólo corrige plata. Son dos hechos separados: la nota resta plata
 * siempre, la mercadería vuelve sólo si volvió.
 */
export async function encolarNotaDeCreditoParaContabilidad(
  tx: Prisma.TransactionClient,
  creditNoteId: string,
): Promise<{ encolado: boolean; motivo?: string }> {
  const destino = destinoDeContabilidad('COMPRAS');
  if (!destino) return { encolado: false, motivo: 'la publicación está apagada' };

  const doc = (await tx.document.findUnique({
    where: { id: creditNoteId },
    include: {
      branch: { select: { stockKey: true, code: true } },
      items: { orderBy: { lineNumber: 'asc' } },
      taxLines: true,
      paymentSchedule: { include: { events: true } },
    },
  })) as unknown as FacturaParaContabilidad | null;

  if (!doc) {
    throw new Error(
      `No se puede encolar la nota de crédito ${creditNoteId}: el comprobante no existe.`,
    );
  }

  /*
   * La clave de la devolución, cuando esta nota mueve mercadería.
   *
   * Se decide por los RENGLONES y no por el motivo. El motivo no alcanza:
   * `admiteDevolucion` permite marcar renglones devueltos con motivo
   * DEVOLUCION_MERCADERIA y también con OTRO, así que mirar el motivo dejaría
   * afuera las devoluciones cargadas como OTRO. Los renglones son el dato
   * autoritativo, acá y del otro lado.
   */
  const vuelveMercaderia = doc.items.some((i) => i.stockReturn);
  const devolucionClave = vuelveMercaderia
    ? clave('stock', 'devolucion', creditNoteId, 0)
    : null;

  const sobre = sobreDeFactura(doc, {
    ambiente: destino.ambiente,
    sintetico: destino.sintetico,
    emitidoEn: ahora(),
    buyerCuit: cuitDelComprador(),
    devolucionClave,
  });

  /*
   * La nota depende de la factura que corrige, cuando apunta a una.
   *
   * Lo pidió Contabilidad después de la prueba conjunta, y tienen razón: una
   * nota de crédito que baja el pasivo de una factura que el receptor todavía
   * no conoce no se puede aplicar contra nada. El `relatedDocumentId` ya viajaba
   * en el contenido, pero eso es un dato para mirar, no una dependencia de
   * orden: `dependeDe` es lo que el receptor usa para esperar.
   *
   * Nada cuando la nota es general —una bonificación trimestral, una corrección
   * de cuenta—: no apunta a ninguna factura y una dependencia inventada haría
   * que el receptor esperara para siempre.
   */
  if (doc.relatedDocumentId) {
    sobre.metadatos.dependeDe = [clave('compras', 'doc', doc.relatedDocumentId, 0)];
  }

  /*
   * Que el rótulo sea el correcto se comprueba acá, no se confía.
   *
   * El mapeador lo deduce del `docType`. Si alguien pasara por acá un
   * comprobante que no es nota de crédito, saldría rotulado como factura y
   * sumaría donde tiene que restar: un error de signo en Contabilidad, que es
   * de los que se encuentran meses después.
   */
  if (sobre.tipo !== 'NOTA_CREDITO_PROVEEDOR') {
    throw new Error(
      `El comprobante ${creditNoteId} se mapeó como ${sobre.tipo} y no como ` +
        'NOTA_CREDITO_PROVEEDOR. Publicarlo así le haría sumar a Contabilidad lo que tiene ' +
        'que restar.',
    );
  }

  return encolar(tx, 'CONTABILIDAD', sobre, { documentId: creditNoteId });
}
