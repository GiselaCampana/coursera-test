import { describe, it, expect } from 'vitest';
import { Decimal, formatARS, roundingTolerance } from '@/lib/money';
import { costItems, type RawItem } from '@/lib/domain/costing';
import { validateDocument, type PrintedSummary } from '@/lib/domain/validation';

/**
 * Qué se acepta sin preguntar y qué tiene que mirar una persona.
 *
 * Son dos agujeros de la misma forma, y por eso están probados juntos:
 *
 *  - un renglón cuyo importe nadie pudo leer entra valiendo **cero**, porque el
 *    dominio resuelve el bruto como cantidad × precio y los dos son cero;
 *  - la diferencia que eso produce contra el neto impreso se comparaba contra
 *    el **0,5 % del total**, así que en una factura grande no se veía.
 *
 * Juntos hacen que una compra se confirme con mercadería entrando a costo cero
 * sin que ningún control se encienda. El daño no aparece en el comprobante:
 * aparece en el costo promedio del artículo, y de ahí en el precio de venta de
 * la semana siguiente, que es la clase de error que nadie rastrea hasta su
 * causa.
 */

function costear(renglones: Partial<RawItem>[], printed: PrintedSummary) {
  const items: RawItem[] = renglones.map((r, i) => ({
    lineNumber: i + 1,
    description: `ARTICULO ${i + 1}`,
    quantity: '1',
    unit: 'UNIT' as const,
    unitNetPrice: '0',
    ...r,
  }));
  const costeados = costItems(items, {
    netTotal: printed.netTotal ?? '0',
    ivaTotal: printed.ivaTotal ?? '0',
    perceptionsTotal: printed.perceptionsTotal ?? '0',
  });
  return { costeados, informe: validateDocument({ items: costeados, printed, attempts: 1 }) };
}

/** Un renglón normal, que cierra solo. */
function renglon(numero: number, cantidad: string, precio: string): Partial<RawItem> {
  return {
    lineNumber: numero,
    description: `ARTICULO ${numero}`,
    quantity: cantidad,
    unitNetPrice: precio,
    grossSubtotal: new Decimal(cantidad).times(precio).toFixed(2),
  };
}

