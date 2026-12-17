import 'server-only';
import type { Prisma } from '@prisma/client';
import { CONTRATO_STOCK } from './configuracion';
import { clave, type Sobre } from './sobre';

/**
 * De nuestras filas a los sobres de `contabilidad.stock`. Funciones puras.
 *
 * Mismo criterio que `mapeadores.ts`: no leen la base, no escriben, no tocan la
 * red, y todo importe y toda cantidad viajan como **cadena**, que es la única
 * forma de conservar los decimales tal como se guardaron.
 *
 * QUÉ PUBLICA STOCK Y QUÉ NO, Y POR QUÉ IMPORTA
 *
 *   La división es de Gisela: Ventas y Caja pide la salida, **Stock registra el
 *   movimiento físico** y Compras informa las facturas, obligaciones, notas de
 *   crédito y pagos. Así una misma operación no le llega a Contabilidad desde
 *   dos módulos.
 *
 *   Por eso la recepción de una compra la publica Stock y no Compras, aunque el
 *   hecho nazca al confirmar una factura en Compras: lo que viaja no es la
 *   factura —esa va en `FACTURA_PROVEEDOR`, por su lado— sino la mercadería que
 *   entró.
 *
 * EL COSTO VA NULO, Y ES UNA DECISIÓN, NO UN HUECO
 *
 *   `SALIDA_VENTA.costo` admite nulo en el contrato y acá va nulo siempre.
 *   Gisela lo pidió con todas las letras: si falta costo unitario, valor, origen
 *   de valuación o CUIT, esos campos van vacíos y la valuación queda Pendiente;
 *   y **el último precio de compra no se usa como costo definitivo**.
 *
 *   Tenemos el precio de la última compra y sería fácil ponerlo ahí. Sería
 *   también la peor clase de error: un número plausible, que nadie revisa
 *   porque parece bien, decidiendo el resultado del período. Un nulo se ve;
 *   un costo inventado no.
 *
 *   Por la misma razón no se publica `VALUACION_PERIODO`: el contrato exige
 *   `valor` en cada existencia y no lo admite nulo, así que publicarlo
 *   obligaría a inventar la valuación de todo el inventario. Queda afuera hasta
 *   que el promedio ponderado móvil se valide en homologación.
 */

const texto = (d: Prisma.Decimal): string => d.toString();

/** La sucursal como la identifican los otros sistemas, con nuestro código como respaldo. */
function sucursalDe(branch: { stockKey: string | null; code: string }): string {
  return branch.stockKey ?? branch.code;
}

/**
 * Un asiento del libro de existencias, ya consultado.
 *
 * Viene de `StockLedger`, que es donde la recepción quedó registrada de verdad.
 * Antes esto venía de `PurchaseMovement` y ésa era la causa del doble conteo:
 * un remito deja movimientos de compra y la factura que lo cubre deja los
 * suyos, así que la misma mercadería salía informada dos veces. El libro, en
 * cambio, asienta la entrada UNA vez, y el vínculo remito-factura es lo que
 * permite saber que lo de la factura ya entró.
 */
export interface AsientoDelLibro {
  id: string;
  productId: string;
  quantity: Prisma.Decimal;
  unit: string;
  /** El tipo del libro: `PURCHASE_IN` en una recepción de compra. */
  type: string;
  direction: 'IN' | 'OUT';
  documentItemId: string | null;
  /**
   * La sucursal de ESTE asiento, cuando no es la del comprobante.
   *
   * Aparece sólo en una compra general repartida: una misma factura deja
   * entradas en varios locales, y el sobre llevaba una sola sucursal —la del
   * comprobante— para todos. Decirlo así haría que Contabilidad sumara en
   * Devoto los kilos que entraron en Pueyrredón.
   *
   * Es opcional a propósito. Una recepción sin reparto arma exactamente el
   * mismo sobre que antes, byte por byte, así que los vectores firmados del
   * contrato siguen valiendo y no hizo falta cambiar su versión.
   */
  branchStockKey?: string | null;
}

/** Un vínculo remito-factura, ya consultado. */
export interface VinculoDeEntrega {
  remitoItemId: string;
  facturaItemId: string;
  cantidad: Prisma.Decimal;
}

