import { describe, it, expect } from 'vitest';
import { parseItemsFromText, splitColumns } from '@/lib/ocr/text-parser';

/**
 * Un código de artículo que empieza como una palabra del encabezado.
 *
 * El filtro que descarta los encabezados y el pie —«COD», «DESCRIPCIÓN»,
 * «TOTAL», «NETO»…— comparaba por **prefijo**, así que se comía cualquier
 * renglón cuyo código de proveedor empezara igual. Y «ART» es el prefijo más
 * natural para un código de artículo: en este mismo negocio hay proveedores que
 * facturan `ART-00228`.
 *
 * Lo grave era el silencio. El renglón no quedaba marcado para revisión ni
 * dejaba una advertencia: el comprobante se cargaba con menos renglones de los
 * que tiene, y lo único que lo delataba era que el neto no cerraba, varios pasos
 * después y sin decir por qué. Un renglón que falta es más difícil de notar que
 * uno mal leído.
 *
 * Verificado rompiéndolo: volviendo el filtro a comparar por prefijo, la
 * primera prueba de este archivo falla y ninguna otra se entera.
 */
const RENGLON = (codigo: string) =>
  `${codigo}  QUESO SARDO BLOQUE  12,500  8.450,00  105.625,00`;

describe('un renglón cuyo código empieza como una palabra del encabezado', () => {
  it('se lee igual que cualquier otro', () => {
    const conArt = parseItemsFromText(RENGLON('ART-001'));
    const neutro = parseItemsFromText(RENGLON('XYZ-001'));

    expect(conArt).toHaveLength(1);
    expect(neutro).toHaveLength(1);
    /*
     * Los números tienen que ser los mismos: el código no puede cambiar lo que
     * dice el renglón. La descripción sí difiere, porque lleva el código
     * adentro —ninguno de los dos encaja en el patrón de «código de
     * proveedor»—, así que se compara lo que sigue al código.
     */
    expect(conArt[0].description).toBe('ART-001 QUESO SARDO BLOQUE');
    expect(neutro[0].description).toBe('XYZ-001 QUESO SARDO BLOQUE');
    expect(conArt[0].quantity).toBe(neutro[0].quantity);
    expect(conArt[0].unitNetPrice).toBe(neutro[0].unitNetPrice);
    expect(conArt[0].grossSubtotal).toBe(neutro[0].grossSubtotal);
    expect(conArt[0].quantity).toBe('12.5');
    expect(conArt[0].grossSubtotal).toBe('105625');
  });

  it('y los demás prefijos del filtro tampoco se comen su renglón', () => {
    /*
     * Cada una de estas palabras estaba en el filtro, y cada una es un prefijo
     * plausible de un código: COD-, PESO-, TOTAL-, NETO-, DET-…
     */
    for (const codigo of ['COD-5', 'PESO-12', 'TOTAL-3', 'NETO-9', 'DETALLE-1', 'IMPORTE-2']) {
      expect(parseItemsFromText(RENGLON(codigo)), `código ${codigo}`).toHaveLength(1);
    }
  });

  it('pero el encabezado y el pie siguen descartados', () => {
    /*
     * La contraparte, y es la que hace que el arreglo no sea un agujero: la
     * palabra sola —seguida de espacio, de dos puntos o del fin de línea— sigue
     * marcando una línea que no es un renglón. Si esto se rompiera, el total y
     * el neto entrarían a la tabla como si fueran mercadería.
     */
    const noSonRenglones = [
      'COD  DESCRIPCION  CANT  UNIT  NETO',
      'TOTAL  213.768,63  0,00  0,00',
      'NETO GRAVADO  174.505,00  0,00  0,00',
      'SUBTOTAL  100.000,00  1,00  100.000,00',
      'IVA 21%  36.646,05  1,00  36.646,05',
      'PERCEPCION IIBB CABA  2.617,58  1,00  2.617,58',
      'DESCUENTO  10,00  1,00  10,00',
      'BONIFICACION  5,00  1,00  5,00',
      'PESO  12,500  1,00  12,500',
      'TOTAL: 213.768,63  1,00  1,00',
    ];
    for (const linea of noSonRenglones) {
      expect(parseItemsFromText(linea), `no es renglón: ${linea}`).toHaveLength(0);
    }
  });

  it('el corte en columnas no cambió', () => {
    // El arreglo es del filtro, no del separador: esto queda como estaba.
    expect(splitColumns(RENGLON('ART-001'))).toEqual([
      'ART-001',
      'QUESO SARDO BLOQUE',
      '12,500',
      '8.450,00',
      '105.625,00',
    ]);
  });
});
