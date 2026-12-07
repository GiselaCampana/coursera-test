/**
 * Qué comprobantes llevan letra, y qué pasa cuando falta.
 *
 * La letra —A, B, C, M— es parte de la identidad fiscal del comprobante: dice
 * si el IVA viene discriminado y, por lo tanto, si hay crédito fiscal. Una
 * factura sin letra no es una factura a la que le falta un dato de pantalla:
 * es un comprobante que del otro lado no se puede imputar.
 *
 * Esto se escribió porque el camino existía. `Document.letter` es nulable,
 * nada en la confirmación la exigía, y la pantalla mandaba `letra || null`:
 * una factura se podía confirmar sin letra, quedar bien en Compras, y trabarse
 * en Contabilidad sin crédito fiscal, sin costo y sin poder confirmarse del
 * otro lado. El error aparecía a kilómetros de donde se cometía.
 *
 * **El remito no lleva letra**, y eso no es una excepción que haya que tolerar:
 * es que no es un comprobante fiscal. Mueve mercadería y deja el dinero para
 * la factura. Exigirle una letra sería mandar a inventar un dato que el papel
 * no trae.
 *
 * Lo que se controla acá es que **esté**, no cuál es. Rechazar una letra rara
 * —una E de exportación, por ejemplo— sería frenar un comprobante válido por
 * una lista nuestra que puede estar incompleta; y una letra equivocada la
 * corrige quien mira el papel, mientras que una letra ausente no la corrige
 * nadie porque nadie se entera.
 */

/** Los tipos que el sistema maneja. */
export type TipoDeComprobante = 'FACTURA' | 'REMITO' | 'NOTA_CREDITO';

/**
 * ¿Este tipo de comprobante lleva letra?
 *
 * La factura y la nota de crédito sí: las dos son comprobantes fiscales y las
 * dos van a Contabilidad a generar un asiento. El remito no.
 */
export function exigeLetra(tipo: TipoDeComprobante | string | null | undefined): boolean {
  return tipo === 'FACTURA' || tipo === 'NOTA_CREDITO';
}

/** La letra tal como se guarda: sin espacios y en mayúscula, o nada. */
export function normalizarLetra(letra: string | null | undefined): string | null {
  const limpia = (letra ?? '').trim().toUpperCase();
  return limpia === '' ? null : limpia;
}

/**
 * ¿Falta la letra en un comprobante que la necesita?
 *
 * Es la pregunta que hacen los dos lados —la pantalla, para marcar el campo, y
 * el servidor, para negarse— y por eso vive en un solo lugar. Si fueran dos
 * reglas, una podría aflojarse sin que nadie note que la otra sigue firme, o
 * peor, al revés.
 */
export function faltaLaLetra(
  tipo: TipoDeComprobante | string | null | undefined,
  letra: string | null | undefined,
): boolean {
  return exigeLetra(tipo) && normalizarLetra(letra) === null;
}

/** Qué decirle a quien tiene el comprobante delante. */
export function motivoDeLetraFaltante(tipo: TipoDeComprobante | string | null | undefined): string {
  const nombre = tipo === 'NOTA_CREDITO' ? 'La nota de crédito' : 'La factura';
  return (
    `${nombre} no tiene letra. Está impresa al lado del número, en grande: A, B, C o M. ` +
    'Hace falta para saber si el IVA viene discriminado, así que sin ella el comprobante no se ' +
    'puede confirmar. El borrador queda guardado: se completa y se confirma.'
  );
}
