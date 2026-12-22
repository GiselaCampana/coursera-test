/**
 * **Proponer candidatos por parecido, para que una persona los mire.**
 *
 * Hay ciento cuarenta y dos artículos sin vincular y mil ciento cuarenta en el
 * maestro de Caja. Revisarlos de a uno contra una lista de mil es un trabajo
 * que nadie termina, y ése es el motivo real por el que el catálogo sigue sin
 * vincular.
 *
 * Esto acorta esa lista. Para cada artículo sin candidato propone los que más
 * se le parecen —por el nombre, por la unidad y por la presentación— ordenados
 * de mejor a peor, con el motivo escrito.
 *
 * **Lo que NO hace, y es lo más importante del módulo: no vincula.** Un
 * parecido de nombre no es una identidad. «JAMÓN COCIDO» y «JAMÓN COCIDO
 * MONT-BLANC» son dos artículos distintos y los dos se llaman casi igual; una
 * máquina que eligiera por parecido ataría el costo de uno al otro. Por eso lo
 * que sale de acá es una **sugerencia ordenada**, nunca un vínculo: la pantalla
 * la muestra, la persona elige, y lo que confirma el vínculo sigue siendo un
 * código comercial o una decisión tomada a mano.
 *
 * Y por eso tampoco hay un umbral a partir del cual «ya es seguro». No existe
 * ese umbral. El puntaje sirve para ordenar la lista, no para decidir.
 *
 * **Puro**: no toca la base ni el reloj.
 */
import {
  compararPresentaciones,
  leerPresentacion,
  type Presentacion,
} from '@/lib/domain/presentacion';

/** Palabras que aparecen en casi todas las descripciones y no distinguen nada. */
const VACIAS = new Set([
  'DE',
  'DEL',
  'LA',
  'EL',
  'LOS',
  'LAS',
  'Y',
  'CON',
  'SIN',
  'POR',
  'AL',
  'A',
  'EN',
  'X',
  'UN',
  'UNA',
]);

/**
 * Las palabras de una descripción, normalizadas.
 *
 * Se sacan los acentos porque los dos catálogos los escriben distinto —«JAMON»
 * y «JAMÓN» son el mismo jamón— y los números, que ya los mira la
 * presentación.
 */
export function palabrasDe(texto: string): string[] {
  return (texto ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toUpperCase()
    .split(/[^A-Z0-9]+/)
    .filter((p) => p.length > 1 && !VACIAS.has(p) && !/^\d+$/.test(p));
}

/**
 * Cuánto se parecen dos descripciones, de 0 a 1.
 *
 * Es el índice de Jaccard sobre las palabras: cuántas comparten sobre cuántas
 * tienen entre las dos. Simple a propósito. Una medida más fina —distancia de
 * edición, raíces -- daría puntajes más lindos y la decisión seguiría siendo
 * de una persona, así que no agrega nada donde importa.
 */
export function parecidoDeNombres(a: string, b: string): number {
  const pa = new Set(palabrasDe(a));
  const pb = new Set(palabrasDe(b));
  if (pa.size === 0 || pb.size === 0) return 0;
  let comunes = 0;
  for (const p of pa) if (pb.has(p)) comunes += 1;
  return comunes / (pa.size + pb.size - comunes);
}

/** Lo mínimo de un artículo de Caja para poder proponerlo. */
export interface CandidatoPosible {
  id: string;
  plu: number;
  descripcion: string;
  unidad: 'KG' | 'UNIT';
  habilitado: boolean;
}

export interface Sugerencia {
  id: string;
  plu: number;
  descripcion: string;
  unidad: 'KG' | 'UNIT';
  /** De 0 a 1. Ordena la lista; no decide nada. */
  puntaje: number;
  /** Por qué se lo propone, en palabras. */
  porque: string[];
}

export interface QueSeBusca {
  descripcion: string;
  unidad: 'KG' | 'UNIT';
  presentacion?: Presentacion;
}

/**
 * Las mejores coincidencias posibles, ordenadas, con su motivo.
 *
 * El puntaje sale del nombre y se ajusta por lo demás: la unidad que coincide
 * suma, la que no coincide **descarta** —un artículo por kilo no es el mismo
 * que uno por unidad, por más que se llamen igual—, la presentación declarada
 * y distinta descarta, y estar deshabilitado en Caja resta sin descartar.
 */
export function sugerirCandidatos(
  busca: QueSeBusca,
  maestro: readonly CandidatoPosible[],
  tope = 5,
): Sugerencia[] {
  const presentacionLocal = busca.presentacion ?? leerPresentacion(busca.descripcion);

  const puntuadas = maestro.flatMap((c) => {
    const nombre = parecidoDeNombres(busca.descripcion, c.descripcion);
    /* Sin una sola palabra en común no hay nada que proponer. */
    if (nombre === 0) return [];

    /* La unidad distinta descarta: no es el mismo artículo. */
    if (c.unidad !== busca.unidad) return [];

    const presentacion = leerPresentacion(c.descripcion);
    const comparacion = compararPresentaciones(presentacionLocal, presentacion);
    if (comparacion === 'DISTINTA') return [];

    const porque = [`${Math.round(nombre * 100)} % de las palabras en común`];
    let puntaje = nombre;
    if (comparacion === 'IGUAL') {
      puntaje = Math.min(1, puntaje + 0.15);
      porque.push('la presentación declarada coincide');
    }
    porque.push(`la unidad coincide (${busca.unidad === 'KG' ? 'kg' : 'unidad'})`);
    if (!c.habilitado) {
      puntaje = Math.max(0, puntaje - 0.2);
      porque.push('pero está deshabilitado en Caja');
    }

    return [
      {
        id: c.id,
        plu: c.plu,
        descripcion: c.descripcion,
        unidad: c.unidad,
        puntaje: Number(puntaje.toFixed(3)),
        porque,
      },
    ];
  });

  /* Mejor primero; a igual puntaje, el PLU más chico, para que sea estable. */
  puntuadas.sort((a, b) => b.puntaje - a.puntaje || a.plu - b.plu);
  return puntuadas.slice(0, Math.max(0, tope));
}
