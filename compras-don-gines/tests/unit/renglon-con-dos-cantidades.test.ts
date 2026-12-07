import { describe, it, expect } from 'vitest';
import { parseItemsFromText, splitColumns } from '@/lib/ocr/text-parser';

/**
 * Dos cosas que hacían desaparecer renglones de una factura real.
 *
 * Los datos de acá son **sintéticos**. La factura que los destapó no entra al
 * repositorio ni como fixture, porque lleva nombre, CUIT, domicilio y saldo de
 * cuenta corriente de una persona. Lo que se conserva es la FORMA, que es lo
 * que rompía:
 *
 *   ART. | CANTIDAD | DESCRIPCIÓN | KGS. x CAJ. | TOTAL KILOS | PRECIO | IMPORTE
 *
 * 1. El OCR separa el signo del importe —«$ 64.210,00»— y ese «$» solo queda
 *    como una columna que no es ni texto ni número, y parte la serie de
 *    importes del final. El renglón se quedaba sin tres columnas numéricas
 *    contiguas y se descartaba **entero y en silencio**.
 *
 * 2. Hay DOS columnas de cantidad antes del precio. Tomando posiciones fijas
 *    salía «10 × 20», que no da el importe impreso. Un renglón de veinte kilos
 *    cargado como diez, con el importe correcto al lado, no lo caza ningún
 *    control de totales: el total cierra igual.
 */

describe('el signo de peso separado del importe', () => {
  it('no cuenta como columna', () => {
    expect(splitColumns('| ARTICULO DE PRUEBA x 5KG. 20 $3,210.50 $ 64,210.00')).toEqual([
      '|',
      'ARTICULO',
      'DE',
      'PRUEBA',
      'x',
      '5KG.',
      '20',
      '$3,210.50',
      '$64,210.00',
    ]);
  });

  it('y el renglón deja de desaparecer', () => {
    const items = parseItemsFromText('| ARTICULO DE PRUEBA x 5KG. 20 $3,210.50 $ 64,210.00');
    expect(items).toHaveLength(1);
    expect(items[0].quantity).toBe('20');
    expect(items[0].unitNetPrice).toBe('3210.5');
    expect(items[0].grossSubtotal).toBe('64210');
  });
});

describe('un renglón con dos columnas de cantidad', () => {
  /** código · cajas · descripción · kgs por caja · kilos totales · precio · importe */
  const RENGLON = 'AB1234 2 ARTICULO SINTETICO x 10 KG 10 20 $3,210.50 $ 64,210.00';

  it('elige las columnas cuyo producto da el importe impreso', () => {
    const items = parseItemsFromText(RENGLON);
    expect(items).toHaveLength(1);
    /*
     * 20 × 3.210,50 = 64.210,00. La otra combinación posible, 10 × 20, da 200:
     * tomar posiciones fijas cargaba diez kilos en vez de veinte.
     */
    expect(items[0].quantity).toBe('20');
    expect(items[0].unitNetPrice).toBe('3210.5');
    expect(items[0].grossSubtotal).toBe('64210');
  });

  it('la columna que sobra NO se lee como bonificación', () => {
    /*
     * La trampa del arreglo. Acá sobra «KGS. x CAJ.» = 10, y tomarla como
     * descuento sería inventar un 10 % que no existe y bajar el costo del
     * artículo. Una columna sobrante no es un descuento por el solo hecho de
     * sobrar: sólo lo es si quedó justo donde va, pegada al importe.
     */
    expect(parseItemsFromText(RENGLON)[0].discountPct).toBeNull();
  });

  it('pero la bonificación de verdad se sigue leyendo', () => {
    // Orden clásico: cantidad, precio, bonificación, importe. La cantidad por
    // el precio da el importe, y el 14 que sobra está pegado a él.
    const items = parseItemsFromText(
      'AB9999  ARTICULO CON BONIFICACION  10,000  1.000,00  14,00  10.000,00',
    );
    expect(items).toHaveLength(1);
    expect(items[0].quantity).toBe('10');
    expect(items[0].unitNetPrice).toBe('1000');
    expect(items[0].discountPct).toBe('0.14');
    expect(items[0].grossSubtotal).toBe('10000');
  });

  it('y el código de proveedor queda separado de la descripción', () => {
    const items = parseItemsFromText(RENGLON);
    expect(items[0].supplierCode).toBe('AB1234');
    expect(items[0].description).toContain('ARTICULO SINTETICO');
  });
});

describe('cuando ninguna pareja cierra, no se inventa ninguna', () => {
  it('deja la cantidad pendiente de revisar en vez de usar los kilos por caja', () => {
    /*
     * Es el caso del renglón al que el OCR se comió la columna de kilos
     * totales: con lo que quedó, ninguna pareja da el importe. La única columna
     * que sobrevivió vale lo mismo que la presentación impresa en la
     * descripción —«x 5KG.»—, así que es los kilos por caja, no la cantidad.
     *
     * La cantidad entonces NO se completa: queda en null, pendiente de que
     * alguien la lea del papel. Cargar los 5 kg por caja como si fueran los
     * kilos comprados es el error caro, porque el importe que va al lado es el
     * correcto y el total del comprobante cierra igual.
     */
    const items = parseItemsFromText('| ARTICULO DE PRUEBA x 5KG. 5 $3,210.50 $ 64,210.00');
    expect(items).toHaveLength(1);
    expect(items[0].quantity).toBeNull();
    expect(items[0].totalWeightKg).toBeNull();
    expect(items[0].kilosPorCaja).toBe('5');
    expect(items[0].unitNetPrice).toBe('3210.5');
    expect(items[0].grossSubtotal).toBe('64210');
  });

  it('y ofrece el peso calculado como sugerencia, nunca como cantidad', () => {
    /*
     * 64.210,00 ÷ 3.210,50 da 20 kg justos, y 20 kg son cuatro cajas de 5: dos
     * condiciones que se restringen entre sí. Alcanza para sugerir el peso,
     * no para darlo por leído.
     */
    const items = parseItemsFromText('| ARTICULO DE PRUEBA x 5KG. 5 $3,210.50 $ 64,210.00');
    expect(items[0].pesoSugeridoKg).toBe('20');
    expect(items[0].quantity).toBeNull();
  });

  it('sin presentación impresa en la descripción, no supone nada', () => {
    /*
     * Sin el «x 5KG.» no hay con qué distinguir una columna de kilos por caja
     * de una cantidad a secas, así que el renglón se lee como vino y la
     * contradicción queda a la vista: 5 × 3.210,50 no da 64.210,00.
     */
    const items = parseItemsFromText('| ARTICULO DE PRUEBA SIN ENVASE 5 $3,210.50 $ 64,210.00');
    expect(items).toHaveLength(1);
    expect(items[0].quantity).toBe('5');
    expect(items[0].kilosPorCaja).toBeNull();
    expect(items[0].pesoSugeridoKg).toBeNull();
    expect(Number(items[0].quantity) * Number(items[0].unitNetPrice)).not.toBeCloseTo(64210, 2);
  });

  it('el caso simple de siempre no cambia', () => {
    const items = parseItemsFromText('1002  ARTICULO SIMPLE  3  100,00  300,00');
    expect(items).toHaveLength(1);
    expect(items[0].quantity).toBe('3');
    expect(items[0].unitNetPrice).toBe('100');
    expect(items[0].grossSubtotal).toBe('300');
  });
});