describe('el importe ilegible de un renglón', () => {
  it('se convierte en cero en el dominio, que es donde empieza el problema', () => {
    /*
     * No es una hipótesis: es lo que hace `resolveItemAmounts`. Sin importe
     * impreso, sin precio y sin cantidad, el bruto sale de multiplicar dos
     * ceros y el neto sale del bruto. Queda escrito acá porque es la pieza de
     * la que depende todo lo demás de este archivo: si algún día cambia, lo que
     * hay que revisar es esta prueba y no las otras.
     */
    const { costeados } = costear(
      [{ quantity: null, unitNetPrice: null, grossSubtotal: null, netAmount: null }],
      { netTotal: '0', ivaTotal: '0', perceptionsTotal: '0', total: '0' },
    );
    expect(costeados[0].netAmount.toFixed(2)).toBe('0.00');
    expect(costeados[0].unitCost.toFixed(2)).toBe('0.00');
  });

  it('frena la compra aunque el total cierre', () => {
    /*
     * El caso que importa, y está armado para que ningún control de totales
     * tenga nada que decir: diez renglones de mil pesos y uno sin importe, con
     * el neto impreso leído del pie **sin** ese renglón. La suma del detalle
     * cierra exacta contra el papel. Lo único que delata al renglón es mirarlo
     * a él.
     */
    const renglones = [
      ...Array.from({ length: 10 }, (_, i) => renglon(i + 1, '1', '1000')),
      {
        lineNumber: 11,
        description: 'ARTICULO 11',
        quantity: null,
        unitNetPrice: null,
        grossSubtotal: null,
      },
    ];
    const printed = {
      netTotal: '10000.00',
      ivaTotal: '2100.00',
      perceptionsTotal: '0',
      total: '12100.00',
    };

    const { informe } = costear(renglones, printed);

    expect(informe.checks.find((c) => c.code === 'ART_NETO')?.severity).toBe('OK');

    const pendiente = informe.checks.find((c) => c.code === 'ART_IMPORTE_PENDIENTE');
    expect(pendiente?.severity).toBe('ERROR');
    expect(pendiente?.message, 'tiene que decir cuál es para poder corregirlo').toMatch(/renglón 11/);
    expect(informe.canSave, 'con un importe pendiente no se puede confirmar').toBe(false);
  });

  it('conserva el cero cuando el comprobante dice que es sin cargo', () => {
    const { informe } = costear(
      [
        renglon(1, '1', '1000'),
        {
          lineNumber: 2,
          description: 'QUESO LS CREMON - MUESTRA SIN CARGO',
          quantity: '1',
          unitNetPrice: '0',
          grossSubtotal: '0.00',
        },
      ],
      { netTotal: '1000.00', ivaTotal: '210.00', perceptionsTotal: '0', total: '1210.00' },
    );

    expect(informe.checks.find((c) => c.code === 'ART_IMPORTE_PENDIENTE')).toBeFalsy();
    expect(informe.errorCount).toBe(0);
    expect(informe.canSave).toBe(true);
  });

  it('también conserva el cero de un renglón bonificado al cien por ciento', () => {
    const { informe } = costear(
      [
        renglon(1, '1', '1000'),
        {
          lineNumber: 2,
          description: 'ARTICULO 2',
          quantity: '1',
          unitNetPrice: '500',
          grossSubtotal: '500.00',
          discountPct: '1',
        },
      ],
      { netTotal: '1000.00', ivaTotal: '210.00', perceptionsTotal: '0', total: '1210.00' },
    );

    expect(informe.checks.find((c) => c.code === 'ART_IMPORTE_PENDIENTE')).toBeFalsy();
  });

  it('sigue hablando del comprobante entero cuando ningún renglón tiene importe', () => {
    /*
     * Con todo en cero manda `MERCADERIA_SIN_IMPORTE`, que además explica qué
     * clase de papel es —un remito, una orden de entrega—. Decir las dos cosas
     * sería nombrar el mismo problema dos veces.
     */
    const { informe } = costear(
      [
        {
          lineNumber: 1,
          description: 'ARTICULO DE PRUEBA UNO',
          quantity: '15',
          unitNetPrice: null,
          grossSubtotal: null,
        },
        {
          lineNumber: 2,
          description: 'ARTICULO DE PRUEBA DOS',
          quantity: '15',
          unitNetPrice: null,
          grossSubtotal: null,
        },
      ],
      { netTotal: '0', ivaTotal: '0', perceptionsTotal: '0', total: '0' },
    );

    const guarda = informe.checks.find((c) => c.code === 'MERCADERIA_SIN_IMPORTE');
    expect(guarda?.severity).toBe('ERROR');
    expect(guarda?.message).toMatch(/costo cero/);
    expect(informe.checks.find((c) => c.code === 'ART_IMPORTE_PENDIENTE')).toBeFalsy();
    expect(informe.canSave).toBe(false);
  });
});

