import { describe, it, expect } from 'vitest';
import { Decimal } from '@/lib/money';
import { analizadorErrecalde } from '@/lib/ocr/parsers/errecalde';
import { consistentPerceptionLines, costItems, type CostedItem } from '@/lib/domain/costing';
import { validateDocument } from '@/lib/domain/validation';
import { toPrintedSummary, toRawItems } from '@/lib/ocr/normalize';
import { ERRECALDE_TEXTOS } from '../fixtures/errecalde-ocr';

/**
 * **El margen de redondeo se mide en unidades compradas, no en renglones.**
 *
 * El proveedor calcula con un precio de más decimales que los que imprime. Errecalde imprime
 * $3.847,48 por kilo y multiplica por 156,30 kg: el medio centavo escondido en ese precio son
 * setenta y ocho centavos en ese solo renglón.
 *
 * El control anterior daba un margen de 0,015 por renglón y después exigía una «demostración»
 * con un umbral diez veces más chico: 3,5 centavos para toda la factura. Un renglón podía
 * desviarse legítimamente veinte veces más que eso, así que la lectura de esta factura real
 * terminaba con la luz roja de «qué no cierra» por diecisiete centavos sobre $3.830.467, y el
 * botón de guardar quedaba deshabilitado. Era una carga que no se podía terminar.
 *
 * Lo que estas pruebas fijan son las dos caras. Que la factura real cierre, y que lo que el
 * control tiene que atajar lo siga atajando: un renglón que falta y un importe mal leído cuya
 * diferencia entra holgada en el margen de la compra entera.
 */

function costear(): {
  items: CostedItem[];
  printed: ReturnType<typeof toPrintedSummary>;
} {
  const analisis = analizadorErrecalde.analizar(ERRECALDE_TEXTOS);
  const printed = toPrintedSummary(analisis.summary);
  const items = costItems(toRawItems(analisis.items), {
    netTotal: printed.netTotal ?? '0',
    ivaTotal: printed.ivaTotal ?? '0',
    perceptionsTotal: printed.perceptionsTotal ?? '0',
    perceptionLines: consistentPerceptionLines(
      analisis.summary?.perceptionLines,
      printed.perceptionsTotal ?? '0',
    ),
  });
  return { items, printed };
}

function controlDelNeto(items: CostedItem[], printed: ReturnType<typeof toPrintedSummary>) {
  const informe = validateDocument({ items, printed });
  return {
    informe,
    neto: informe.checks.find((c) => c.code === 'ART_NETO')!,
  };
}

/** El neto y el total que están impresos en la foto real. */
const NETO_IMPRESO = '3830467.37';
const TOTAL_IMPRESO = '4816812.73';

describe('la factura real de Errecalde se puede confirmar', () => {
  it('el control del neto no la traba', () => {
    const { items, printed } = costear();
    const { neto } = controlDelNeto(items, printed);
    expect(neto.severity, neto.message).toBe('OK');
  });

  it('y la diferencia que deja la lectura se explica por la precisión del precio', () => {
    /*
     * Sobre el texto guardado del lector la suma da exacta. En el navegador, con la foto real,
     * algún dígito sale apenas distinto y queda una diferencia de centavos: ése es el caso que
     * trababa la carga. Se reproduce moviendo el renglón 12 —156,30 kg, margen $0,78— treinta
     * centavos, que es un desvío compatible con su propio precio impreso.
     */
    const { items, printed } = costear();
    const conDesvio = items.map((i) =>
      i.lineNumber === 12
        ? { ...i, grossSubtotal: i.grossSubtotal.plus('0.30'), netAmount: i.netAmount.plus('0.30') }
        : i,
    );

    const { neto } = controlDelNeto(conDesvio, printed);
    expect(neto.severity, neto.message).toBe('OK');
    expect(neto.message).toMatch(/precisión del precio impreso/);
    expect(neto.message).toMatch(/medio centavo por unidad/);
  });

  it('el neto y el total impresos quedan como están: no se tocan para hacerla cerrar', () => {
    /*
     * La corrección cambia **qué se acepta**, no los números. Si para cerrar hubiera que
     * reescribir el neto o el total del comprobante, lo que se guardaría ya no sería lo que
     * dice el papel, y la factura dejaría de ser comprobante de nada.
     */
    const { items, printed } = costear();
    const { informe } = controlDelNeto(items, printed);

    expect(printed.netTotal).toBe(NETO_IMPRESO);
    expect(printed.total).toBe(TOTAL_IMPRESO);
    expect(new Decimal(informe.computed.netAmount).toFixed(2)).toBe(
      new Decimal(NETO_IMPRESO).toFixed(2),
    );
  });
});

describe('lo que el control tiene que seguir atajando', () => {
  it('un renglón que falta traba la carga, aunque el total quede cerca', () => {
    const { items, printed } = costear();
    const { neto } = controlDelNeto(items.slice(0, -1), printed);

    expect(neto.severity).toBe('ERROR');
    expect(neto.message).toMatch(/Faltan importes o renglones/);
  });

  it('un importe mal leído traba la carga, aunque entre en el margen de toda la compra', () => {
    /*
     * El caso que un margen global solo no podía distinguir. La compra son 551,34 kg, así que
     * el margen de toda la factura es $2,76: un peso mal leído entra holgado. Lo que lo delata
     * es que ese peso está concentrado en un renglón que no cierra consigo mismo.
     */
    const { items, printed } = costear();
    const conErrorDeLectura = items.map((i, n) =>
      n === 0
        ? { ...i, grossSubtotal: i.grossSubtotal.plus('1'), netAmount: i.netAmount.plus('1') }
        : i,
    );

    const { neto } = controlDelNeto(conErrorDeLectura, printed);
    expect(neto.severity).toBe('ERROR');
    /* Y dice cuál mirar, con el número de renglón y las dos cifras que no coinciden. */
    expect(neto.message).toMatch(/Revisá el renglón 1 /);
    expect(neto.message).toMatch(/supera el margen/);
  });

  it('el margen de un renglón es medio centavo de precio por cada unidad comprada', () => {
    /*
     * La forma del margen, no su efecto: lo que crece es la cantidad, no el número de renglones.
     * Con 39,20 kg el margen es $0,20, así que un desvío de $0,15 pasa y uno de $0,25 no.
     */
    const { items, printed } = costear();
    const primero = items[0]!;
    expect(primero.quantity.toFixed(2)).toBe('39.20');

    const con = (desvio: string) =>
      controlDelNeto(
        items.map((i, n) =>
          n === 0
            ? {
                ...i,
                grossSubtotal: i.grossSubtotal.plus(desvio),
                netAmount: i.netAmount.plus(desvio),
              }
            : i,
        ),
        printed,
      ).neto;

    expect(con('0.05').severity, con('0.05').message).toBe('OK');
    expect(con('0.25').severity).toBe('ERROR');
  });
});
