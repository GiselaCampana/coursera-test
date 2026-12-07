import { describe, expect, it } from 'vitest';
import { parseItemsFromText, parseSummaryFromText } from '@/lib/ocr/text-parser';
import { LOS_CALVOS_TEXT } from '../fixtures/los-calvos';

/*
 * Prueba de aceptación: cajas, kilos por caja, kilos totales y el TOTAL del pie.
 *
 * Los números de acá son inventados. Mantienen la FORMA del comprobante que
 * falló —dos renglones de 20 kg, uno en cajas de 5 y otro en cajas de 10, y un
 * pie con el total en un cuadro arriba de un «Saldo Actual»— y ninguno de sus
 * valores: ni el proveedor, ni el CUIT, ni los importes, ni el saldo de la
 * cuenta corriente entran al repositorio.
 *
 * Qué se defiende acá, en una línea: lo que se compró son los KILOS TOTALES.
 * Las cajas son el envase y los kilos por caja son la presentación. Cargar los
 * kilos por caja como cantidad es el error caro, porque el importe que va al
 * lado es el correcto y el total del comprobante cierra igual: no lo caza
 * ningún control de sumas y el costo por kilo queda multiplicado en el
 * historial de precios.
 */

/** Cuatro cajas de 5 kg: 20 kg. 20 × 1.111,10 = 22.222,00. */
const RENGLON_CAJAS_DE_5 = 'AB0101 4 PRODUCTO SINTETICO UNO x 5KG. 5 20 $1,111.10 $ 22,222.00';
/** Dos cajas de 10 kg: 20 kg. 20 × 2.222,20 = 44.444,00. */
const RENGLON_CAJAS_DE_10 = 'AB0202 2 PRODUCTO SINTETICO DOS x 10 KG 10 20 $ 2,222.20 $ 44,444.00';

describe('los dos renglones aparecen con sus 20 kg', () => {
  it('toma los kilos totales como cantidad, no los kilos por caja', () => {
    const items = parseItemsFromText(`${RENGLON_CAJAS_DE_5}\n${RENGLON_CAJAS_DE_10}`);
    expect(items).toHaveLength(2);

    expect(items[0].supplierCode).toBe('AB0101');
    expect(items[0].quantity).toBe('20');
    expect(items[0].totalWeightKg).toBe('20');
    expect(items[0].kilosPorCaja).toBe('5');
    expect(items[0].pieceCount).toBe(4);
    expect(items[0].unitNetPrice).toBe('1111.1');
    expect(items[0].grossSubtotal).toBe('22222');

    expect(items[1].supplierCode).toBe('AB0202');
    expect(items[1].quantity).toBe('20');
    expect(items[1].totalWeightKg).toBe('20');
    expect(items[1].kilosPorCaja).toBe('10');
    expect(items[1].pieceCount).toBe(2);
    expect(items[1].unitNetPrice).toBe('2222.2');
    expect(items[1].grossSubtotal).toBe('44444');
  });

  it('con los dos verificados, no hay nada que sugerir', () => {
    const items = parseItemsFromText(`${RENGLON_CAJAS_DE_5}\n${RENGLON_CAJAS_DE_10}`);
    expect(items[0].pesoSugeridoKg).toBeNull();
    expect(items[1].pesoSugeridoKg).toBeNull();
  });

  it('cantidad × precio da el importe impreso en los dos', () => {
    // La comprobación que hace que esto no sea una suposición.
    for (const item of parseItemsFromText(`${RENGLON_CAJAS_DE_5}\n${RENGLON_CAJAS_DE_10}`)) {
      expect(Number(item.quantity) * Number(item.unitNetPrice)).toBeCloseTo(
        Number(item.grossSubtotal),
        2,
      );
    }
  });

  it('el borde de la tabla no se come el renglón ni se vuelve el importe', () => {
    /*
     * Al recortar la zona de artículos entra la línea del marco, y el lector la
     * devuelve como un carácter suelto al final: «y» en un renglón, «1» en el
     * otro. El primero hacía desaparecer el renglón entero; el segundo pasaba a
     * ser el importe, y el renglón quedaba en $ 1 con una bonificación
     * inventada de miles por ciento.
     */
    const items = parseItemsFromText(
      `${RENGLON_CAJAS_DE_5} 1\n${RENGLON_CAJAS_DE_10} y`,
    );
    expect(items).toHaveLength(2);
    expect(items.map((i) => i.quantity)).toEqual(['20', '20']);
    expect(items.map((i) => i.grossSubtotal)).toEqual(['22222', '44444']);
    expect(items.map((i) => i.discountPct)).toEqual([null, null]);
  });
});

