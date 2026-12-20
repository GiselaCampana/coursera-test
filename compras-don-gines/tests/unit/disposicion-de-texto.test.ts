import { describe, expect, it } from 'vitest';
import {
  anchoDeCaracter,
  armarRenglones,
  hayCapaDeTextoUtil,
  type PiezaDeTexto,
} from '@/lib/ocr/disposicion-de-texto';

/**
 * Las piezas se inventan acá, con sus coordenadas, y no salen de ningún PDF.
 *
 * Es lo que hace que esto se pueda probar: la reconstrucción de la disposición
 * no sabe nada de PDF ni de bibliotecas, recibe posiciones y devuelve texto. Las
 * coordenadas son las del PDF —la Y crece hacia arriba— porque son las que
 * llegan de verdad.
 */
function pieza(x: number, y: number, texto: string, ancho?: number): PiezaDeTexto {
  return { x, y, texto, ancho: ancho ?? texto.length * 5, alto: 8 };
}

describe('reconstrucción de la disposición de un PDF', () => {
  it('ordena de arriba hacia abajo, aunque las piezas vengan mezcladas', () => {
    const texto = armarRenglones([
      pieza(0, 100, 'abajo del todo'),
      pieza(0, 300, 'arriba de todo'),
      pieza(0, 200, 'en el medio'),
    ]);
    expect(texto.split('\n')).toEqual(['arriba de todo', 'en el medio', 'abajo del todo']);
  });

  it('junta en un renglón las piezas que están a la misma altura', () => {
    // Medio punto de diferencia es la misma línea: el PDF no alinea al píxel.
    const texto = armarRenglones([
      pieza(0, 200, 'Producto'),
      pieza(300, 200.4, 'Cantidad'),
      pieza(0, 180, 'Queso'),
    ]);
    const lineas = texto.split('\n');
    expect(lineas).toHaveLength(2);
    expect(lineas[0]).toMatch(/^Producto\s+Cantidad$/);
  });

  it('separa las columnas con tantos espacios como mide el papel', () => {
    const [linea] = armarRenglones([
      pieza(0, 100, 'Queso cremoso'),
      pieza(250, 100, '12.50'),
      pieza(400, 100, '4500.0000'),
    ]).split('\n');

    // Lo que importa no es cuántos espacios exactos hay, sino que haya dos o
    // más: así es como los analizadores reconocen que son columnas distintas.
    const columnas = linea.trim().split(/\s{2,}/);
    expect(columnas).toEqual(['Queso cremoso', '12.50', '4500.0000']);
  });

  it('deja pegado lo que en el papel viene pegado', () => {
    /*
     * Un emisor parte una palabra en varias piezas sin ningún espacio en el
     * medio. Si se las separara, «9482.3396» saldría «9482 .3396» y dejaría de
     * ser un número.
     */
    const [linea] = armarRenglones([
      pieza(100, 50, '9482', 20),
      pieza(120, 50, '.', 2),
      pieza(122, 50, '3396', 20),
    ]).split('\n');
    expect(linea.trim()).toBe('9482.3396');
  });

  it('respeta la sangría de la primera pieza del renglón', () => {
    const [linea] = armarRenglones([pieza(250, 100, 'FACTURA')]).split('\n');
    expect(linea.startsWith(' ')).toBe(true);
    expect(linea.trim()).toBe('FACTURA');
  });

  it('no se cae con una página sin piezas', () => {
    expect(armarRenglones([])).toBe('');
    expect(armarRenglones([pieza(0, 0, '   ')])).toBe('');
  });

  it('saca el ancho de caracter de las propias piezas, con la mediana', () => {
    // Un título enorme no puede correr las columnas de toda la tabla.
    const piezas = [
      { x: 0, y: 300, ancho: 200, alto: 30, texto: 'FACTURA' },
      ...Array.from({ length: 9 }, (_, i) => pieza(0, 100 - i, 'texto normal', 60)),
    ];
    expect(anchoDeCaracter(piezas)).toBeCloseTo(5, 5);
  });
});

describe('¿la capa de texto alcanza para leer el comprobante?', () => {
  const comprobante = [
    'ALIMENTOS DEL SUR SRL',
    'C.U.I.T.: 30-11111111-7',
    'Numero: 0012-00000457',
    'Fecha: 05/03/2026',
    'Producto            Cantidad   Unidad     Precio   Subtotal',
    'Queso cremoso          12.50    Kilos  4500.0000  56,250.00',
    'Pan rallado            40.00 Unidades  1250.7500  50,030.00',
    'Neto Gravado: $ 106,280.00  IVA: $ 22,318.80  Total: $ 128,598.80',
    'CAE: 12345678901234',
  ].join('\n');

  it('acepta un comprobante con texto de verdad', () => {
    expect(hayCapaDeTextoUtil(comprobante)).toBe(true);
  });

  it('rechaza la capa vacía o casi vacía de un escaneo', () => {
    expect(hayCapaDeTextoUtil('')).toBe(false);
    expect(hayCapaDeTextoUtil('Escaneado con la impresora\nPágina 1 de 1')).toBe(false);
  });

  it('rechaza una capa sin números o sin letras', () => {
    // Un sello largo pero sin un solo importe no es el comprobante.
    const soloLetras = Array.from({ length: 12 }, () => 'documento no valido como factura').join(
      '\n',
    );
    expect(hayCapaDeTextoUtil(soloLetras)).toBe(false);

    const soloNumeros = Array.from({ length: 12 }, (_, i) => `${i} 1234567890 0987654321`).join(
      '\n',
    );
    expect(hayCapaDeTextoUtil(soloNumeros)).toBe(false);
  });
});