/** Lo que el mapeador de recepción necesita tener ya consultado. */
export interface RecepcionParaStock {
  documentId: string;
  docType: string;
  /** La operación de stock que la aplicó. Es el hecho operativo. */
  operationId: string;
  branch: { stockKey: string | null; code: string };
  receivedAt: Date;
  /** `APLICADA`, `INCLUIDA_EN_APERTURA` o `EXCLUIDA`, como la decidió Stock. */
  resolution: string;
  asientos: AsientoDelLibro[];
  vinculos: VinculoDeEntrega[];
}

/**
 * El sobre de una recepción, armado desde el libro de existencias.
 *
 * `operationId` es la operación de stock y no el documento: es el hecho
 * operativo que Contabilidad necesita para rastrear la entrada, y es lo que
 * pidió el contrato. La clave del evento sigue siendo por documento
 * —`stock:recepcion:<documentId>:0`— porque un documento tiene una sola
 * recepción (`StockReceipt.documentId` es único), así que la clave es estable y
 * reenviarla no genera otro asiento.
 *
 * `resolution` sale de la decisión de Stock y no se fuerza a `APLICADA`. Las
 * otras dos existen y significan cosas distintas: `INCLUIDA_EN_APERTURA` es
 * mercadería que ya estaba contada en el conteo inicial, y `EXCLUIDA` es un
 * comprobante que no movió existencias. Informarlas como aplicadas sumaría dos
 * veces lo que la apertura ya contó.
 *
 * `vinculos` lleva los vínculos remito-factura de `StockDeliveryLink`: es lo que
 * le permite a Contabilidad ver que los renglones de una factura corresponden a
 * mercadería que entró con un remito, con la cantidad cubierta de cada uno —o
 * sea, las entregas parciales—.
 *
 * **No se filtra por tipo de comprobante.** Un remito y una factura pueden ser
 * los dos la entrada física, según cuál llegó primero; decidir por el tipo
 * sería acertar en un orden y equivocarse en el otro. Lo que evita el duplicado
 * es que el libro asienta una vez, no un filtro sobre el papel.
 */
export function sobreDeRecepcion(
  r: RecepcionParaStock,
  opciones: { ambiente: string; sintetico: boolean; emitidoEn: Date; fechaEconomica: string },
): Sobre {
  const sinProducto = r.asientos.filter((a) => !a.productId);
  if (sinProducto.length > 0) {
    throw new Error(
      `La recepción de ${r.documentId} tiene ${sinProducto.length} asiento(s) sin producto. El ` +
        'contrato exige el producto en cada movimiento, y saltearlos haría entrar mercadería ' +
        'que Contabilidad nunca ve.',
    );
  }

  return {
    contrato: CONTRATO_STOCK.nombre,
    version: CONTRATO_STOCK.version,
    ambiente: opciones.ambiente,
    sintetico: opciones.sintetico,
    clave: clave('stock', 'recepcion', r.documentId, 0),
    tipo: 'RECEPCION_APLICADA',
    emitidoEn: opciones.emitidoEn.toISOString(),
    metadatos: {
      sistemaOrigen: 'STOCK',
      operacion: { tipo: 'APLICAR_RECEPCION', id: r.operationId },
      comprobante: { tipo: r.docType, numero: null, id: r.documentId },
      sucursal: sucursalDe(r.branch),
      entidadCuit: null,
      fechaEconomica: opciones.fechaEconomica,
      fechaRegistro: opciones.emitidoEn.toISOString(),
      /*
       * La recepción depende de que su comprobante haya llegado antes.
       *
       * Los dos eventos se envían por separado y nada garantiza el orden: sin
       * esto, Contabilidad podría recibir la mercadería de un comprobante que
       * todavía no conoce.
       */
      dependeDe: [clave('compras', 'doc', r.documentId, 0)],
    },
    contenido: {
      operationId: r.operationId,
      documentId: r.documentId,
      branchStockKey: sucursalDe(r.branch),
      receivedAt: r.receivedAt.toISOString(),
      resolution: r.resolution,
      movimientos: r.asientos.map((a) => ({
        id: a.id,
        productId: a.productId,
        quantity: texto(a.quantity),
        type: a.type,
        direction: a.direction,
        documentItemId: a.documentItemId,
        /* Sólo cuando el asiento entró en otra sucursal: ver `AsientoDelLibro`. */
        ...(a.branchStockKey ? { branchStockKey: a.branchStockKey } : {}),
      })),
      ...(r.vinculos.length > 0
        ? {
            vinculos: r.vinculos.map((v) => ({
              remitoItemId: v.remitoItemId,
              facturaItemId: v.facturaItemId,
              cantidad: texto(v.cantidad),
            })),
          }
        : {}),
    },
  };
}

