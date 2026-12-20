import { describe, expect, it } from 'vitest';
import { analizadorFinnegans, parseNumeroIngles } from '@/lib/ocr/parsers/finnegans';
import { analizadorLosCalvos, elegirAnalizador } from '@/lib/ocr/parsers';

/**
 * Comprobante de prueba en el formato Finnegans.
 *
 * **Es inventado.** El proveedor, el CUIT, los artículos y los importes no
 * existen: lo único que se copió del papel real es la *forma* —dónde cae cada
 * columna, con cuántos espacios, los números en convención inglesa y el pie de
 * una sola línea—, que es lo que el analizador tiene que saber leer. Ningún dato
 * de un comprobante de verdad entra al repositorio.
 *
 * La aritmética cierra de punta a punta, para que el control del renglón y el de
 * la suma contra el neto gravado se puedan verificar de verdad:
 *
 *   12,50 × 4500,0000  =  56.250,00   ×1,21 =  68.062,50
 *    3,20 × 21000,5000 =  67.201,60   ×1,21 =  81.313,94
 *   40,00 × 1250,7500  =  50.030,00   ×1,21 =  60.536,30
 *                        ──────────
 *          neto gravado  173.481,60   IVA 36.431,14   total 209.912,74
 */
const COMPROBANTE = [
  '                                                                                   FACTURA',
  '                                                           A',
  '                                                          Cod.: 001',
  '                                                                                   Numero:    0012-00000457',
  '                                                                                   Fecha:     05/03/2026',
  '     ALIMENTOS DEL SUR SRL',
  '     Av. Siempre Viva 742 - Barracas',
  '                                                                                   C.U.I.T.:  30-11111111-7',
  '     (1270) Ciudad Autónoma de Buenos Aires Argentina',
  '                                                                                   Ing. Brutos: 901-000000-1',
  '     Tel. 011 4000-0000',
  '                                                                                   Inic. Act: 01/01/2001',
  '     Responsable Inscripto',
  '     Código:   Cliente de prueba',
  '     Sr. (es): CLIENTE DE PRUEBA',
  '     Domicilio: calle falsa 123 - San Martín (1650), Buenos Aires, Argentina',
  '     Cond. IVA: Monotributista                                                    C.U.I.T. 20-00000000-4',
  '     Cond. de Pago: Contado Efectivo',
  '     Moneda:      Pesos',
  '                                                                                                Alicuota  Subtotal c/',
  '     Producto                 Descripción            Cantidad   Unidad       Precio    Subtotal  IVA        IVA',
  '     Queso cremoso                                      12.50     Kilos    4500.0000   56,250.00  21.00 %    68,062.50',
  '     Jamon crudo estacionado                             3.20     Kilos   21000.5000   67,201.60 21.00 %     81,313.94',
  '     Pan rallado                                        40.00  Unidades     1250.7500   50,030.00  21.00 %   60,536.30',
  '                                                                                                 IVA 21:     36,431.14',
  '     Son: Doscientos Nueve Mil Novecientos Doce Con 74/100',
  '     Neto Gravado: $ 173,481.60 IVA: $ 36,431.14 Otros tributos: $ 0.00 Exento: $ 0.00      Total: $ 209,912.74',
  '                                                                                              CAE: 12345678901234',
  '                                                                                    Fecha de Vto CAE: 15/03/2026',
].join('\n');

/** El mismo comprobante al que le falta un renglón del medio. */
const SIN_UN_RENGLON = COMPROBANTE.split('\n')
  .filter((l) => !l.includes('Jamon crudo estacionado'))
  .join('\n');

/**
 * Una factura argentina común, con la convención de acá.
 *
 * Está para lo contrario de lo demás: para comprobar que este analizador **no**
 * se la lleve. Un formato ajeno leído con las reglas de otro es peor que uno
 * leído con reglas generales, porque los números quedan mil veces mal y
 * coherentes entre sí.
 */
const FACTURA_ARGENTINA = [
  'LOS CALVOS S.A.',
  'CUIT: 30-61234567-9',
  'Punto de Venta: 0010   Comp. Nro: 00212356',
  'Fecha: 11/03/2026',
  'Cod   Descripción              Kg      Precio    Bonif %      Importe',
  '1001  LONGANIZA CORTA       16,10   16.037,00      14,00    258.195,70',
  '1002  SALAME MILAN          10,00   15.000,00      14,00    150.000,00',
  'Sub-total                                                   408.195,70',
  'Descuento                                                    57.147,40',
  'Neto Gravado                                                351.048,30',
  'IVA 21%                                                      73.720,14',
  'TOTAL                                                       424.768,44',
].join('\n');

