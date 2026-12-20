/**
 * La capa de texto de un PDF, cuando la tiene.
 *
 * Las facturas que llegan por correo no son fotos: son PDF emitidos por el
 * sistema de facturación del proveedor, con el texto adentro. Rasterizarlas y
 * pasarlas por reconocimiento de imagen es tirar el dato exacto para después
 * adivinarlo: el reconocimiento confunde un 8 con un 3 y hay que reconstruir
 * importes con aritmética, cuando el papel ya traía los caracteres que el emisor
 * escribió.
 *
 * Así que cuando el PDF trae capa de texto se la usa, y el reconocimiento de
 * imagen queda para lo que es: las fotos sacadas con el teléfono y los PDF que
 * son un escaneo.
 *
 * Esto no es un atajo que saltea controles. Lo que cambia es de dónde sale el
 * texto; todo lo que viene después —los analizadores, la aritmética de cada
 * renglón, el cierre contra el neto impreso, el semáforo— es exactamente lo
 * mismo, y corre en el servidor igual que siempre. Un comprobante que no cierra
 * sigue yendo a revisión aunque su texto se haya leído perfecto.
 */
import type { PDFDocumentProxy } from 'pdfjs-dist';
import { cargarPdfJs, MAXIMO_PAGINAS } from '@/lib/cliente/ocr/pdf';
import {
  armarRenglones,
  hayCapaDeTextoUtil,
  type PiezaDeTexto,
} from '@/lib/ocr/disposicion-de-texto';

/**
 * El texto de cada página del PDF, o null si no se puede leer así.
 *
 * Devuelve null cuando el archivo no se abre, cuando alguna página no trae capa
 * de texto utilizable o cuando el documento entero junta menos texto del que
 * tendría un comprobante. En todos esos casos el que sigue es el camino de
 * siempre: rasterizar y reconocer la imagen.
 *
 * Se exige que **todas** las páginas traigan texto, no algunas. Un documento
 * mitad texto y mitad escaneo mezclaría dos lecturas de calidad muy distinta en
 * un mismo comprobante, y la diferencia no se vería en ningún lado: lo que haya
 * que revisar a mano es mejor que se revise entero.
 */
export async function textoDeCapaDePdf(archivo: Blob): Promise<string[] | null> {
  let documento: PDFDocumentProxy | null = null;
  try {
    const pdfjs = await cargarPdfJs();
    const datos = new Uint8Array(await archivo.arrayBuffer());
    documento = await pdfjs.getDocument({ data: datos }).promise;

    const total = Math.min(documento.numPages, MAXIMO_PAGINAS);
    const paginas: string[] = [];

    for (let numero = 1; numero <= total; numero++) {
      const pagina = await documento.getPage(numero);
      const contenido = await pagina.getTextContent();
      const piezas: PiezaDeTexto[] = [];

      for (const bruto of contenido.items) {
        // `getTextContent` devuelve también marcas de estructura, sin `str`.
        if (!('str' in bruto) || typeof bruto.str !== 'string') continue;
        if (bruto.str.trim() === '') continue;
        piezas.push({
          // La matriz de transformación: [, , , , x, y].
          x: bruto.transform[4],
          y: bruto.transform[5],
          ancho: bruto.width ?? 0,
          alto: bruto.height ?? 0,
          texto: bruto.str,
        });
      }

      pagina.cleanup();
      const texto = armarRenglones(piezas);
      if (!hayCapaDeTextoUtil(texto)) return null;
      paginas.push(texto);
    }

    return paginas.length > 0 ? paginas : null;
  } catch {
    /*
     * Un PDF que no se deja abrir, o una biblioteca que falla, no puede tumbar
     * la carga del comprobante: se sigue por el camino de la imagen, que es el
     * que había antes de que esto existiera.
     */
    return null;
  } finally {
    await documento?.destroy();
  }
}