/** Lo que el mapeador de devolución necesita tener ya consultado. */
export interface DevolucionParaStock {
  /** La nota de crédito. */
  creditNoteId: string;
  /** La factura a la que corresponde, si la nota apunta a una. */
  relatedDocumentId: string | null;
  branch: { stockKey: string | null; code: string };
  returnedAt: Date;
  /** **Sólo** los renglones en los que volvió mercadería. */
  renglonesDevueltos: {
    id: string;
    productId: string | null;
    quantity: Prisma.Decimal;
    description: string;
  }[];
}

/**
 * El sobre de una devolución al proveedor: la mercadería que salió del negocio.
 *
 * LA REGLA QUE IMPORTA: una nota de crédito **no** implica que haya vuelto
 * mercadería. El esquema lo dice en el comentario de `stockReturn`, y es lo que
 * separa el efecto financiero del efecto sobre la mercadería: una nota puede
 * corregir un precio mal facturado sin que se mueva una caja, y una misma nota
 * puede corregir el precio de un artículo y documentar la devolución de otro.
 *
 * Por eso este evento se arma **sólo con los renglones marcados como devueltos**
 * y no se emite si no hay ninguno. Publicar una devolución por cada nota de
 * crédito sacaría del stock de Contabilidad mercadería que nunca salió del
 * negocio, y el error se vería recién cuando el inventario no cerrara.
 *
 * El contrato pide sólo la cabecera —`creditNoteId`, `operationId`,
 * `branchStockKey`, `returnedAt`— así que `movimientos` va como campo extra,
 * que el contrato abierto admite. Sin él, Contabilidad sabría que algo volvió
 * pero no qué: una devolución sin renglones no se puede contabilizar ni
 * conciliar contra nada.
 */
export function sobreDeDevolucionAProveedor(
  d: DevolucionParaStock,
  opciones: { ambiente: string; sintetico: boolean; emitidoEn: Date; fechaEconomica: string },
): Sobre {
  if (d.renglonesDevueltos.length === 0) {
    throw new Error(
      `La nota de crédito ${d.creditNoteId} no tiene renglones con devolución, así que no hay ` +
        'devolución que informar. Una nota de crédito que sólo corrige un precio no mueve ' +
        'mercadería, y publicarla como devolución sacaría del stock algo que nunca salió.',
    );
  }

  const sinProducto = d.renglonesDevueltos.filter((r) => !r.productId);
  if (sinProducto.length > 0) {
    throw new Error(
      `La devolución de ${d.creditNoteId} tiene ${sinProducto.length} renglón/es sin producto ` +
        `(${sinProducto.map((r) => r.description).join(', ')}). Sin producto no se puede decir ` +
        'qué volvió, y saltearlos dejaría mercadería saliendo sin que Contabilidad la vea.',
    );
  }

  /*
   * `dependeDe` sólo cuando hay de qué depender.
   *
   * Si la nota apunta a una factura, su evento de Compras tiene que haber
   * llegado antes. Si es una nota general —una bonificación trimestral, una
   * corrección de cuenta— no apunta a ninguna, y declarar una dependencia
   * inventada haría que Contabilidad esperara para siempre un evento que nadie
   * va a mandar.
   */
  const dependeDe = [clave('compras', 'doc', d.creditNoteId, 0)];
  if (d.relatedDocumentId) dependeDe.push(clave('compras', 'doc', d.relatedDocumentId, 0));

  return {
    contrato: CONTRATO_STOCK.nombre,
    version: CONTRATO_STOCK.version,
    ambiente: opciones.ambiente,
    sintetico: opciones.sintetico,
    clave: clave('stock', 'devolucion', d.creditNoteId, 0),
    tipo: 'DEVOLUCION_PROVEEDOR',
    emitidoEn: opciones.emitidoEn.toISOString(),
    metadatos: {
      sistemaOrigen: 'STOCK',
      operacion: { tipo: 'APLICAR_DEVOLUCION', id: d.creditNoteId },
      comprobante: { tipo: 'NOTA_CREDITO', numero: null, id: d.creditNoteId },
      sucursal: sucursalDe(d.branch),
      entidadCuit: null,
      fechaEconomica: opciones.fechaEconomica,
      fechaRegistro: opciones.emitidoEn.toISOString(),
      dependeDe,
    },
    contenido: {
      creditNoteId: d.creditNoteId,
      operationId: d.creditNoteId,
      branchStockKey: sucursalDe(d.branch),
      returnedAt: d.returnedAt.toISOString(),
      /*
       * Campo extra, permitido por el contrato abierto: qué volvió.
       *
       * `direction: 'OUT'` porque la mercadería sale del negocio. Es lo
       * contrario de la recepción y por eso se nombra igual: del otro lado, los
       * dos eventos se leen con el mismo código.
       */
      movimientos: d.renglonesDevueltos.map((r) => ({
        id: r.id,
        productId: r.productId as string,
        quantity: texto(r.quantity),
        type: 'SUPPLIER_RETURN_OUT',
        direction: 'OUT' as const,
        documentItemId: r.id,
      })),
    },
  };
}

