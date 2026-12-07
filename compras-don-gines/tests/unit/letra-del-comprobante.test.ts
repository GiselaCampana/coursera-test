import { describe, expect, it } from 'vitest';
import {
  exigeLetra,
  faltaLaLetra,
  motivoDeLetraFaltante,
  normalizarLetra,
} from '@/lib/domain/letra-del-comprobante';

/**
 * La letra del comprobante.
 *
 * Existe porque el camino estaba abierto: `Document.letter` es nulable, la
 * confirmación no la exigía y la pantalla mandaba `letra || null`. Una factura
 * se podía confirmar sin letra, quedar bien en Compras y trabarse en
 * Contabilidad —sin crédito fiscal, sin costo y sin poder confirmarse— a
 * kilómetros de donde se cometió el error.
 */

describe('qué comprobantes llevan letra', () => {
  it('la factura y la nota de crédito sí: son fiscales y generan asiento', () => {
    expect(exigeLetra('FACTURA')).toBe(true);
    expect(exigeLetra('NOTA_CREDITO')).toBe(true);
  });

  it('el remito no, y no es una excepción tolerada sino que no es fiscal', () => {
    /*
     * Un remito mueve mercadería y deja el dinero para la factura. Exigirle
     * letra sería mandar a inventar un dato que el papel no trae.
     */
    expect(exigeLetra('REMITO')).toBe(false);
    expect(faltaLaLetra('REMITO', null)).toBe(false);
    expect(faltaLaLetra('REMITO', '')).toBe(false);
  });

  it('un tipo desconocido no exige nada: no se frena lo que no se entiende', () => {
    expect(exigeLetra(null)).toBe(false);
    expect(exigeLetra('OTRA_COSA')).toBe(false);
  });
});

describe('cuándo falta', () => {
  it('falta cuando está vacía, en blanco o es sólo espacios', () => {
    for (const vacia of [null, undefined, '', '   ', '\t']) {
      expect(faltaLaLetra('FACTURA', vacia)).toBe(true);
    }
  });

  it('no falta cuando está, en cualquier caja', () => {
    expect(faltaLaLetra('FACTURA', 'A')).toBe(false);
    expect(faltaLaLetra('FACTURA', 'b')).toBe(false);
    expect(faltaLaLetra('FACTURA', ' M ')).toBe(false);
  });

  it('se controla que esté, no cuál es', () => {
    /*
     * Rechazar una letra rara —una E de exportación— sería frenar un
     * comprobante válido por una lista nuestra que puede estar incompleta. Una
     * letra equivocada la corrige quien mira el papel; una ausente no la
     * corrige nadie, porque nadie se entera.
     */
    expect(faltaLaLetra('FACTURA', 'E')).toBe(false);
  });
});

describe('cómo se guarda', () => {
  it('sin espacios y en mayúscula', () => {
    expect(normalizarLetra(' a ')).toBe('A');
    expect(normalizarLetra('m')).toBe('M');
  });

  it('lo vacío se guarda como nulo, no como cadena vacía', () => {
    expect(normalizarLetra('')).toBeNull();
    expect(normalizarLetra('   ')).toBeNull();
    expect(normalizarLetra(null)).toBeNull();
  });
});

describe('qué se le dice a quien tiene el papel delante', () => {
  it('dice dónde está impresa y que el borrador no se pierde', () => {
    const m = motivoDeLetraFaltante('FACTURA');
    expect(m).toContain('al lado del número');
    expect(m).toContain('A, B, C o M');
    expect(m).toContain('borrador queda guardado');
  });

  it('nombra el comprobante que es', () => {
    expect(motivoDeLetraFaltante('NOTA_CREDITO')).toContain('La nota de crédito');
    expect(motivoDeLetraFaltante('FACTURA')).toContain('La factura');
  });
});
