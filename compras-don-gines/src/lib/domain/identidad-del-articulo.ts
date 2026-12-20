/**
 * **Qué número es el PLU, y cuál no lo es.**
 *
 * Un artículo de Don Ginés tiene hasta cuatro números encima, y sólo uno de
 * ellos es el PLU:
 *
 *  - el **PLU oficial**, que lo define Ventas y Caja y es el que está en la
 *    balanza, en la etiqueta y en la góndola;
 *  - el **código interno** de Compras (`internalCode`), que viene del catálogo
 *    del Control de Stock anterior y puede ser otro número;
 *  - el **código del proveedor**, uno por proveedor, que además cambia de un
 *    proveedor a otro para la misma mercadería;
 *  - el **identificador estable** del artículo en el maestro de Ventas, que no
 *    se muestra: sirve para referirse al artículo cuando el PLU cambia.
 *
 * Durante mucho tiempo las pantallas de Stock ERP mostraron el código interno
 * con la etiqueta «PLU». Eso no es un error de rótulo: quien lee la pantalla
 * busca ese número en la balanza y no está, o peor, está y es de otro artículo.
 * Y no se quedaba en la pantalla —la apertura lo grababa como `pluHistorico` en
 * cada asiento del libro—, así que el número equivocado quedaba escrito en la
 * historia.
 *
 * La regla que impone este módulo: **el PLU es nulo hasta que haya un vínculo
 * confirmado**. Un candidato a vincular es una hipótesis, no una identidad, y
 * mostrar un número «probable» con la etiqueta PLU es exactamente el error que
 * se está corrigiendo. Cuando no hay PLU, la pantalla lo dice y muestra el
 * código interno llamándolo por su nombre.
 */
import type { VentasLinkState } from '@prisma/client';

/** Lo mínimo que hace falta de un artículo para saber cómo nombrarlo. */
export interface ArticuloIdentificable {
  internalCode: string;
  ventasPlu?: number | null;
  ventasVinculo?: VentasLinkState | null;
}

export interface IdentidadDelArticulo {
  /**
   * El PLU de Ventas y Caja, o null si todavía no hay vínculo confirmado.
   *
   * Nulo es un dato, no una falla: dice «este artículo todavía no se ató al
   * maestro». Reemplazarlo por el código interno taparía justamente eso.
   */
  plu: string | null;
  /** El código con el que Compras conoce al artículo. Nunca es el PLU. */
  codigoInterno: string;
  /** ¿El vínculo con el maestro está confirmado? */
  vinculado: boolean;
}

/** ¿Este artículo está atado al maestro de Ventas, con vínculo confirmado? */
export function estaVinculado(p: ArticuloIdentificable): boolean {
  return p.ventasVinculo === 'VINCULADO' && p.ventasPlu !== null && p.ventasPlu !== undefined;
}

export function identidadDelArticulo(p: ArticuloIdentificable): IdentidadDelArticulo {
  const vinculado = estaVinculado(p);
  return {
    plu: vinculado ? String(p.ventasPlu) : null,
    codigoInterno: p.internalCode,
    vinculado,
  };
}

/**
 * Cómo nombrar el número de un artículo en una pantalla.
 *
 * Existe para que la frase sea la misma en todas: «PLU 301» cuando lo hay, y
 * «Código interno 7001 · sin PLU oficial» cuando no. La diferencia entre las
 * dos tiene que saltar a la vista, porque la segunda es una tarea pendiente.
 */
export function comoSeLlamaElNumero(p: ArticuloIdentificable): string {
  const id = identidadDelArticulo(p);
  return id.plu ? `PLU ${id.plu}` : `Código interno ${id.codigoInterno} · sin PLU oficial`;
}

/**
 * El par que se graba en un asiento del libro.
 *
 * `pluHistorico` siempre llevó el código interno, aunque su nombre dijera otra
 * cosa; se lo deja como está porque el libro es inmutable y reinterpretar una
 * columna vieja sería reescribir la historia sin tocarla. El PLU de Ventas va
 * en su propia columna, y queda nulo cuando no había vínculo: así un asiento de
 * hace tres meses sigue diciendo con qué números se registró, aunque hoy el
 * artículo tenga otro PLU.
 */
export function identidadParaElLibro(p: ArticuloIdentificable): {
  pluHistorico: string;
  pluOficialHistorico: string | null;
} {
  const id = identidadDelArticulo(p);
  return { pluHistorico: id.codigoInterno, pluOficialHistorico: id.plu };
}