/** Un movimiento de venta, ya consultado. */
export interface SalidaDeVentaParaStock {
  id: string;
  productId: string;
  quantity: Prisma.Decimal;
  date: Date;
  branch: { stockKey: string | null; code: string };
  /** De dónde vino el dato: MAXIREST, MANUAL, OTRO. */
  source: string;
  /** El identificador de la venta en el sistema que la originó, si lo trajo. */
  externalId: string | null;
}

/**
 * El sobre de una salida por venta: la mercadería que salió.
 *
 * `saleId` sale del identificador externo cuando lo hay, porque es el que
 * permite encontrar la venta en Ventas y Caja. Cuando no lo hay —una carga
 * manual— se usa el id del movimiento, con el prefijo de su origen para que no
 * se confunda con un identificador de otro sistema.
 *
 * `costo` va **nulo**: ver el comentario de arriba. No es un dato que falte por
 * un error; es un dato que todavía no está decidido.
 */
export function sobreDeSalidaDeVenta(
  s: SalidaDeVentaParaStock,
  opciones: { ambiente: string; sintetico: boolean; emitidoEn: Date; fechaEconomica: string },
): Sobre {
  const saleId = s.externalId ? s.externalId : `${s.source.toLowerCase()}:${s.id}`;

  return {
    contrato: CONTRATO_STOCK.nombre,
    version: CONTRATO_STOCK.version,
    ambiente: opciones.ambiente,
    sintetico: opciones.sintetico,
    clave: clave('stock', 'salida-venta', s.id, 0),
    tipo: 'SALIDA_VENTA',
    emitidoEn: opciones.emitidoEn.toISOString(),
    metadatos: {
      sistemaOrigen: 'STOCK',
      operacion: { tipo: 'REGISTRAR_SALIDA_DE_VENTA', id: s.id },
      /* Una salida de stock no tiene comprobante de compra. */
      comprobante: null,
      sucursal: sucursalDe(s.branch),
      entidadCuit: null,
      fechaEconomica: opciones.fechaEconomica,
      fechaRegistro: opciones.emitidoEn.toISOString(),
    },
    contenido: {
      saleId,
      lineId: s.id,
      productoId: s.productId,
      sucursal: sucursalDe(s.branch),
      cantidad: texto(s.quantity),
      costo: null,
      /*
       * Por qué el costo va nulo, dicho dentro del propio evento.
       *
       * El contrato es abierto, así que este campo extra no lo cambia. Y sirve:
       * del otro lado, un costo nulo sin explicación se lee como un dato que se
       * perdió en el camino. Con esto se lee como lo que es, una valuación que
       * todavía no se decidió, y Contabilidad puede mostrarla como Pendiente en
       * vez de como cero.
       */
      valuacion: 'PENDIENTE',
      valuacionMotivo:
        'El método de valuación no está definido todavía. El último precio de compra no se ' +
        'usa como costo definitivo.',
    },
  };
}
