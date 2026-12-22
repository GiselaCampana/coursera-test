import { describe, expect, it } from 'vitest';

import {
  comoSeLeeLaPresentacion,
  compararPresentaciones,
  leerPresentacion,
} from '@/lib/domain/presentacion';

describe('leer la presentación de una descripción', () => {
  it('lee el contenido en volumen y en peso, con la medida llevada a una común', () => {
    expect(leerPresentacion('ACEITE GIRASOL 900 ML').contenido).toEqual({
      cantidad: 900,
      medida: 'VOLUMEN',
    });
    expect(leerPresentacion('GASEOSA COLA 2,25 L').contenido).toEqual({
      cantidad: 2250,
      medida: 'VOLUMEN',
    });
    expect(leerPresentacion('QUESO CREMOSO 1 KG').contenido).toEqual({
      cantidad: 1000,
      medida: 'PESO',
    });
    expect(leerPresentacion('YERBA 500 GR').contenido).toEqual({
      cantidad: 500,
      medida: 'PESO',
    });
  });

  it('toma el punto como decimal, que es como vienen las exportaciones', () => {
    expect(leerPresentacion('GASEOSA 2.25 LT').contenido).toEqual({
      cantidad: 2250,
      medida: 'VOLUMEN',
    });
  });

  it('no necesita el espacio entre el número y la medida', () => {
    expect(leerPresentacion('LECHE ENTERA 1L').contenido).toEqual({
      cantidad: 1000,
      medida: 'VOLUMEN',
    });
  });

  it('lee el bulto escrito con X o con POR', () => {
    expect(leerPresentacion('ACEITE GIRASOL CAJA X 12').bulto).toBe(12);
    expect(leerPresentacion('GASEOSA PACK X6').bulto).toBe(6);
    expect(leerPresentacion('AGUA BOLSA POR 24').bulto).toBe(24);
  });

  it('lee el bulto y el contenido a la vez', () => {
    const p = leerPresentacion('ACEITE GIRASOL 900 ML CAJA X 12');
    expect(p.contenido).toEqual({ cantidad: 900, medida: 'VOLUMEN' });
    expect(p.bulto).toBe(12);
  });

  /*
   * Lo importante del lector no es lo que reconoce: es lo que NO inventa. Una
   * descripción sin presentación declarada tiene que quedar vacía, porque
   * «vacío» es lo que después se informa como «no se sabe» en vez de como
   * «coincide».
   */
  it('no inventa presentación donde la descripción no dice nada', () => {
    for (const nombre of [
      'QUESO CREMOSO LA PAULINA',
      'ASADO DE TIRA',
      'ARTICULO 301',
      'POLLO ENTERO FRESCO',
      '',
    ]) {
      const p = leerPresentacion(nombre);
      expect(p.contenido, nombre).toBeNull();
      expect(p.bulto, nombre).toBeNull();
    }
  });

  it('no toma por medida una letra pegada a otra palabra', () => {
    /* «6G» de un modelo, «500GRAMOSDEALGO»: no son medidas. */
    expect(leerPresentacion('MODEM 4GX').contenido).toBeNull();
    expect(leerPresentacion('ARTICULO 500GRAMOSO').contenido).toBeNull();
  });

  it('no toma por bulto un número suelto', () => {
    expect(leerPresentacion('ARTICULO 12').bulto).toBeNull();
    expect(leerPresentacion('VINO MALBEC 2019').bulto).toBeNull();
  });

  it('se queda con el primer contenido cuando hay dos, y anota los dos', () => {
    const p = leerPresentacion('PACK 6 X 500 ML 3 L TOTAL');
    expect(p.contenido).toEqual({ cantidad: 500, medida: 'VOLUMEN' });
    expect(p.textoReconocido.length).toBeGreaterThan(1);
  });
});

describe('comparar dos presentaciones', () => {
  const p = leerPresentacion;

  it('son iguales cuando las dos declaran lo mismo', () => {
    expect(compararPresentaciones(p('ACEITE 900 ML'), p('ACEITE GIRASOL 900ML'))).toBe(
      'IGUAL',
    );
  });

  it('tolera el redondeo de las exportaciones: 0,9 L es 900 ML', () => {
    expect(compararPresentaciones(p('ACEITE 0,9 L'), p('ACEITE 900 ML'))).toBe('IGUAL');
  });

  it('son distintas cuando el contenido no coincide', () => {
    expect(compararPresentaciones(p('ACEITE 900 ML'), p('ACEITE 1,5 L'))).toBe(
      'DISTINTA',
    );
  });

  it('son distintas cuando una pesa y la otra mide volumen', () => {
    expect(compararPresentaciones(p('SALSA 500 G'), p('SALSA 500 ML'))).toBe('DISTINTA');
  });

  /*
   * El caso que justifica el módulo: mismo PLU, misma unidad, y un costo doce
   * veces más grande si se vincula solo.
   */
  it('son distintas cuando una viene en caja y la otra suelta', () => {
    expect(
      compararPresentaciones(p('ACEITE GIRASOL 900 ML CAJA X 12'), p('ACEITE GIRASOL 900 ML')),
    ).toBe('DISTINTA');
  });

  it('son distintas cuando los dos bultos difieren', () => {
    expect(compararPresentaciones(p('AGUA PACK X 6'), p('AGUA PACK X 12'))).toBe(
      'DISTINTA',
    );
  });

  it('no se sabe cuando una de las dos no declara nada', () => {
    expect(compararPresentaciones(p('QUESO CREMOSO 1 KG'), p('QUESO CREMOSO'))).toBe(
      'NO_SE_SABE',
    );
    expect(compararPresentaciones(p('ASADO DE TIRA'), p('ASADO DE TIRA'))).toBe(
      'NO_SE_SABE',
    );
  });

  /*
   * Y la razón de que «no se sabe» no bloquee: en alimentación casi nada
   * declara gramaje porque se vende por kilo. Si la falta de dato frenara la
   * vinculación, no se podría vincular nada.
   */
  it('no se sabe no es lo mismo que distinta', () => {
    expect(compararPresentaciones(p('PECETO'), p('PECETO FRESCO'))).not.toBe('DISTINTA');
  });
});

describe('cómo se lee la presentación en pantalla', () => {
  it('dice el bulto y el contenido en la medida que la gente usa', () => {
    expect(comoSeLeeLaPresentacion(leerPresentacion('ACEITE 900 ML CAJA X 12'))).toBe(
      'bulto de 12 · 900 ml',
    );
    expect(comoSeLeeLaPresentacion(leerPresentacion('QUESO 1 KG'))).toBe('1 kg');
    expect(comoSeLeeLaPresentacion(leerPresentacion('GASEOSA 2,25 L'))).toBe('2,25 l');
    expect(comoSeLeeLaPresentacion(leerPresentacion('YERBA 500 G'))).toBe('500 g');
  });

  it('no dice nada cuando no hay nada declarado', () => {
    expect(comoSeLeeLaPresentacion(leerPresentacion('ASADO DE TIRA'))).toBeNull();
  });
});
