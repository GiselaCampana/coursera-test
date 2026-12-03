import { describe, it, expect } from 'vitest';
import { analizadorGenerico } from '@/lib/ocr/parsers/generico';

/**
 * El diagnóstico del comprobante que no trae importes.
 *
 * Esta pieza venía del commit 4d7827d de la rama anterior, que se perdió con el
 * contenedor. `MERCADERIA_SIN_IMPORTE` —la guarda de costeo— se rehízo junto con
 * el resto del control de conciliación; esto es la otra mitad de aquel trabajo,
 * la que explica **qué** comprobante es en lugar de decir que no se entendió.
 *
 * Las dos mitades hacen cosas distintas y por eso valen las dos. La guarda
 * impide que la mercadería entre a costo cero. El diagnóstico evita que alguien
 * saque la foto de nuevo cinco veces: la foto está bien, lo que pasa es que el
 * papel no tiene importes, y la salida es esperar la factura.
 */

/*
 * El texto reproduce, con datos inventados, la FORMA en que Tesseract devuelve
 * una orden de entrega real: el nombre del proveedor, su número de comprobante
 * y sus importes se reemplazaron por ejemplos sintéticos.
 *
 * Lo que la prueba necesita no es de quién era el papel, sino tres rasgos de la
 * lectura, y los tres se conservan exactamente:
 *
 *   1. Las cantidades salen rotas —«anios» donde el papel decía un número— así
 *      que no hay renglones que leer. Es la condición que dispara el
 *      diagnóstico, y por eso el ruido se conserva tal cual.
 *   2. La leyenda en letras sale entera: «Son $ CERO CON 0/100». Es lo único
 *      que permite afirmar qué clase de comprobante es.
 *   3. El pie trae un acumulado con el corte de palabra que mete el OCR
 *      («Total acumula do»), que es lo que obliga a no confiar en esa línea.
 *
 * Con cualquiera de los tres alterado la prueba dejaría de probar lo que dice
 * probar; con el nombre del proveedor cambiado, no.
 */
const COMO_LO_LEE_EL_OCR = [
  'ORDEN DE ENTREGA',
  'Concepto                    Cód.        Cant.   Precio  Bonif.',
  'ARTICULO DE PRUEBA UNO x4 DOCENAS (2 KG) CON SEP       anios',
  'ARTICULO DE PRUEBA DOS  VARIANTE 34 CM (600 GRS)           5',
  'Condicion de venta CUENTA CORRIENTE          Descuento',
  'Son $ CERO CON 0/100                         Total desc',
  'Total acumula do        111.111,',
].join('\n');

describe('el diagnóstico del comprobante sin importes', () => {
  it('explica que el comprobante no trae importes, en vez de decir que no se entendió', () => {
    const { items, observaciones } = analizadorGenerico.analizar({ completo: COMO_LO_LEE_EL_OCR });

    expect(items, 'no hay renglones que leer: las cantidades no salieron').toHaveLength(0);
    expect(observaciones.join(' ')).toMatch(/remito o una orden de entrega/);
    expect(observaciones.join(' ')).toMatch(/costo cero/);
    expect(observaciones.join(' ')).not.toMatch(/No se reconoció ningún artículo/);
  });

  it('no confunde un «Total desc 0,00» con un comprobante sin importes', () => {
    /*
     * Media factura imprime el descuento en cero. Si el diagnóstico se disparara
     * con eso, le diría «esto es un remito» a una compra normal que simplemente
     * no tuvo bonificación, y mandaría a esperar una factura que ya está en la
     * mano. Por eso la regla pide la leyenda en letras y no el número.
     */
    const factura = [
      'FACTURA A  0001-00012345',
      'Descripcion                 Cantidad  Precio  Importe',
      'ALGO QUE NO SE LEYO',
      'Descuento      0,00',
      'Total desc.    0,00',
      'Total      123.456,00',
    ].join('\n');

    const { observaciones } = analizadorGenerico.analizar({ completo: factura });
    expect(observaciones.join(' ')).toMatch(/No se reconoció ningún artículo/);
    expect(observaciones.join(' ')).not.toMatch(/remito o una orden de entrega/);
  });
});
