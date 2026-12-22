import { describe, expect, it } from 'vitest';

import {
  clasificarCodigosDeProveedor,
  clasificarEanPropio,
  esEanVerificado,
} from '@/lib/domain/codigo-comercial';

/**
 * **Qué código identifica mercadería y qué código es el número de alguien.**
 *
 * De esta distinción depende si una coincidencia alcanza para vincular sola.
 * Un EAN lo asigna GS1, está impreso en el envase y es el mismo en todo el
 * mundo. «ART-00228» es la numeración de Errecalde y sirve adentro de
 * Errecalde.
 */
describe('reconocer un EAN de verdad', () => {
  it('acepta códigos reales de los largos que define GS1', () => {
    /* EAN-13, EAN-8, UPC-A y GTIN-14, con su dígito verificador correcto. */
    for (const codigo of [
      '7790001000019',
      '7790895000119',
      '96385074',
      '036000291452',
      '17790001000016',
    ]) {
      expect(esEanVerificado(codigo), codigo).toBe(true);
    }
  });

  it('rechaza un número al que le cambiaron un dígito', () => {
    /* El verificador existe para esto: un error de tipeo deja de pasar. */
    expect(esEanVerificado('7790001000019')).toBe(true);
    expect(esEanVerificado('7790001000018')).toBe(false);
    expect(esEanVerificado('7790001000029')).toBe(false);
  });

  it('rechaza la numeración interna de un proveedor', () => {
    for (const codigo of ['ART-00228', 'LC-0001', '4101', '1004', '00212356', 'A1B2C3']) {
      expect(esEanVerificado(codigo), codigo).toBe(false);
    }
  });

  it('rechaza largos que no son de GS1, aunque sean sólo dígitos', () => {
    for (const codigo of ['1', '123456', '1234567890', '123456789012345']) {
      expect(esEanVerificado(codigo), codigo).toBe(false);
    }
  });

  it('no se cae con nulo, vacío ni espacios', () => {
    expect(esEanVerificado(null)).toBe(false);
    expect(esEanVerificado(undefined)).toBe(false);
    expect(esEanVerificado('')).toBe(false);
    expect(esEanVerificado('   ')).toBe(false);
    expect(esEanVerificado(' 7790001000019 ')).toBe(true);
  });
});

describe('clasificar el código de barras de la ficha', () => {
  it('confirma: coincidir por este campo exige que los dos catálogos lo tengan', () => {
    expect(clasificarEanPropio('7790001000019')).toEqual({
      codigo: '7790001000019',
      origen: 'EAN_PROPIO',
      confirma: true,
    });
  });

  /*
   * Y confirma aunque no pase el verificador, porque lo que vale no es el
   * dígito sino que Compras y Caja hayan registrado el mismo código por
   * separado. Un EAN viejo o mal tipeado tendría que estar repetido igual de
   * los dos lados.
   */
  it('confirma aunque el número no sea un EAN válido', () => {
    const c = clasificarEanPropio('1004')!;
    expect(c.origen).toBe('EAN_PROPIO');
    expect(c.confirma).toBe(true);
  });

  it('sin código de barras no hay nada que clasificar', () => {
    expect(clasificarEanPropio(null)).toBeNull();
    expect(clasificarEanPropio('   ')).toBeNull();
  });
});

describe('clasificar los códigos de los proveedores', () => {
  /*
   * El caso que importa: muchos proveedores facturan con el EAN. Cuando lo
   * hacen, su «código» ES un código comercial y vale como prueba.
   */
  it('un proveedor que factura con el EAN aporta evidencia', () => {
    const [c] = clasificarCodigosDeProveedor([
      { proveedor: 'Los Calvos', codigo: '7790001000019' },
    ]);
    expect(c!.origen).toBe('EAN_DEL_PROVEEDOR');
    expect(c!.confirma).toBe(true);
    expect(c!.proveedor).toBe('Los Calvos');
  });

  it('la numeración interna de un proveedor NO confirma', () => {
    const [c] = clasificarCodigosDeProveedor([
      { proveedor: 'Errecalde', codigo: 'ART-00228' },
    ]);
    expect(c!.origen).toBe('NUMERO_DE_PROVEEDOR');
    expect(c!.confirma).toBe(false);
  });

  it('un número corto de proveedor tampoco confirma, por más que sea numérico', () => {
    const [c] = clasificarCodigosDeProveedor([{ proveedor: 'Jerona', codigo: '4101' }]);
    expect(c!.confirma).toBe(false);
  });

  it('clasifica cada código por separado y saltea los vacíos', () => {
    const cs = clasificarCodigosDeProveedor([
      { proveedor: 'A', codigo: '7790001000019' },
      { proveedor: 'B', codigo: 'XX-9' },
      { proveedor: 'C', codigo: '  ' },
    ]);
    expect(cs).toHaveLength(2);
    expect(cs.map((c) => c.confirma)).toEqual([true, false]);
  });

  it('sin códigos devuelve una lista vacía', () => {
    expect(clasificarCodigosDeProveedor(undefined)).toEqual([]);
    expect(clasificarCodigosDeProveedor([])).toEqual([]);
  });
});