describe('analizador del formato Finnegans', () => {
  it('reconoce el formato por el pie y la cabecera de la tabla', () => {
    expect(analizadorFinnegans.reconoce({ completo: COMPROBANTE })).toBeGreaterThan(0.5);
  });

  it('es el que elige el registro para este comprobante', () => {
    const elegido = elegirAnalizador({ completo: COMPROBANTE });
    expect(elegido.analizador.codigo).toBe('finnegans');
  });

  it('no se queda con una factura en convención argentina', () => {
    expect(analizadorFinnegans.reconoce({ completo: FACTURA_ARGENTINA })).toBe(0);
    // Y la de siempre la sigue agarrando quien corresponde.
    expect(analizadorLosCalvos.reconoce({ completo: FACTURA_ARGENTINA })).toBeGreaterThan(0.5);
  });

  it('lee el encabezado, con el CUIT de quien emite y no el del cliente', () => {
    const { header } = analizadorFinnegans.analizar({ completo: COMPROBANTE });
    expect(header).toMatchObject({
      docType: 'FACTURA',
      letter: 'A',
      pointOfSale: '0012',
      number: '00000457',
      fullNumber: '0012-00000457',
      // «Fecha:», no «Inic. Act:» ni el vencimiento del CAE.
      issueDate: '2026-03-05',
      supplierName: 'ALIMENTOS DEL SUR SRL',
      cuit: '30-11111111-7',
      currency: 'ARS',
    });
  });

  it('lee los tres renglones con la convención inglesa de los números', () => {
    const { items, observaciones } = analizadorFinnegans.analizar({ completo: COMPROBANTE });

    expect(items).toHaveLength(3);
    expect(observaciones).toEqual([]);

    expect(items[0]).toMatchObject({
      lineNumber: 1,
      description: 'Queso cremoso',
      quantity: '12.5',
      unit: 'KG',
      totalWeightKg: '12.5',
      unitNetPrice: '4500',
      grossSubtotal: '56250',
      ivaRate: '0.21',
    });

    // El que viene con un solo espacio entre el precio y el subtotal.
    expect(items[1]).toMatchObject({
      description: 'Jamon crudo estacionado',
      quantity: '3.2',
      unit: 'KG',
      unitNetPrice: '21000.5',
      grossSubtotal: '67201.6',
    });

    // Unidades, no kilos: no se le inventa un peso.
    expect(items[2]).toMatchObject({
      description: 'Pan rallado',
      quantity: '40',
      unit: 'UNIT',
      totalWeightKg: null,
      unitNetPrice: '1250.75',
      grossSubtotal: '50030',
    });
  });

  it('toma el neto gravado del pie, no el total', () => {
    const { summary } = analizadorFinnegans.analizar({ completo: COMPROBANTE });
    expect(summary).toMatchObject({
      netTotal: '173481.6',
      total: '209912.74',
      ivaTotal: '36431.14',
    });
    expect(summary?.ivaLines).toEqual([{ label: 'IVA', rate: '0.21', amount: '36431.14' }]);
    // «Otros tributos: $ 0.00» no es una percepción de cero pesos: no existe.
    expect(summary?.perceptionLines).toEqual([]);
  });

  it('avisa cuando los renglones no suman el neto gravado impreso', () => {
    const { items, observaciones } = analizadorFinnegans.analizar({ completo: SIN_UN_RENGLON });
    expect(items).toHaveLength(2);
    expect(observaciones.join(' ')).toContain('67201.60');
  });

  it('no se queda con el formato si la tabla no se deja leer', () => {
    // El pie y la cabecera están; los renglones, no. Reconocerlo y no sacar
    // ningún artículo es peor que dejárselo al genérico.
    const soloElPie = COMPROBANTE.split('\n')
      .filter((l) => !/Queso|Jamon|Pan rallado/.test(l))
      .join('\n');
    expect(analizadorFinnegans.reconoce({ completo: soloElPie })).toBe(0);
  });

  it('no repite una fila que la lectura trajo dos veces', () => {
    const repetido = COMPROBANTE.split('\n')
      .flatMap((l) => (l.includes('Queso cremoso') ? [l, l] : [l]))
      .join('\n');
    expect(analizadorFinnegans.analizar({ completo: repetido }).items).toHaveLength(3);
  });
});

describe('números en convención inglesa', () => {
  it('lee la coma como separador de miles y el punto como decimal', () => {
    expect(parseNumeroIngles('46,463.46')?.toString()).toBe('46463.46');
    expect(parseNumeroIngles('1,091,200.00')?.toString()).toBe('1091200');
    expect(parseNumeroIngles('9482.3396')?.toString()).toBe('9482.3396');
    expect(parseNumeroIngles('$ 2,394,792.77')?.toString()).toBe('2394792.77');
    expect(parseNumeroIngles('21.00 %')?.toString()).toBe('21');
  });

  it('no adivina una escritura que no es la de este formato', () => {
    // Convención argentina: no se la reinterpreta, se la rechaza.
    expect(parseNumeroIngles('46.463,46')).toBeNull();
    // Una coma que no abre un grupo de tres cifras no es de miles.
    expect(parseNumeroIngles('1,23')).toBeNull();
    expect(parseNumeroIngles('12,34567')).toBeNull();
    expect(parseNumeroIngles('')).toBeNull();
    expect(parseNumeroIngles('Kilos')).toBeNull();
  });
});