describe('cuando falta el total de kilos, la cantidad queda pendiente', () => {
  it('no se usan los kilos por caja como cantidad comprada', () => {
    // Sin la columna de kilos totales: quedan kilos por caja, precio e importe.
    const items = parseItemsFromText('AB0101 4 PRODUCTO SINTETICO UNO x 5KG. 5 $1,111.10 $ 22,222.00');
    expect(items).toHaveLength(1);
    expect(items[0].quantity).toBeNull();
    expect(items[0].totalWeightKg).toBeNull();
    // Y los 5 kg por caja quedan guardados donde corresponde, aparte.
    expect(items[0].kilosPorCaja).toBe('5');
  });

  it('el peso calculable se ofrece como sugerencia para confirmar', () => {
    const items = parseItemsFromText('AB0101 4 PRODUCTO SINTETICO UNO x 5KG. 5 $1,111.10 $ 22,222.00');
    // 22.222,00 ÷ 1.111,10 = 20 kg, que son 4 cajas justas de 5 kg.
    expect(items[0].pesoSugeridoKg).toBe('20');
    expect(items[0].pieceCount).toBe(4);
    // La sugerencia NO ocupa el lugar de la cantidad.
    expect(items[0].quantity).toBeNull();
  });

  it('también cuando la columna se leyó mal, no cuando falta', () => {
    /*
     * El caso del recorte real: «20» salió «2». La pareja no cierra —2 ×
     * 2.222,20 no da 44.444,00— y la columna que coincide con la presentación
     * son los 10 kg por caja. Antes de esto el renglón se cargaba con 10 kg.
     */
    const items = parseItemsFromText('AB0202 2 PRODUCTO SINTETICO DOS x 10 KG 10 2 $ 2,222.20 $ 44,444.00');
    expect(items).toHaveLength(1);
    expect(items[0].quantity).toBeNull();
    expect(items[0].kilosPorCaja).toBe('10');
    expect(items[0].pesoSugeridoKg).toBe('20');
    expect(items[0].unitNetPrice).toBe('2222.2');
    expect(items[0].grossSubtotal).toBe('44444');
  });

  it('si el peso no da un número entero de cajas, no se sugiere nada', () => {
    /*
     * 33.333,00 ÷ 1.111,10 = 30,0 kg, que no son cajas enteras de 7. Sin las
     * dos cuentas cerrando, no hay sugerencia: una estimación a medias es peor
     * que ninguna, porque invita a confirmarla sin mirar.
     */
    const items = parseItemsFromText('AB0303 4 PRODUCTO SINTETICO TRES x 7KG. 7 $1,111.10 $ 33,333.00');
    expect(items).toHaveLength(1);
    expect(items[0].quantity).toBeNull();
    expect(items[0].pesoSugeridoKg).toBeNull();
  });
});

describe('el TOTAL del comprobante, sin confundirlo con el Saldo Actual', () => {
  /*
   * El pie de este comprobante es un cuadro: la etiqueta TOTAL queda sola en
   * una línea y los importes aparecen dos líneas más abajo. Y justo debajo está
   * el saldo de la cuenta corriente, que es un número mucho más grande y NO es
   * el total de esta factura.
   *
   * 66.666,00 + 0,00 + 6.999,93 + 3.999,96 = 77.665,89.
   */
  const PIE = [
    'TOTAL',
    'NETO | I.V.A. Resp. insc. % PERCEPCION |. BRUTOS.',
    '$ 66,666.00 $ 0.00 | $ 6,999.93 3,999.96 CABA $ 77,665.89',
    '000000000000',
    'Saldo Actual: $ 999,999.99 N? 123456789012345 Vto. 15/12/2029',
  ].join('\n');

  it('toma el total del cuadro, que cierra contra sus propias columnas', () => {
    expect(parseSummaryFromText(PIE).total).toBe('77665.89');
  });

  it('no toma el Saldo Actual', () => {
    const summary = parseSummaryFromText(PIE);
    expect(summary.total).not.toBe('999999.99');
  });

  it('si el cuadro no cierra, el total queda pendiente de revisar', () => {
    /*
     * Preferimos que falte a que esté mal. Un total inventado se arrastra hasta
     * la cuenta corriente del proveedor; uno que falta se ve en la pantalla de
     * revisión.
     */
    const roto = [
      'TOTAL',
      'NETO | I.V.A. Resp. insc. % PERCEPCION |. BRUTOS.',
      '$ 66,666.00 $ 0.00 | $ 6,999.93 3,999.96 CABA $ 88,888.88',
    ].join('\n');
    expect(parseSummaryFromText(roto).total).toBeNull();
  });

  it('cuando la etiqueta viene con su valor al lado, no cambia nada', () => {
    expect(parseSummaryFromText('TOTAL: 77.665,89').total).toBe('77665.89');
  });

  it('lo toma aunque la etiqueta no haya entrado en el recorte', () => {
    /*
     * Es lo que pasa de verdad: el recorte del pie que hace el lector arranca
     * por debajo de la fila de encabezados, así que la palabra TOTAL no está en
     * el texto. La fila de importes sí, y cierra contra sí misma.
     */
    const recorte = [
      '[     NETO    |   ABASTO   1Y.A. Resp. Insc.   %  |  PERCEPCION |. BRUTOS —_',
      '| $ 66,666.00 |  $ 0.00    $ 6,999.93  |  3,999.96 CABA  )  $ 77,665.89  |',
      '000000000000',
    ].join('\n');
    expect(parseSummaryFromText(recorte).total).toBe('77665.89');
  });

  it('una fila de ceros no es un total', () => {
    /*
     * Esta factura trae un cuadro de tasas por kilo vacío: «$ 0 0 0 0». Cierra
     * perfecto —cero más cero es cero— y no dice nada.
     */
    expect(parseSummaryFromText('A | CAB. | TASAxKILO | CANT-KI\n$ 0 0 0 0').total).toBeNull();
  });

  it('tres números que cierran no alcanzan', () => {
    /*
     * Con tres, «a b a+b» es cualquier renglón de artículo: 2 unidades a $ 3
     * son $ 5 para esta cuenta. Se piden cuatro.
     */
    expect(parseSummaryFromText('ALGO $ 2,00 $ 3,00 $ 5,00').total).toBeNull();
  });

  it('si el último no es el mayor de la fila, no es el total', () => {
    expect(
      parseSummaryFromText('$ 77,665.89 $ 0.00 $ 6,999.93 $ 3,999.96 $ 66,666.00').total,
    ).toBeNull();
  });

  it('un pie que sólo trae el saldo no deja ningún total', () => {
    const soloSaldo = 'Saldo Actual: $ 999,999.99 N? 123456789012345 Vto. 15/12/2029';
    expect(parseSummaryFromText(soloSaldo).total).toBeNull();
  });
});

