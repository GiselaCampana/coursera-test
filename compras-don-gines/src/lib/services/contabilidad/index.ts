import 'server-only';
import type { Prisma } from '@prisma/client';
import { ahora } from '@/lib/datetime';
import { cuitDelComprador, destinoDeContabilidad } from './configuracion';
import { encolar } from './bandeja';
import { clave } from './sobre';
import {
  formaDelContrato,
  sobreDeAnulacion,
  sobreDePago,
} from './mapeadores-pagos';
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

/**
 * Un pago confirmado. Se llama desde `confirmPayment`, en su transacción.
 *
 * Devuelve el motivo en vez de lanzar cuando no se puede encolar, y eso es
 * deliberado: **un problema de integración no puede impedir registrar un
 * pago.** Si esto lanzara, la forma de pago `DEBITO_AUTOMATICO` —que el
 * contrato no admite— dejaría a Administración sin poder confirmar un pago que
 * ya se hizo.
 */
export async function encolarPagoParaContabilidad(
  tx: Prisma.TransactionClient,
  paymentEventId: string,
): Promise<{ encolado: boolean; motivo?: string }> {
  const destino = destinoDeContabilidad('COMPRAS');
  if (!destino) return { encolado: false, motivo: 'la publicación está apagada' };

  const evento = await tx.paymentEvent.findUnique({
    where: { id: paymentEventId },
    select: {
      id: true,
      kind: true,
      amount: true,
      effectiveDate: true,
      paymentMethod: true,
      reference: true,
      schedule: {
        select: {
          documentId: true,
          document: {
            select: {
              supplierId: true,
              branch: { select: { stockKey: true, code: true } },
            },
          },
        },
      },
    },
  });
  if (!evento) {
    throw new Error(`No se puede encolar el pago ${paymentEventId}: el evento no existe.`);
  }

  /*
   * Sólo las confirmaciones son un pago.
   *
   * `PaymentEvent` guarda también CANCELACION y REPROGRAMACION, que son
   * decisiones sobre la agenda y no plata que se movió. Publicarlas como
   * `PAGO_PROVEEDOR` le haría registrar a Contabilidad un pago que no ocurrió.
   */
  if (evento.kind !== 'CONFIRMACION') {
    return { encolado: false, motivo: `el evento es ${evento.kind} y no una confirmación de pago` };
  }
  if (!evento.amount || !evento.effectiveDate || !evento.paymentMethod) {
    return { encolado: false, motivo: 'la confirmación no tiene importe, fecha efectiva o forma' };
  }

  /*
   * La forma de pago que el contrato no admite: se informa el motivo y no se
   * encola. Ver el comentario de `FORMA_PARA_EL_CONTRATO`: inventar un valor
   * sería decirle a Contabilidad que el pago se hizo de una forma en que no se
   * hizo, y en un pago eso termina en una cuenta equivocada.
   */
  if (!formaDelContrato(evento.paymentMethod)) {
    return {
      encolado: false,
      motivo:
        `la forma de pago «${evento.paymentMethod}» no tiene equivalente en el contrato ` +
        '(admite EFECTIVO, EFECTIVO_CAJA_SUCURSAL, TRANSFERENCIA y CHEQUE)',
    };
  }

  const sobre = sobreDePago(
    {
      id: evento.id,
      amount: evento.amount,
      effectiveDate: evento.effectiveDate,
      paymentMethod: evento.paymentMethod,
      reference: evento.reference,
      documentId: evento.schedule.documentId,
      supplierId: evento.schedule.document?.supplierId ?? null,
      branch: evento.schedule.document?.branch ?? null,
    },
    {
      ambiente: destino.ambiente,
      sintetico: destino.sintetico,
      emitidoEn: ahora(),
      buyerCuit: cuitDelComprador(),
    },
  );

  return encolar(tx, 'CONTABILIDAD', sobre, {
    documentId: evento.schedule.documentId,
    paymentEventId: evento.id,
  });
}

/**
 * Un comprobante anulado. Se llama desde la anulación, en su transacción.
 *
 * **Lo que este evento NO dice, y conviene tenerlo presente:** anular un
 * comprobante en Compras borra sus movimientos de compra y cancela su agenda,
 * pero **no revierte el libro de existencias**. Si ese comprobante ya tenía una
 * recepción aplicada, la mercadería sigue en el saldo de stock.
 *
 * No es un olvido: revertir el libro es una corrección de stock, con sus
 * propias reglas y permisos, y vive en Stock ERP. Pero significa que
 * Contabilidad va a recibir la anulación del comprobante **sin** una reversión
 * de unidades, y eso hay que resolverlo como etapa aparte.
 */
export async function encolarAnulacionParaContabilidad(
  tx: Prisma.TransactionClient,
  documentId: string,
): Promise<{ encolado: boolean; motivo?: string }> {
  const destino = destinoDeContabilidad('COMPRAS');
  if (!destino) return { encolado: false, motivo: 'la publicación está apagada' };

  const doc = await tx.document.findUnique({
    where: { id: documentId },
    select: {
      id: true,
      docType: true,
      fullNumber: true,
      status: true,
      voidReason: true,
      voidedAt: true,
      issueDate: true,
      branch: { select: { stockKey: true, code: true } },
    },
  });
  if (!doc) {
    throw new Error(`No se puede encolar la anulación de ${documentId}: el comprobante no existe.`);
  }
  if (doc.status !== 'ANULADO' || !doc.voidedAt) {
    return { encolado: false, motivo: `el comprobante está ${doc.status} y no anulado` };
  }
  if (!doc.voidReason || doc.voidReason.trim().length < 3) {
    /*
     * El contrato exige al menos 3 caracteres y nosotros exigimos 10 al anular,
     * así que esto no debería pasar. Se verifica igual: un motivo vacío haría
     * que el receptor rechace el sobre con 400, y el síntoma sería «la
     * anulación no llega» en vez de «falta el motivo».
     */
    return { encolado: false, motivo: 'la anulación no tiene motivo escrito' };
  }

  const sobre = sobreDeAnulacion(
    {
      documentId: doc.id,
      docType: doc.docType,
      fullNumber: doc.fullNumber,
      voidReason: doc.voidReason,
      voidedAt: doc.voidedAt,
      issueDate: doc.issueDate,
      branch: doc.branch,
    },
    {
      ambiente: destino.ambiente,
      sintetico: destino.sintetico,
      emitidoEn: ahora(),
      buyerCuit: cuitDelComprador(),
    },
  );

  return encolar(tx, 'CONTABILIDAD', sobre, { documentId });
}