describe('la tolerancia con la que se acepta una diferencia', () => {
  it('la vieja se calculaba sobre el total, y por eso dejó pasar veinte pesos', () => {
    /*
     * La reproducción del caso real, con sus números.
     *
     * El neto impreso es $364.582,00 y el 0,5 % de eso son **$1.822,91**. El
     * OCR leyó $39.483,20 en un renglón donde el papel dice $39.463,20, así que
     * los catorce renglones sumaron veinte pesos de más. Veinte entra holgado
     * en mil ochocientos, y el comprobante se guardó en verde.
     *
     * El número viejo queda a la vista para que se entienda la magnitud: no se
     * trataba de centavos.
     */
    const neto = new Decimal('364582.00');
    const vieja = roundingTolerance(neto);
    expect(vieja.toFixed(2)).toBe('1822.91');
    expect(new Decimal('20').lte(vieja), `veinte pesos entraban en ${formatARS(vieja)}`).toBe(true);
  });

  it('veinte pesos de más ahora quedan a la vista', () => {
    const renglones = [
      ...Array.from({ length: 13 }, (_, i) => renglon(i + 1, '1', '25000')),
      renglon(14, '1', '39483.20'),
    ];
    // El pie dice lo que dice el papel: el renglón 14 vale 39.463,20.
    const printed = {
      netTotal: '364463.20',
      ivaTotal: '76537.27',
      perceptionsTotal: '0',
      total: '441000.47',
    };

    const { informe } = costear(renglones, printed);

    expect(informe.checks.find((c) => c.code === 'ART_NETO')?.severity).toBe('ERROR');
    expect(informe.canSave).toBe(false);
  });

  it('acepta una diferencia que de verdad viene de redondear cada renglón', () => {
    /*
     * Catorce renglones de $10,005. El papel imprime cada uno redondeado a
     * $10,01 y suma su neto con los valores exactos: $140,07. El detalle leído
     * suma los redondeados, $140,14, y la diferencia de siete centavos es el
     * redondeo y nada más.
     *
     * Que se acepte no depende de que siete centavos sea poco: depende de que
     * sumando los renglones **sin** redondear se vuelva a caer sobre el neto
     * impreso, que es la demostración de que el redondeo es la causa.
     */
    const renglones = Array.from({ length: 14 }, (_, i) => ({
      lineNumber: i + 1,
      description: `ARTICULO ${i + 1}`,
      quantity: '1',
      unitNetPrice: '10.005',
      grossSubtotal: '10.01',
    }));
    const printed = {
      netTotal: '140.07',
      ivaTotal: '29.41',
      perceptionsTotal: '0',
      total: '169.48',
    };

    const { informe } = costear(renglones, printed);
    const artNeto = informe.checks.find((c) => c.code === 'ART_NETO');
    expect(artNeto?.severity).toBe('OK');
    /* El mensaje nombra de dónde sale el margen: la precisión del precio impreso. */
    expect(artNeto?.message).toMatch(/se explican por la precisión del precio impreso/);
  });

  it('no acepta una diferencia que el redondeo no puede explicar', () => {
    /*
     * Los mismos catorce renglones, pero con un peso de diferencia. Un peso no
     * sale de redondear catorce números a dos decimales: sale de un dígito mal
     * leído, y eso lo tiene que mirar alguien.
     */
    const renglones = Array.from({ length: 14 }, (_, i) => renglon(i + 1, '1', '100'));
    const printed = {
      netTotal: '1401.00',
      ivaTotal: '294.21',
      perceptionsTotal: '0',
      total: '1695.21',
    };

    const { informe } = costear(renglones, printed);
    expect(informe.checks.find((c) => c.code === 'ART_NETO')?.severity).toBe('ERROR');
  });

  describe('un error de lectura por debajo del tope', () => {
    /*
     * Lo que el tope solo no puede decidir.
     *
     * Con veintitrés renglones el tope es $0,35, así que una diferencia de
     * treinta centavos entra. Pero treinta centavos pueden venir del redondeo o
     * de un renglón que se perdió, y por magnitud son idénticos. Medido antes de
     * esta regla, de las tres formas de equivocarse por treinta centavos dos
     * pasaban en verde.
     *
     * Lo que las separa es deshacer el redondeo: si la diferencia era redondeo,
     * al sumar sin redondear el hueco se cierra; si era otra cosa, sigue ahí.
     */
    const veintidos = () => Array.from({ length: 22 }, (_, i) => renglon(i + 1, '1', '100'));

    it('lo agarra cuando el importe impreso se leyó mal', () => {
      const renglones = [...veintidos(), { ...renglon(23, '1', '100'), grossSubtotal: '100.30' }];
      const { informe } = costear(renglones, {
        netTotal: '2300.00',
        ivaTotal: '483.00',
        perceptionsTotal: '0',
        total: '2783.00',
      });

      // Acá alcanza con mirar el renglón contra sí mismo: cantidad × precio no
      // da su importe impreso.
      expect(informe.checks.find((c) => c.code === 'ART_ARITMETICA')?.severity).toBe('ERROR');
      expect(informe.canSave).toBe(false);
    });

    it('lo agarra cuando se perdió un renglón barato', () => {
      /*
       * Veintidós renglones leídos de veintitrés, y el que falta vale treinta
       * centavos. Ningún renglón tiene nada raro, la diferencia entra en el
       * tope, y sin conteo de filas de la imagen no hay otro control que lo vea.
       * Antes pasaba en verde.
       */
      const { informe } = costear(veintidos(), {
        netTotal: '2200.30',
        ivaTotal: '462.06',
        perceptionsTotal: '0',
        total: '2662.36',
      });

      const artNeto = informe.checks.find((c) => c.code === 'ART_NETO');
      expect(artNeto?.severity).toBe('ERROR');
      expect(artNeto?.message).toMatch(/no se explica por la precisión del precio impreso/);
      expect(informe.canSave).toBe(false);
    });

    it('lo agarra cuando el precio y el importe se leyeron mal de la misma forma', () => {
      /*
       * El caso más escurridizo: el renglón cierra consigo mismo —cantidad ×
       * precio da exactamente su importe— así que la aritmética por renglón no
       * tiene nada que decir. Lo único que lo delata es que el detalle no da el
       * neto impreso y que deshacer el redondeo no cambia nada.
       */
      const renglones = [...veintidos(), renglon(23, '1', '100.30')];
      const { informe } = costear(renglones, {
        netTotal: '2300.00',
        ivaTotal: '483.00',
        perceptionsTotal: '0',
        total: '2783.00',
      });

      expect(informe.checks.find((c) => c.code === 'ART_ARITMETICA')?.severity).toBe('OK');
      expect(informe.checks.find((c) => c.code === 'ART_NETO')?.severity).toBe('ERROR');
      expect(informe.canSave).toBe(false);
    });
  });
});

