import 'server-only';
import type { Prisma } from '@prisma/client';
import { toISODate } from '@/lib/datetime';
import { CONTRATO_COMPRAS } from './configuracion';
import { clave, type Sobre } from './sobre';

/**
 * El pago y la anulación, de nuestras filas al sobre del contrato.
 *
 * Mismo criterio que el resto de los mapeadores: funciones puras, sin base y
 * sin red, y todo importe como cadena.
 */

const texto = (d: Prisma.Decimal): string => d.toString();

function sucursalDe(branch: { stockKey: string | null; code: string } | null): string {
  if (!branch) return 'sin-sucursal';
  return branch.stockKey ?? branch.code;
}

/**
 * LAS FORMAS DE PAGO QUE EL CONTRATO ADMITE, Y LAS TRES QUE NO.
 *
 * El contrato cierra `medios[].forma` en cuatro valores: EFECTIVO,
 * EFECTIVO_CAJA_SUCURSAL, TRANSFERENCIA y CHEQUE. Nosotros tenemos seis:
 * TRANSFERENCIA, EFECTIVO, CHEQUE, ECHEQ, DEBITO_AUTOMATICO y OTRO.
 *
 * Tres no tienen equivalente, y cada una se resuelve distinto a propósito:
 *
 *  - `ECHEQ` -> `CHEQUE`. Un echeq **es** un cheque, electrónico. La
 *    traducción no afirma nada falso y el valor exacto viaja en `medio`, que es
 *    texto libre, así que no se pierde el dato.
 *  - `DEBITO_AUTOMATICO` y `OTRO` -> **no hay mapeo honesto.** Un débito
 *    automático no es una transferencia y «otro» no es nada en particular.
 *    Mandar cualquiera de los cuatro valores sería decirle a Contabilidad que
 *    el pago se hizo de una forma en que no se hizo, y eso en un pago termina
 *    en una cuenta equivocada.
 *
 * Para esas dos, `formaDelContrato` devuelve null y quien encola NO encola:
 * devuelve el motivo. Es un hueco, y lo digo como hueco en vez de taparlo con
 * un valor inventado. La salida de fondo es que Contabilidad agregue los dos
 * valores al enum; está pedido.
 */
const FORMA_PARA_EL_CONTRATO: Record<string, string | null> = {
  EFECTIVO: 'EFECTIVO',
  TRANSFERENCIA: 'TRANSFERENCIA',
  CHEQUE: 'CHEQUE',
  ECHEQ: 'CHEQUE',
  DEBITO_AUTOMATICO: null,
  OTRO: null,
};

export function formaDelContrato(nuestra: string | null): string | null {
  if (!nuestra) return null;
  return FORMA_PARA_EL_CONTRATO[nuestra] ?? null;
}

/** Lo que el mapeador de pago necesita tener ya consultado. */
export interface PagoParaContabilidad {
  /** El evento de pago. Es el hecho: una confirmación, que puede ser parcial. */
  id: string;
  amount: Prisma.Decimal;
  effectiveDate: Date;
  paymentMethod: string;
  reference: string | null;
  /** El comprobante que se está pagando, y su proveedor y sucursal. */
  documentId: string;
  supplierId: string | null;
  branch: { stockKey: string | null; code: string } | null;
}

/**
 * El sobre de un pago a proveedor.
 *
 * La clave es por **evento de pago**, no por agenda:
 * `compras:pago:<paymentEventId>:0`. Un comprobante puede pagarse en varias
 * veces y cada confirmación es un hecho económico propio, con su fecha y su
 * importe. Si la clave fuera por agenda, el segundo pago parcial chocaría con
 * el primero y Contabilidad lo rechazaría por ser la misma clave con otro
 * contenido —o peor, lo tomaría como un duplicado y perdería el pago—.
 *
 * `numero` va la referencia cuando la hay, y el id del evento cuando no.
 * No inventamos una numeración de pagos: no existe en el sistema, y un número
 * de secuencia inventado acá sería un número que no coincide con ningún recibo
 * y contra el que nadie puede conciliar.
 */
