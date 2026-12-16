import 'server-only';
import { createHash, createHmac } from 'node:crypto';

/**
 * **`compras.catalogo` v1, el contrato real de Ventas y Caja.**
 *
 * Leído de su propio código (`apps/server/src/integraciones/contratos.ts` y
 * `apps/server/src/servicios/compras.ts`), no inventado acá. Lo que ese código
 * impone, y que esta aplicación tiene que cumplir al pie de la letra:
 *
 * - El **sobre** tiene ocho campos: `contrato`, `version`, `ambiente`,
 *   `sintetico`, `clave`, `tipo`, `emitidoEn`, `contenido`. Viaja con su firma
 *   HMAC-SHA256 sobre el JSON canónico, en `{ sobre, firma }`.
 * - La **clave es un UUID**: Ventas la valida contra `/^[0-9a-f-]{36}$/i` y la
 *   guarda en una columna `@db.Uuid`. Nuestra clave de siempre
 *   —`compras:costo:<id>:1`— es rechazada con `IDENTIFICADOR_INVALIDO`.
 * - El **contenido de un costo es `.strict()`**: exactamente `plu`, `version`,
 *   `costo`, `marcaje_previsto` y `vigente_desde`. Un campo de más y el costo
 *   entero se rechaza con «El costo no cumple el contrato».
 * - `plu` es un **entero** de 1 a 99999, no el texto del código interno.
 * - Un costo por PLU y versión. La versión repetida vuelve como
 *   `IGNORADA_VERSION_ANTERIOR`; una versión fuera de orden **sí** se guarda y
 *   rige por su vigencia.
 * - `emitidoEn` anterior al punto de corte de la conexión se rechaza con
 *   `ANTERIOR_AL_PUNTO_DE_CORTE`. Por eso un costo histórico se emite **hoy**,
 *   con su fecha vieja en `vigente_desde`, y no al revés.
 *
 * Y lo que ese mismo código dice de sí mismo, en el comentario de su servicio:
 * «Hoy solo la envía el simulador de Compras: **no hay ruta pública ni conexión
 * real**». Mientras eso siga así, el envío de verdad queda apagado: lo que esta
 * aplicación puede hacer —y hace— es dejar el sobre exacto en la bandeja.
 */

export const CONTRATO_CATALOGO = { nombre: 'compras.catalogo', version: 1 } as const;

/** Los tipos que Ventas acepta. Sólo publicamos costos en esta tanda. */
export const TIPOS_DE_PUBLICACION = ['PRODUCTO', 'COSTO', 'SUGERENCIA_PRECIO'] as const;

/** El sobre, con los ocho campos que Ventas lee. Sin `metadatos`. */
export interface SobreDeVentas {
  contrato: string;
  version: number;
  ambiente: string;
  sintetico: boolean;
  clave: string;
  tipo: string;
  emitidoEn: string;
  contenido: unknown;
}

/** `PublicacionCostoV1`, tal cual su esquema estricto. */
export interface CostoPublicado {
  plu: number;
  version: number;
  /** El costo comercial: neto con bonificaciones, IVA y percepciones. */
  costo: string;
  marcaje_previsto: string | null;
  vigente_desde: string;
  comprobante?: { proveedor: string; tipo: string; numero: string; fecha: string };
  renglon?: number;
  /**
   * El costo para margen, cuando Ventas pueda recibirlo.
   *
   * **No existe en v1**, cuyo esquema es `.strict()`: mandarlo hoy hace que
   * Ventas rechace el costo entero con «El costo no cumple el contrato». Por
   * eso viaja sólo con `VENTAS_CONTRATO_COSTO_V2=1`, que se enciende el día
   * que la extensión esté acordada y desplegada del otro lado.
   *
   * Su base: el neto del renglón después de bonificaciones, sin IVA ni
   * percepciones, que es el término correcto contra una venta neta.
   */
  costo_margen?: string;
  /**
   * El identificador estable del artículo en el maestro de Ventas.
   *
   * **El PLU no alcanza para decir a quién se le pone el costo.** Es un número
   * de catálogo: se cambia, y se reasigna a otro artículo. Un costo publicado
   * sólo por PLU llega al artículo que hoy tiene ese número, que puede no ser
   * el que compramos.
   *
   * Cuando este campo viaja, Ventas resuelve por él y el PLU queda informativo:
   * el costo llega al artículo correcto aunque su PLU haya cambiado. Si el
   * identificador no existe del otro lado, el costo queda en revisión en vez de
   * caer en otro artículo.
   *
   * Va en la misma extensión que `costo_margen` —el mismo despliegue del otro
   * lado— y por eso lo enciende la misma variable.
   */
  articulo_id?: string;
}

/** ¿El contrato del otro lado ya admite los dos costos? */
export function admiteCostoParaMargen(): boolean {
  return (process.env.VENTAS_CONTRATO_COSTO_V2 ?? '').trim() === '1';
}

/** ¿Y el identificador estable del artículo? La misma extensión. */
export function admiteArticuloEstable(): boolean {
  return admiteCostoParaMargen();
}

/**
 * JSON canónico: claves ordenadas, sin espacios, sin `undefined`.
 *
 * Es carácter por carácter el mismo algoritmo que el de Ventas. Si no lo
 * fuera, la firma no verificaría y el rechazo diría «FIRMA_INVALIDA», que
 * parece un problema de secreto y no lo sería.
 */
