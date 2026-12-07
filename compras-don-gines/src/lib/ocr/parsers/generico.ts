import {
  parseHeaderFromText,
  parseItemsFromText,
  parseSummaryFromText,
} from '@/lib/ocr/text-parser';
import type {
  AnalisisComprobante,
  AnalizadorComprobante,
  TextosComprobante,
} from '@/lib/ocr/parsers/tipos';

/**
 * Analizador genérico.
 *
 * Cubre el formato común de los comprobantes argentinos de mercadería:
 * [código] descripción, cantidad, precio unitario, [bonificación %], importe,
 * y un pie con subtotal, descuento, neto gravado, IVA, percepciones y total.
 *
 * Es el que se usa cuando ningún analizador específico reconoce el comprobante.
 * Prefiere el texto de cada recorte, que viene ampliado y limpio, y cae al
 * texto de la página entera cuando el recorte no se pudo hacer.
 */
/**
 * ¿El comprobante declara que no hay plata?
 *
 * Un remito o una orden de entrega mueve mercadería y deja el dinero para la
 * factura, y lo dice de dos maneras que el OCR lee bien aunque la tabla se le
 * resista: el total en cero y la leyenda en letras. Sobre una orden de entrega
 * real, la leyenda «Son $ CERO CON 0/100» salió entera incluso en una pasada
 * donde las cantidades se rompieron y quedaron como «anios».
 *
 * Se piden las letras y no sólo el número, porque un «Total 0,00» suelto
 * aparece en cualquier comprobante que no tenga descuento —«Total desc. 0,00»—
 * y daría un falso positivo en media factura normal.
 */
function declaraImporteCero(texto: string): boolean {
  const normalizado = texto
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toUpperCase();
  return /\bSON\s*\$?\s*CERO\b/.test(normalizado);
}

export const analizadorGenerico: AnalizadorComprobante = {
  codigo: 'generico',
  nombre: 'Formato general',

  reconoce(): number {
    // Siempre acepta, con el puntaje mínimo: gana cualquier analizador
    // específico que reconozca el comprobante.
    return 0.3;
  },

  analizar(textos: TextosComprobante): AnalisisComprobante {
    const observaciones: string[] = [];

    const header = parseHeaderFromText(textos.encabezado || textos.completo);

    // Los artículos salen del recorte si lo hay; si el recorte no dio ningún
    // renglón se reintenta con la página entera antes de darse por vencido.
    let items = parseItemsFromText(textos.articulos || textos.completo);
    if (items.length === 0 && textos.articulos) {
      items = parseItemsFromText(textos.completo);
      if (items.length > 0) {
        observaciones.push(
          'No se reconoció ningún renglón en el recorte de la tabla: se usaron los de la página completa.',
        );
      }
    }

    const summary = parseSummaryFromText(textos.resumen || textos.completo);

    /*
     * Si el recorte del pie no trajo el total, se busca en la página entera.
     *
     * Es la contracara de lo de arriba, y hace falta por la misma razón: el
     * recorte casi siempre se lee mejor, pero no siempre. En el pie de esta
     * factura los totales están en un recuadro reglado, y el recorte ampliado
     * le da al OCR las líneas del marco en primer plano: la fila de etiquetas
     * sale como «(me — | Emo —— [ame %» y la palabra TOTAL se pierde. En la
     * página completa, con el recuadro chico, sale «TOTAL» limpio y la fila de
     * importes entera.
     *
     * Se completa sólo el total, y sólo si falta: lo demás que haya salido del
     * recorte se respeta. El total de la página pasa por la misma comprobación
     * que cualquier otro —tiene que cerrar contra las columnas de su propia
     * fila— y la búsqueda se corta antes del «Saldo Actual», así que esto no es
     * una puerta para que entre la deuda de la cuenta corriente.
     */
    if (textos.resumen && summary.total === null && textos.completo) {
      const dePaginaCompleta = parseSummaryFromText(textos.completo);
      if (dePaginaCompleta.total !== null) {
        summary.total = dePaginaCompleta.total;
        observaciones.push(
          'El total no salió en el recorte del pie: se tomó de la lectura de la página completa.',
        );
      }
    }

    if (items.length === 0) {
      /*
       * Decir qué comprobante es, no sólo que no se entendió.
       *
       * «No se reconoció ningún artículo» es cierto y no sirve: manda a sacar
       * la foto de nuevo, y la foto está bien. Lo que pasa es que el papel no
       * trae importes, y eso tiene una salida distinta —esperar la factura—
       * que sólo se puede tomar si alguien se entera.
       */
      observaciones.push(
        declaraImporteCero(`${textos.completo}\n${textos.resumen ?? ''}`)
          ? 'El comprobante declara un total de cero: es un remito o una orden de entrega, que ' +
            'mueve mercadería y deja el dinero para la factura. No se puede cargar como compra ' +
            'porque cada artículo entraría a costo cero; la mercadería entra con el comprobante ' +
            'que trae los importes.'
          : 'No se reconoció ningún artículo en el comprobante.',
      );
    }
    if (summary.total === null && summary.netTotal === null) {
      observaciones.push('No se reconocieron los totales del pie del comprobante.');
    }

    return { header, items, summary, observaciones };
  },
};