describe('la cantidad ilegible de un renglón', () => {
  /*
   * El espejo del agujero de arriba, y lo abre la lectura de cajas y kilos.
   *
   * Cuando el comprobante trae «4 cajas · 5 kg por caja · 20 kg totales» y la
   * columna de kilos totales no se lee, el analizador deja la cantidad
   * pendiente a propósito: cargar los 5 kg por caja metería 5 kg donde
   * entraron 20, con el importe correcto al lado, y el total del comprobante
   * cerraría igual.
   *
   * Pero la traducción al vocabulario del dominio convierte lo que no se leyó
   * en cero. Sin este control, el renglón entraba al stock con cantidad cero y
   * su costo por kilo quedaba sin definir: el mismo daño que el renglón sin
   * importe, por el otro lado de la división.
   */
  it('no se puede confirmar una compra con un renglón sin cantidad', () => {
    const { informe } = costear(
      [
        renglon(1, '2', '100.00'),
        // Importe impreso, cantidad que no se leyó.
        { lineNumber: 2, description: 'ARTICULO 2', quantity: '0', unitNetPrice: '0', grossSubtotal: '300.00' },
      ],
      { netTotal: '500.00', ivaTotal: '105.00', perceptionsTotal: '0', total: '605.00' },
    );

    const check = informe.checks.find((c) => c.code === 'ART_CANTIDAD_PENDIENTE');
    expect(check?.severity).toBe('ERROR');
    expect(check?.message).toContain('renglón 2');
    expect(informe.canSave).toBe(false);
  });

  it('el mensaje dice de dónde sale la cantidad, para que nadie ponga los kilos por caja', () => {
    const { informe } = costear(
      [{ lineNumber: 1, description: 'ARTICULO 1', quantity: '0', unitNetPrice: '0', grossSubtotal: '300.00' }],
      { netTotal: '300.00', ivaTotal: '63.00', perceptionsTotal: '0', total: '363.00' },
    );
    expect(informe.checks.find((c) => c.code === 'ART_CANTIDAD_PENDIENTE')?.message).toContain(
      'KILOS TOTALES',
    );
  });

  it('un comprobante con todas sus cantidades no lo enciende', () => {
    const { informe } = costear([renglon(1, '2', '100.00'), renglon(2, '3', '100.00')], {
      netTotal: '500.00',
      ivaTotal: '105.00',
      perceptionsTotal: '0',
      total: '605.00',
    });
    expect(informe.checks.find((c) => c.code === 'ART_CANTIDAD_PENDIENTE')).toBeUndefined();
  });

  it('un renglón sin cargo no lo enciende: no tiene importe que repartir', () => {
    /*
     * Cantidad cero e importe cero no es una contradicción, es un renglón que
     * no se cobra. Lo que enciende el control es cero cantidad CON importe.
     */
    const { informe } = costear(
      [
        renglon(1, '2', '100.00'),
        { lineNumber: 2, description: 'MUESTRA SIN CARGO', quantity: '0', unitNetPrice: '0', grossSubtotal: '0.00' },
      ],
      { netTotal: '200.00', ivaTotal: '42.00', perceptionsTotal: '0', total: '242.00' },
    );
    expect(informe.checks.find((c) => c.code === 'ART_CANTIDAD_PENDIENTE')).toBeUndefined();
  });
});