export function canonico(valor: unknown): string {
  if (valor === null || typeof valor !== 'object') return JSON.stringify(valor);
  if (Array.isArray(valor)) return `[${valor.map(canonico).join(',')}]`;
  const o = valor as Record<string, unknown>;
  return `{${Object.keys(o)
    .filter((k) => o[k] !== undefined)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${canonico(o[k])}`)
    .join(',')}}`;
}

export function firmar(sobre: SobreDeVentas, secreto: string): string {
  return createHmac('sha256', secreto).update(canonico(sobre)).digest('hex');
}

/** El espacio de nombres de las claves de Compras. Fijo: define los UUID. */
const ESPACIO_DE_COMPRAS = '6f0b6b7e-3f6a-5f3e-9a1e-2c7d1b8a4f55';

/**
 * UUID versión 5 (SHA-1) de un nombre, dentro de nuestro espacio.
 *
 * **Determinista a propósito.** La clave es la idempotencia del receptor: el
 * mismo costo reintentado tiene que llevar la misma clave para que Ventas
 * conteste `YA_RECIBIDA` en vez de guardarlo dos veces. Un UUID aleatorio
 * cumpliría el formato y rompería exactamente eso. Y no lleva reloj: dos
 * intentos en días distintos dan la misma clave.
 */
export function uuidDeNombre(nombre: string): string {
  const espacio = Buffer.from(ESPACIO_DE_COMPRAS.replace(/-/g, ''), 'hex');
  const hash = createHash('sha1').update(espacio).update(Buffer.from(nombre, 'utf8')).digest();
  const b = Buffer.from(hash.subarray(0, 16));
  b[6] = (b[6]! & 0x0f) | 0x50; /* versión 5 */
  b[8] = (b[8]! & 0x3f) | 0x80; /* variante RFC 4122 */
  const h = b.toString('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

/** La clave de un costo: un artículo, una versión. Nunca lleva el reloj. */
export function claveDeCosto(productId: string, version: number): string {
  return uuidDeNombre(`${CONTRATO_CATALOGO.nombre}|COSTO|${productId}|${version}`);
}

export function sobreDeCosto(
  contenido: CostoPublicado,
  opciones: { ambiente: string; sintetico: boolean; clave: string; emitidoEn: Date },
): SobreDeVentas {
  return {
    contrato: CONTRATO_CATALOGO.nombre,
    version: CONTRATO_CATALOGO.version,
    ambiente: opciones.ambiente,
    sintetico: opciones.sintetico,
    clave: opciones.clave,
    tipo: 'COSTO',
    /* El reloj va acá, no en la clave: así el reintento es el mismo evento. */
    emitidoEn: opciones.emitidoEn.toISOString(),
    contenido,
  };
}

/**
 * El sobre tal como sale, con la hora del envío.
 *
 * `emitidoEn` se vuelve a sellar al enviar, y no es un detalle: Ventas rechaza
 * con `ANTERIOR_AL_PUNTO_DE_CORTE` todo lo emitido antes del punto de corte de
 * la conexión, y ese punto **no se puede modificar** —lo impide un disparador
 * en su base—. Un sobre que quedó encolado antes de que alguien activara la
 * conexión sería irrecibible para siempre si llevara congelada la hora en que
 * se anotó.
 *
 * Lo que no cambia nunca es la `clave`, que es la identidad del evento para la
 * idempotencia del receptor. La firma se calcula sobre lo que se manda, así
 * que resellar y firmar son el mismo acto.
 */
export function sobreParaEnviar(sobre: SobreDeVentas, emitidoEn: Date): SobreDeVentas {
  return { ...sobre, emitidoEn: emitidoEn.toISOString() };
}

/**
 * Qué hacer con cada respuesta de Ventas.
 *
 * Los códigos salen de su `ResultadoPublicacion`. Lo que importa es cuál se
 * reintenta: reintentar un rechazo definitivo gasta seis intentos para volver
 * al mismo lugar, y **no** reintentar un corte de red pierde el costo.
 */
export type DecisionDeEnvio = 'ENVIADO' | 'REINTENTAR' | 'REVISION';

export function decisionPorResultado(resultado: string, codigo?: string | null): DecisionDeEnvio {
  switch (resultado) {
    /* Entró, o ya estaba: las dos son el final feliz de un envío idempotente. */
    case 'APLICADA':
    case 'YA_RECIBIDA':
      return 'ENVIADO';
    /*
     * Llegó y Ventas lo guardó, pero alguien tiene que mirarlo: el PLU no
     * existe en su catálogo, o la versión ya estaba. Reintentar no cambia nada.
     */
    case 'EN_REVISION':
    case 'IGNORADA_VERSION_ANTERIOR':
      return 'REVISION';
    case 'RECHAZADA':
      /*
       * «Compras no está conectado» es lo único transitorio de la lista: la
       * conexión se activa del lado de Ventas y el costo sale en la próxima
       * pasada. Firma, contrato, ambiente, identificador y punto de corte son
       * errores nuestros y se arreglan, no se reintentan.
       */
      return codigo === 'SIN_CONEXION_ACTIVA' ? 'REINTENTAR' : 'REVISION';
    default:
      return 'REVISION';
  }
}
