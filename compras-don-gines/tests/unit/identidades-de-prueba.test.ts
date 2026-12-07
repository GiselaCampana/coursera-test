import { describe, expect, it } from 'vitest';
import {
  SINTETICAS,
  cuitEsEstructuralmenteValido,
  digitoVerificadorDeCuit,
  identidadDeProveedor,
  seUsanIdentidadesSinteticas,
} from '../fixtures/identidades-de-prueba';

/**
 * La garantía que sostiene al servicio de homologación: cuando se piden
 * identidades sintéticas, ninguna puede pertenecer a una empresa real.
 *
 * No alcanza con haber elegido bien los números una vez. Si alguien los cambia
 * por otros «más realistas» —que es la tentación natural en un fixture— la
 * garantía se pierde en silencio y recién se nota cuando un CUIT ajeno ya viajó
 * a Contabilidad. Por eso está acá y no en un comentario.
 */
describe('identidades de proveedor para los entornos hospedados', () => {
  it('el algoritmo del dígito verificador es el de AFIP', () => {
    // Dos CUIT que están en el sembrado y son estructuralmente válidos.
    expect(digitoVerificadorDeCuit('30-71780890-4')).toBe(4);
    expect(digitoVerificadorDeCuit('30-71951960-8')).toBe(8);
    expect(cuitEsEstructuralmenteValido('30-71780890-4')).toBe(true);

    // Y uno que no lo es.
    expect(cuitEsEstructuralmenteValido('30-61234567-9')).toBe(false);

    // Lo que no es un CUIT no tiene dígito.
    expect(digitoVerificadorDeCuit('30-6123456')).toBeNull();
  });

  it('NINGUNA identidad sintética lleva un CUIT estructuralmente válido', () => {
    const valores = Object.values(SINTETICAS);
    expect(valores.length).toBeGreaterThan(0);

    for (const identidad of valores) {
      expect(
        cuitEsEstructuralmenteValido(identidad.cuit),
        `${identidad.legalName} (${identidad.cuit}) tiene el dígito verificador correcto, ` +
          'así que podría ser el CUIT de una empresa real. Las identidades sintéticas ' +
          'tienen que ser imposibles a propósito.',
      ).toBe(false);
    }
  });

  it('las identidades sintéticas no repiten CUIT entre sí', () => {
    const cuits = Object.values(SINTETICAS).map((i) => i.cuit);
    expect(new Set(cuits).size).toBe(cuits.length);
  });

  it('por omisión devuelve las identidades de siempre', () => {
    expect(seUsanIdentidadesSinteticas()).toBe(false);
    expect(identidadDeProveedor('dos').legalName).toBe('Distribución Errecalde S.A.');
  });

  it('con la variable encendida devuelve las sintéticas, para las tres claves', () => {
    const previo = process.env.SEMBRAR_IDENTIDADES_SINTETICAS;
    process.env.SEMBRAR_IDENTIDADES_SINTETICAS = '1';
    try {
      expect(seUsanIdentidadesSinteticas()).toBe(true);
      for (const clave of ['uno', 'dos', 'ezra'] as const) {
        expect(identidadDeProveedor(clave)).toEqual(SINTETICAS[clave]);
      }
    } finally {
      if (previo === undefined) delete process.env.SEMBRAR_IDENTIDADES_SINTETICAS;
      else process.env.SEMBRAR_IDENTIDADES_SINTETICAS = previo;
    }
  });

  it('cualquier otro valor de la variable no alcanza para encenderla', () => {
    const previo = process.env.SEMBRAR_IDENTIDADES_SINTETICAS;
    try {
      for (const valor of ['', '0', 'true', 'si']) {
        process.env.SEMBRAR_IDENTIDADES_SINTETICAS = valor;
        expect(seUsanIdentidadesSinteticas(), `valor ${JSON.stringify(valor)}`).toBe(false);
      }
    } finally {
      if (previo === undefined) delete process.env.SEMBRAR_IDENTIDADES_SINTETICAS;
      else process.env.SEMBRAR_IDENTIDADES_SINTETICAS = previo;
    }
  });
});
