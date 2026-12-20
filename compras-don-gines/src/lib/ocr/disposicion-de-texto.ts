/**
 * Reconstrucción del texto de un PDF respetando su disposición.
 *
 * Un PDF con capa de texto no guarda renglones: guarda pedacitos de texto, cada
 * uno con su posición en la página. «Salame cantimpalo», «4.90», «Kilos» y
 * «9482.3396» son cuatro piezas sueltas que una persona ve como una fila porque
 * están a la misma altura. Pedirle a la biblioteca el texto «tal cual» devuelve
 * esas piezas concatenadas en el orden en que el emisor las escribió, que no es
 * el orden en que se leen: las columnas se mezclan entre sí y la tabla deja de
 * ser una tabla.
 *
 * Acá se las vuelve a armar: se agrupan por altura, se ordenan por posición
 * horizontal y se rellena con espacios hasta la columna que le toca a cada una.
 * Lo que sale es el papel escrito en caracteres, con sus columnas separadas por
 * espacios anchos, que es exactamente la forma que los analizadores saben leer.
 *
 * Vive en `@/lib/ocr` y no junto al lector del navegador porque no depende de
 * ninguna biblioteca de PDF: recibe piezas con coordenadas y devuelve texto. Así
 * se puede probar con piezas inventadas, sin un PDF y sin un comprobante real.
 */

/** Una pieza de texto del PDF, con dónde está en la página. */
export interface PiezaDeTexto {
  /** Borde izquierdo, en puntos desde la izquierda de la página. */
  x: number;
  /** Línea de base, en puntos desde **abajo** de la página (como la guarda el PDF). */
  y: number;
  /** Ancho de la pieza en puntos; 0 cuando la biblioteca no lo informa. */
  ancho: number;
  /** Alto de la letra en puntos; 0 cuando la biblioteca no lo informa. */
  alto: number;
  texto: string;
}

/** Ancho de caracter con el que se cuenta cuando las piezas no dicen el suyo. */
const ANCHO_DE_CARACTER_POR_OMISION = 5;

/**
 * Cuánto texto tiene que haber para considerar que el PDF trae capa de texto.
 *
 * Un PDF escaneado suele traer la capa vacía, pero no siempre: algunos traen
 * cuatro palabras sueltas —el nombre del archivo, un sello, el número de página
 * que agregó el escáner— y eso no es el comprobante. Con menos que esto hay que
 * ir al reconocimiento de la imagen, que es lo que había.
 *
 * Los valores son deliberadamente bajos: un comprobante de un solo artículo ya
 * tiene veinte renglones y varios cientos de caracteres entre la cabecera y el
 * pie. Lo que se quiere descartar es la capa vacía o casi, no exigir una factura
 * grande.
 */
const MINIMO_DE_CARACTERES = 120;
const MINIMO_DE_RENGLONES = 8;

/**
 * ¿El texto extraído alcanza para leer el comprobante por su capa de texto?
 *
 * Se piden tres cosas: volumen, varios renglones y que haya letras **y** números.
 * Lo último descarta la capa que trae sólo un sello o sólo una numeración: un
 * comprobante siempre tiene las dos cosas.
 */
export function hayCapaDeTextoUtil(texto: string): boolean {
  const limpio = texto.replace(/[ \t]+/g, ' ').trim();
  if (limpio.replace(/\s/g, '').length < MINIMO_DE_CARACTERES) return false;
  if (limpio.split('\n').filter((l) => l.trim() !== '').length < MINIMO_DE_RENGLONES) return false;
  if (!/[A-Za-zÁÉÍÓÚÜÑáéíóúüñ]{3}/.test(limpio)) return false;
  if (!/\d/.test(limpio)) return false;
  return true;
}

/**
 * El ancho de un caracter en esta página, para traducir puntos a columnas.
 *
 * Se saca de las propias piezas —ancho dividido letras— y se toma la mediana,
 * que no se mueve porque el título esté en cuerpo veinte. Se usa la mediana y no
 * el promedio justamente por eso: dos piezas grandes de un encabezado arrastran
 * el promedio y desarman las columnas de toda la tabla.
 */
export function anchoDeCaracter(piezas: PiezaDeTexto[]): number {
  const anchos = piezas
    .filter((p) => p.ancho > 0 && p.texto.length >= 2)
    .map((p) => p.ancho / p.texto.length)
    .filter((a) => a > 0.5 && a < 50)
    .sort((a, b) => a - b);
  if (anchos.length === 0) return ANCHO_DE_CARACTER_POR_OMISION;
  return anchos[Math.floor(anchos.length / 2)];
}

/** Cuánta diferencia de altura sigue siendo el mismo renglón. */
function toleranciaDeRenglon(piezas: PiezaDeTexto[]): number {
  const altos = piezas
    .map((p) => p.alto)
    .filter((a) => a > 0)
    .sort((a, b) => a - b);
  if (altos.length === 0) return 3;
  return Math.max(1, altos[Math.floor(altos.length / 2)] * 0.5);
}

/**
 * Arma el texto de una página a partir de sus piezas.
 *
 * El orden es el de la lectura: de arriba abajo —en el PDF la Y crece hacia
 * arriba, así que se ordena al revés— y dentro de cada renglón de izquierda a
 * derecha.
 *
 * Dos piezas que en el papel están pegadas quedan pegadas, y dos que están
 * separadas quedan separadas por tantos espacios como haga falta. Eso es lo que
 * hace que la tabla se lea como tabla: los analizadores reconocen las columnas
 * por el espacio ancho entre ellas, y acá ese espacio es el que mide el papel.
 */
export function armarRenglones(piezas: PiezaDeTexto[]): string {
  const utiles = piezas.filter((p) => p.texto.trim() !== '');
  if (utiles.length === 0) return '';

  const ancho = anchoDeCaracter(utiles);
  const tolerancia = toleranciaDeRenglon(utiles);

  const renglones: { y: number; piezas: PiezaDeTexto[] }[] = [];
  for (const pieza of utiles) {
    const encontrado = renglones.find((r) => Math.abs(r.y - pieza.y) <= tolerancia);
    if (encontrado) encontrado.piezas.push(pieza);
    else renglones.push({ y: pieza.y, piezas: [pieza] });
  }

  // De arriba hacia abajo: en el PDF la Y crece hacia arriba.
  renglones.sort((a, b) => b.y - a.y);

  return renglones
    .map((renglon) => {
      const ordenadas = [...renglon.piezas].sort((a, b) => a.x - b.x);
      let linea = '';
      let finAnterior = -Infinity;

      for (const pieza of ordenadas) {
        const columna = Math.max(0, Math.round(pieza.x / ancho));
        const faltan = columna - linea.length;
        if (linea === '') {
          linea = ' '.repeat(columna);
        } else if (faltan > 0) {
          linea += ' '.repeat(faltan);
        } else {
          /*
           * No entra en su columna: ya hay texto escrito hasta más allá.
           *
           * Pasa cuando una pieza es más ancha que el espacio que la cuenta le
           * reservó —un título en cuerpo grande, una descripción larga—. Se la
           * separa con un espacio, salvo que en el papel venga de verdad pegada
           * a la anterior, que es como un emisor parte una palabra en dos
           * piezas.
           */
          linea += pieza.x <= finAnterior + ancho * 0.3 ? '' : ' ';
        }
        linea += pieza.texto;
        finAnterior = pieza.x + (pieza.ancho > 0 ? pieza.ancho : pieza.texto.length * ancho);
      }

      return linea.replace(/\s+$/, '');
    })
    .join('\n');
}
