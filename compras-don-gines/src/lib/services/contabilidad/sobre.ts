import { createHmac } from 'node:crypto';

/**
 * El sobre firmado del contrato `contabilidad.*` v1, y cómo se firma.
 *
 * Portado del publicador de referencia que publica Contabilidad
 * (`kit-integracion/publicador.ts`, commit 6b37257), que su propio README
 * presenta como «especificación ejecutable». No se reimplementó de cero a
 * propósito: la firma tiene que dar byte por byte lo mismo que calcula el
 * receptor, y dos implementaciones independientes del mismo JSON canónico es
 * exactamente la clase de cosa que coincide en las pruebas y difiere con el
 * primer acento.
 *
 * Lo que sí es nuestro es la verificación: `tests/unit/contabilidad-firma.test.ts`
 * corre contra el vector de prueba del contrato
 * (`contratos/ejemplos-v1.json` → `vectorDeFirma`), que trae el JSON canónico
 * esperado y su firma en hexadecimal. Si alguien toca el orden de las claves o
 * el tratamiento de los nulos, esa prueba falla acá y no en el receptor.
 *
 * Este archivo no habla con la red ni con la base: sólo arma y firma. Lo demás
 * vive en `bandeja.ts` (guardar) y `publicador.ts` (enviar).
 */

/** Los sistemas que el contrato reconoce como origen. Compras usa dos. */
export type SistemaOrigen = 'COMPRAS' | 'STOCK' | 'VENTAS' | 'TESORERIA';

export interface MetadatosDelSobre {
  sistemaOrigen: SistemaOrigen;
  /** Qué operación lo produjo, para poder rastrearlo hasta su origen. */
  operacion: { tipo: string; id: string };
  /** El comprobante, cuando el hecho tiene uno. Un control diario no tiene. */
  comprobante: { tipo: string; numero: string | null; id: string | null } | null;
  sucursal: string | null;
  /**
   * El CUIT de la entidad que compra.
   *
   * Nulo mientras no esté resuelto de qué CUIT factura cada local: Compras
   * guarda el del PROVEEDOR y ningún dato fiscal propio. Se manda nulo y no
   * inventado; el contrato admite el nulo y Contabilidad decide qué hace con un
   * evento al que le falta.
   */
  entidadCuit: string | null;
  /** El día al que pertenece el hecho económico. "YYYY-MM-DD". */
  fechaEconomica: string;
  /** Cuándo lo registramos nosotros. Distinto de la fecha económica. */
  fechaRegistro: string;
  /** Claves de otros eventos que tienen que haber llegado antes. */
  dependeDe?: string[];
}

export interface Sobre {
  contrato: string;
  version: number;
  ambiente: string;
  sintetico: boolean;
  /** `<sistema>:<objeto>:<id>[:<versión>]`. Estable: nunca lleva el reloj. */
  clave: string;
  tipo: string;
  emitidoEn: string;
  metadatos: MetadatosDelSobre;
  contenido: unknown;
}

/**
 * JSON canónico: claves ordenadas, sin espacios, sin propiedades `undefined`.
 *
 * El orden alfabético es lo que hace que la firma sea reproducible: dos
 * serializaciones del mismo objeto con las claves en otro orden dan dos firmas
 * distintas, y el receptor rechazaría la segunda sin poder decir por qué.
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

/** HMAC-SHA256 en hexadecimal sobre el JSON canónico del sobre. */
export function firmar(sobre: unknown, secreto: string): string {
  return createHmac('sha256', Buffer.from(secreto, 'utf8')).update(canonico(sobre)).digest('hex');
}

/**
 * La clave de idempotencia de un hecho económico.
 *
 * Nunca lleva la hora adentro. Es la regla que hace que todo lo demás funcione:
 * una clave con reloj es una clave distinta en cada reintento, y entonces no
 * deduplica nada y el mismo asiento entra dos veces.
 *
 * La `generacion` existe para los hechos que se recalculan —el control diario
 * de conciliación se puede volver a emitir— y es un número que crece, no una
 * marca de tiempo: la segunda generación del control del 6 de diciembre es un
 * hecho nuevo con una clave nueva, no el mismo con otro contenido, que es lo
 * que el contrato rechaza con 422.
 */
export function clave(
  sistema: 'compras' | 'stock',
  objeto: string,
  id: string,
  generacion?: number,
): string {
  const base = `${sistema}:${objeto}:${id}`;
  return generacion === undefined ? base : `${base}:${generacion}`;
}
