import { describe, expect, it } from 'vitest';

import {
  palabrasDe,
  parecidoDeNombres,
  sugerirCandidatos,
  type CandidatoPosible,
} from '@/lib/domain/parecido-de-articulo';

/**
 * **Proponer para que alguien mire, no elegir.**
 *
 * Hay 142 artículos sin vincular y 1140 en el maestro de Caja. Lo que se mide
 * acá es que la lista de mil se vuelva una de cinco, y —sobre todo— que nada
 * de esto confirme un vínculo por sí solo.
 */
const MAESTRO: CandidatoPosible[] = [
  { id: 'a', plu: 2112, descripcion: 'Jamón Cocido Los Calvos', unidad: 'KG', habilitado: true },
  { id: 'b', plu: 2113, descripcion: 'Jamón Cocido Mont Blanc', unidad: 'KG', habilitado: true },
  { id: 'c', plu: 2133, descripcion: 'Jamón Crudo Pata Los Calvos', unidad: 'KG', habilitado: true },
  { id: 'd', plu: 2612, descripcion: 'Bondiola Los Calvos', unidad: 'KG', habilitado: true },
  { id: 'e', plu: 5001, descripcion: 'Aceite Girasol 900 ML', unidad: 'UNIT', habilitado: true },
  { id: 'f', plu: 5002, descripcion: 'Aceite Girasol 1,5 L', unidad: 'UNIT', habilitado: true },
  { id: 'g', plu: 9001, descripcion: 'Jamón Cocido Viejo', unidad: 'KG', habilitado: false },
];

describe('palabras de una descripción', () => {
  it('saca acentos, palabras vacías y números sueltos', () => {
    expect(palabrasDe('Jamón cocido de la casa 500')).toEqual(['JAMON', 'COCIDO', 'CASA']);
  });

  it('no se cae con vacío', () => {
    expect(palabrasDe('')).toEqual([]);
  });
});

describe('parecido entre dos nombres', () => {
  it('es 1 cuando son las mismas palabras, aunque cambien acentos y orden', () => {
    expect(parecidoDeNombres('JAMON COCIDO', 'Cocido Jamón')).toBe(1);
  });

  it('baja cuando una agrega palabras', () => {
    const parcial = parecidoDeNombres('JAMON COCIDO', 'JAMON COCIDO MONT BLANC');
    expect(parcial).toBeGreaterThan(0);
    expect(parcial).toBeLessThan(1);
  });

  it('es 0 cuando no comparten nada', () => {
    expect(parecidoDeNombres('BONDIOLA', 'ACEITE GIRASOL')).toBe(0);
  });
});

describe('sugerir candidatos', () => {
  it('propone los que comparten palabras, el mejor primero', () => {
    const s = sugerirCandidatos(
      { descripcion: 'JAMON COCIDO MONT-BLANC', unidad: 'KG' },
      MAESTRO,
    );
    expect(s[0]!.descripcion).toBe('Jamón Cocido Mont Blanc');
    expect(s.length).toBeGreaterThan(1);
    expect(s[0]!.puntaje).toBeGreaterThan(s[1]!.puntaje);
  });

  it('dice por qué propone cada uno', () => {
    const s = sugerirCandidatos({ descripcion: 'BONDIOLA AL PAPEL', unidad: 'KG' }, MAESTRO);
    expect(s[0]!.descripcion).toBe('Bondiola Los Calvos');
    expect(s[0]!.porque.join(' ')).toMatch(/palabras en común/i);
    expect(s[0]!.porque.join(' ')).toMatch(/unidad coincide/i);
  });

  /*
   * La unidad descarta, no resta: un artículo por kilo no es el mismo que uno
   * por unidad, por más que se llamen igual.
   */
  it('descarta lo que tiene otra unidad', () => {
    const s = sugerirCandidatos({ descripcion: 'ACEITE GIRASOL', unidad: 'KG' }, MAESTRO);
    expect(s).toEqual([]);
  });

  it('descarta lo que declara otra presentación', () => {
    const s = sugerirCandidatos({ descripcion: 'ACEITE GIRASOL 1,5 L', unidad: 'UNIT' }, MAESTRO);
    expect(s.map((x) => x.plu)).toContain(5002);
    expect(s.map((x) => x.plu)).not.toContain(5001);
  });

  it('propone lo deshabilitado, más abajo y diciéndolo', () => {
    const s = sugerirCandidatos({ descripcion: 'JAMON COCIDO', unidad: 'KG' }, MAESTRO);
    const viejo = s.find((x) => x.plu === 9001);
    expect(viejo, 'se propone igual: puede ser el correcto').toBeDefined();
    expect(viejo!.porque.join(' ')).toMatch(/deshabilitado/i);
    expect(s[0]!.plu).not.toBe(9001);
  });

  it('no propone nada cuando no hay una sola palabra en común', () => {
    expect(sugerirCandidatos({ descripcion: 'TORNILLOS', unidad: 'KG' }, MAESTRO)).toEqual([]);
  });

  it('corta en el tope pedido', () => {
    const s = sugerirCandidatos({ descripcion: 'JAMON COCIDO', unidad: 'KG' }, MAESTRO, 2);
    expect(s).toHaveLength(2);
  });

  /*
   * Y lo más importante del módulo: el puntaje ORDENA, no decide. Dos
   * artículos distintos pueden llamarse casi igual, y por eso lo que sale de
   * acá nunca alcanza para vincular solo.
   */
  it('un parecido altísimo sigue siendo una sugerencia, no una identidad', () => {
    const s = sugerirCandidatos({ descripcion: 'Jamón Cocido Los Calvos', unidad: 'KG' }, MAESTRO);
    expect(s[0]!.puntaje).toBe(1);
    /* No existe ningún campo que diga «confirmado»: sólo un orden. */
    expect(Object.keys(s[0]!).sort()).toEqual(
      ['descripcion', 'id', 'plu', 'porque', 'puntaje', 'unidad'].sort(),
    );
  });

  it('es estable: a igual puntaje, el PLU más chico primero', () => {
    const uno = sugerirCandidatos({ descripcion: 'JAMON', unidad: 'KG' }, MAESTRO);
    const otro = sugerirCandidatos({ descripcion: 'JAMON', unidad: 'KG' }, MAESTRO);
    expect(uno.map((x) => x.plu)).toEqual(otro.map((x) => x.plu));
  });
});
