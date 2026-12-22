/**
 * **Qué es un código comercial de verdad, y qué es el número de un sistema.**
 *
 * Esta distinción decide si una coincidencia alcanza para vincular sola.
 *
 * Un **código comercial** —un EAN/GTIN— identifica a la mercadería en todo el
 * mundo: lo asigna GS1, está impreso en el envase y es el mismo en el depósito
 * del proveedor, en la góndola y en la balanza. Que dos catálogos coincidan en
 * un EAN es evidencia fuerte: están hablando del mismo producto.
 *
 * El **código de un proveedor** es otra cosa. «ART-00228» es la numeración
 * interna de Errecalde, que sirve adentro de Errecalde y en ningún otro lado.
 * Dos proveedores pueden usar el mismo número para mercaderías distintas, y el
 * mismo proveedor puede reusarlo cuando da de baja un artículo. Que ese número
 * coincida con algo del maestro de Caja **no prueba nada**: puede ser azar.
 *
 * Lo que mezcla las dos cosas es que **muchos proveedores facturan con el EAN**.
 * Cuando lo hacen, su «código» es un código comercial y vale como prueba.
 * Cuando no, es sólo una pista para encontrar al candidato.
 *
 * Así que no se mira de dónde viene el número sino **qué forma tiene**: si pasa
 * el dígito verificador de GS1, es un EAN y se lo trata como tal, venga del
 * campo que venga. Si no pasa, es el número de alguien.
 *
 * **Puro**: no toca la base ni el reloj.
 */

/** Largos que define GS1: EAN-8, UPC-A, EAN-13 y GTIN-14. */
const LARGOS_GTIN = new Set([8, 12, 13, 14]);

/**
 * ¿Este texto es un EAN/GTIN con su dígito verificador correcto?
 *
 * El verificador es lo que distingue un código real de una tira de números.
 * Con él, la probabilidad de que un número interno de proveedor pase por EAN
 * por casualidad baja a una de cada diez.
 */
export function esEanVerificado(codigo: string | null | undefined): boolean {
  const limpio = (codigo ?? '').trim();
  if (!/^\d+$/.test(limpio)) return false;
  if (!LARGOS_GTIN.has(limpio.length)) return false;

  /*
   * El cálculo de GS1: desde la derecha, sin el verificador, los dígitos pesan
   * 3 y 1 alternados. El verificador es lo que falta para llegar a la decena.
   */
  const digitos = [...limpio].map(Number);
  const verificador = digitos.pop()!;
  let suma = 0;
  for (let i = digitos.length - 1, peso = 3; i >= 0; i--, peso = peso === 3 ? 1 : 3) {
    suma += digitos[i]! * peso;
  }
  return (10 - (suma % 10)) % 10 === verificador;
}

/** De dónde salió un código, para poder decir si confirma o sólo sugiere. */
export type OrigenDeCodigo =
  /** El código de barras de la ficha de Compras. */
  | 'EAN_PROPIO'
  /** Un proveedor que factura con el EAN: es un código comercial igual. */
  | 'EAN_DEL_PROVEEDOR'
  /** La numeración interna de un proveedor. No identifica mercadería. */
  | 'NUMERO_DE_PROVEEDOR';

export interface CodigoClasificado {
  codigo: string;
  origen: OrigenDeCodigo;
  /** Sólo un código comercial alcanza para confirmar un vínculo. */
  confirma: boolean;
  /** El proveedor, cuando el código viene de uno. */
  proveedor?: string;
}

/**
 * El código de barras propio de la ficha. **Confirma, pase o no el verificador.**
 *
 * Y la razón no es que se confíe en el dígito: es que una coincidencia por
 * este campo exige que **los dos catálogos tengan el mismo código**. Compras
 * lo cargó en su ficha, Caja lo tiene entre los códigos comerciales de un
 * artículo, y coinciden. Son dos sistemas que registraron lo mismo por
 * separado, y eso es evidencia aunque el número sea un EAN viejo, uno interno
 * de la casa o uno mal tipeado hace años: el error tendría que estar repetido
 * igual de los dos lados.
 *
 * Es distinto del código de un proveedor, que puede cruzarse con el maestro de
 * Caja sin que nadie lo haya puesto ahí a propósito.
 */
export function clasificarEanPropio(barcode: string | null | undefined): CodigoClasificado | null {
  const limpio = (barcode ?? '').trim();
  if (limpio === '') return null;
  return { codigo: limpio, origen: 'EAN_PROPIO', confirma: true };
}

/**
 * Los códigos con los que cada proveedor nombra al artículo.
 *
 * Acá sí manda el verificador, porque este número **no lo puso nadie mirando
 * el maestro de Caja**: lo puso el proveedor en su factura. Que se cruce con
 * un código comercial de Caja puede ser casualidad, salvo que sea un GTIN de
 * verdad: ahí el proveedor está facturando con el código del envase, que es el
 * mismo en todo el mundo.
 */
export function clasificarCodigosDeProveedor(
  codigos: readonly { proveedor: string; codigo: string }[] | undefined,
): CodigoClasificado[] {
  return (codigos ?? []).flatMap((c) => {
    const limpio = c.codigo.trim();
    if (limpio === '') return [];
    const esEan = esEanVerificado(limpio);
    return [
      {
        codigo: limpio,
        origen: esEan ? ('EAN_DEL_PROVEEDOR' as const) : ('NUMERO_DE_PROVEEDOR' as const),
        confirma: esEan,
        proveedor: c.proveedor,
      },
    ];
  });
}

/** Cómo se nombra el origen de un código en una pantalla. */
export const COMO_SE_LLAMA_EL_ORIGEN: Record<OrigenDeCodigo, string> = {
  EAN_PROPIO: 'código de barras de la ficha',
  EAN_DEL_PROVEEDOR: 'el proveedor factura con el código de barras',
  NUMERO_DE_PROVEEDOR: 'numeración interna del proveedor',
};