export function sobreDePago(
  p: PagoParaContabilidad,
  opciones: { ambiente: string; sintetico: boolean; emitidoEn: Date; buyerCuit: string | null },
): Sobre {
  const forma = formaDelContrato(p.paymentMethod);
  if (!forma) {
    throw new Error(
      `La forma de pago «${p.paymentMethod}» no tiene equivalente en el contrato, que admite ` +
        'EFECTIVO, EFECTIVO_CAJA_SUCURSAL, TRANSFERENCIA y CHEQUE. Mandar cualquiera de esos ' +
        'sería afirmar que el pago se hizo de una forma en que no se hizo.',
    );
  }

  return {
    contrato: CONTRATO_COMPRAS.nombre,
    version: CONTRATO_COMPRAS.version,
    ambiente: opciones.ambiente,
    sintetico: opciones.sintetico,
    clave: clave('compras', 'pago', p.id, 0),
    tipo: 'PAGO_PROVEEDOR',
    emitidoEn: opciones.emitidoEn.toISOString(),
    metadatos: {
      sistemaOrigen: 'COMPRAS',
      operacion: { tipo: 'CONFIRMAR_PAGO', id: p.id },
      comprobante: { tipo: 'PAGO', numero: p.reference ?? null, id: p.documentId },
      sucursal: p.branch ? sucursalDe(p.branch) : null,
      entidadCuit: opciones.buyerCuit,
      /* La fecha EFECTIVA del pago, no la prevista: el hecho es cuándo se pagó. */
      fechaEconomica: toISODate(p.effectiveDate),
      fechaRegistro: opciones.emitidoEn.toISOString(),
      /*
       * El pago depende de su comprobante.
       *
       * Un pago que baja el pasivo de una factura que el receptor todavía no
       * conoce no se puede aplicar contra nada.
       */
      dependeDe: [clave('compras', 'doc', p.documentId, 0)],
    },
    contenido: {
      id: p.id,
      numero: p.reference?.trim() || p.id,
      proveedorId: p.supplierId ?? '',
      fecha: toISODate(p.effectiveDate),
      sucursal: sucursalDe(p.branch),
      medios: [
        {
          forma,
          /*
           * El detalle, en texto libre: la forma nuestra tal cual y la
           * referencia. Es lo que hace que traducir ECHEQ a CHEQUE no pierda
           * información: del otro lado se ve que fue un echeq.
           */
          medio: [p.paymentMethod, p.reference?.trim()].filter(Boolean).join(' '),
          importe: texto(p.amount),
        },
      ],
      /* No retenemos impuestos en los pagos a proveedor. Vacío, no ausente. */
      retenciones: [],
      /*
       * Contra qué comprobante se aplica, con el importe.
       *
       * Uno solo: nuestra agenda es por comprobante, así que un pago aplica a
       * una factura. Cuando haya pagos que cubran varias, acá van varias.
       */
      aplicaciones: [{ comprobanteId: p.documentId, importe: texto(p.amount) }],
    },
  };
}

/** Lo que el mapeador de anulación necesita tener ya consultado. */
export interface AnulacionParaContabilidad {
  documentId: string;
  docType: string;
  fullNumber: string;
  voidReason: string;
  voidedAt: Date;
  issueDate: Date | null;
  branch: { stockKey: string | null; code: string } | null;
}

/**
 * El sobre de un comprobante anulado.
 *
 * El contenido que pide el contrato es mínimo —`documentoId` y `motivo`, con al
 * menos 3 caracteres— y nosotros exigimos 10 al anular, así que el motivo
 * siempre alcanza.
 *
 * La fecha económica es la de la ANULACIÓN y no la de emisión del comprobante:
 * anular es un hecho de hoy. Si usáramos la emisión, la anulación de una
 * factura de agosto caería en el control diario de agosto, que ya se cerró y ya
 * se informó.
 */
export function sobreDeAnulacion(
  a: AnulacionParaContabilidad,
  opciones: { ambiente: string; sintetico: boolean; emitidoEn: Date; buyerCuit: string | null },
): Sobre {
  return {
    contrato: CONTRATO_COMPRAS.nombre,
    version: CONTRATO_COMPRAS.version,
    ambiente: opciones.ambiente,
    sintetico: opciones.sintetico,
    clave: clave('compras', 'anulacion', a.documentId, 0),
    tipo: 'COMPROBANTE_ANULADO',
    emitidoEn: opciones.emitidoEn.toISOString(),
    metadatos: {
      sistemaOrigen: 'COMPRAS',
      operacion: { tipo: 'ANULAR_COMPROBANTE', id: a.documentId },
      comprobante: { tipo: a.docType, numero: a.fullNumber || null, id: a.documentId },
      sucursal: a.branch ? sucursalDe(a.branch) : null,
      entidadCuit: opciones.buyerCuit,
      fechaEconomica: toISODate(a.voidedAt),
      fechaRegistro: opciones.emitidoEn.toISOString(),
      /* La anulación depende del comprobante que anula. */
      dependeDe: [clave('compras', 'doc', a.documentId, 0)],
    },
    contenido: {
      documentoId: a.documentId,
      motivo: a.voidReason,
      /*
       * Campos extra, que el contrato abierto admite, y que evitan una consulta
       * del otro lado: qué comprobante era y cuándo se emitió. Sin esto, una
       * anulación llega con un identificador y nada más.
       */
      comprobanteTipo: a.docType,
      comprobanteNumero: a.fullNumber || null,
      emitidoOriginalmente: a.issueDate ? toISODate(a.issueDate) : null,
      anuladoEn: a.voidedAt.toISOString(),
    },
  };
}