describe('Los Calvos sigue leyendo su bonificación', () => {
  /*
   * La factura que ya se leía bien. Está acá porque el cambio de arriba toca el
   * mismo código: en Los Calvos la columna que sobra SÍ es la bonificación
   * —queda pegada al importe— y tiene que seguir saliendo. En la factura con
   * dos columnas de cantidad la que sobra son los kilos por caja, y leerla como
   * bonificación sería inventar un descuento.
   */
  it('los nueve renglones salen con su 14 %', () => {
    const items = parseItemsFromText(LOS_CALVOS_TEXT);
    expect(items).toHaveLength(9);
    for (const item of items) {
      // parseRate normaliza el «14,00» impreso a la fracción con la que
      // después se hace la cuenta.
      expect(item.discountPct).toBe('0.14');
    }
  });

  it('cantidad y precio quedan en su lugar, y cierran contra el importe', () => {
    const items = parseItemsFromText(LOS_CALVOS_TEXT);
    expect(items[0].quantity).toBe('16.1');
    expect(items[0].unitNetPrice).toBe('16037');
    expect(items[0].grossSubtotal).toBe('258195.7');
    for (const item of items) {
      expect(Number(item.quantity) * Number(item.unitNetPrice)).toBeCloseTo(
        Number(item.grossSubtotal),
        1,
      );
    }
  });

  it('y no se le inventan cajas ni kilos por caja', () => {
    for (const item of parseItemsFromText(LOS_CALVOS_TEXT)) {
      expect(item.kilosPorCaja).toBeNull();
      expect(item.pieceCount).toBeNull();
      expect(item.pesoSugeridoKg).toBeNull();
    }
  });
});

describe('del mismo cuadro sale el neto, que es lo que vuelve usable la lectura', () => {
  /*
   * Sin el neto impreso no hay con qué contrastar la suma de los renglones, y
   * ése es el único control de calidad de la lectura que no depende de contar
   * líneas en la foto. En esta factura el detector cuenta diez filas donde hay
   * dos, así que el conteo rechaza el comprobante; lo único que puede
   * desmentirlo es la aritmética del pie.
   */
  const RECORTE = [
    '[     NETO    |   ABASTO   1Y.A. Resp. Insc.   %  |  PERCEPCION |. BRUTOS —_',
    '| $ 66,666.00 |  $ 0.00    $ 6,999.93  |  3,999.96 CABA  )  $ 77,665.89  |',
  ].join('\n');

  it('el neto es la primera columna de la fila que cierra', () => {
    expect(parseSummaryFromText(RECORTE).netTotal).toBe('66666');
  });

  it('y el total sigue siendo la última', () => {
    expect(parseSummaryFromText(RECORTE).total).toBe('77665.89');
  });

  it('una etiqueta de neto a la vista le gana al cuadro', () => {
    const conEtiqueta = `Neto Gravado: 11.111,00\n${RECORTE}`;
    expect(parseSummaryFromText(conEtiqueta).netTotal).toBe('11111');
  });

  it('si la fila no cierra, no se toma ni el total ni el neto', () => {
    const roto = '| $ 66,666.00 |  $ 0.00    $ 6,999.93  |  3,999.96 CABA  )  $ 88,888.88  |';
    const s = parseSummaryFromText(roto);
    expect(s.total).toBeNull();
    expect(s.netTotal).toBeNull();
  });
});
