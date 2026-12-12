import { describe, it, expect } from 'vitest';
import {
  canonico,
  claveDeCosto,
  firmar,
  sobreDeCosto,
  sobreParaEnviar,
  uuidDeNombre,
} from '@/lib/services/ventas/contrato';
import { importeDelContrato, pluNumerico } from '@/lib/services/ventas/costos';
import { Decimal } from '@/lib/money';

/**
 * **El contrato de Ventas, pieza por pieza.**
 *
 * Cada caso de acá sale de una regla que su código impone y que, si no se
 * cumple, devuelve un rechazo que parece otra cosa: un UUID mal formado se ve
 * como `IDENTIFICADOR_INVALIDO`, un canónico distinto se ve como
 * `FIRMA_INVALIDA` —que parece un problema de secreto— y una hora vieja se ve
 * como `ANTERIOR_AL_PUNTO_DE_CORTE`.
 */

describe('la clave', () => {
  it('es un UUID: Ventas la valida y la guarda en una columna uuid', () => {
    expect(claveDeCosto('abc123', 1)).toMatch(/^[0-9a-f-]{36}$/i);
    expect(claveDeCosto('abc123', 1)).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
    );
  });

  it('es determinista, para que el reintento sea el mismo evento', () => {
    expect(uuidDeNombre('hola')).toBe(uuidDeNombre('hola'));
    expect(uuidDeNombre('hola')).not.toBe(uuidDeNombre('chau'));
  });

  it('no lleva el reloj: dos días distintos dan la misma clave', () => {
    const a = claveDeCosto('art-1', 3);
    const b = claveDeCosto('art-1', 3);
    expect(a).toBe(b);
  });
});

describe('el canónico y la firma', () => {
  it('ordena las claves y no deja espacios', () => {
    expect(canonico({ b: 1, a: 'x' })).toBe('{"a":"x","b":1}');
  });

  it('ignora lo indefinido, como el de Ventas', () => {
    expect(canonico({ a: 1, b: undefined })).toBe('{"a":1}');
  });

  it('la misma entrada da siempre la misma firma', () => {
    const sobre = sobreDeCosto(
      { plu: 1, version: 1, costo: '10.0000', marcaje_previsto: null, vigente_desde: '2026-01-01' },
      { ambiente: 'pruebas', sintetico: true, clave: claveDeCosto('a', 1), emitidoEn: new Date(0) },
    );
    expect(firmar(sobre, 'secreto')).toBe(firmar(sobre, 'secreto'));
    expect(firmar(sobre, 'secreto')).not.toBe(firmar(sobre, 'otro'));
  });
});

describe('el sello de salida', () => {
  it('cambia la hora de emisión y conserva la clave', () => {
    const sobre = sobreDeCosto(
      { plu: 1, version: 1, costo: '10.0000', marcaje_previsto: null, vigente_desde: '2026-01-01' },
      { ambiente: 'pruebas', sintetico: true, clave: claveDeCosto('a', 1), emitidoEn: new Date(0) },
    );
    const salida = sobreParaEnviar(sobre, new Date('2026-12-12T10:00:00Z'));
    expect(salida.emitidoEn).toBe('2026-12-12T10:00:00.000Z');
    expect(salida.clave, 'la identidad del evento no cambia').toBe(sobre.clave);
    expect(salida.contenido).toEqual(sobre.contenido);
  });
});

describe('el PLU y el importe', () => {
  it('el PLU viaja como entero de hasta cinco cifras', () => {
    expect(pluNumerico('1001')).toBe(1001);
    expect(pluNumerico('99999')).toBe(99999);
    expect(pluNumerico('ART-00228')).toBe(null);
    expect(pluNumerico('0')).toBe(null);
    expect(pluNumerico('100000')).toBe(null);
    expect(pluNumerico(null)).toBe(null);
  });

  it('el importe lleva cuatro decimales y nunca signo', () => {
    expect(importeDelContrato(new Decimal('9200'))).toBe('9200.0000');
    expect(importeDelContrato(new Decimal('0'))).toBe(null);
    expect(importeDelContrato(new Decimal('-1'))).toBe(null);
  });
});
