/**
 * **La presentación de un artículo, leída de su descripción.**
 *
 * Dos catálogos pueden coincidir en el PLU y en el código comercial y seguir
 * hablando de dos cosas distintas. El caso que importa:
 *
 *  - Compras conoce «ACEITE GIRASOL CAJA X 12» —lo compra por caja—;
 *  - Ventas conoce «ACEITE GIRASOL 900 ML» —lo vende por botella—.
 *
 * El PLU es el mismo, la unidad es la misma (`UNIT` de los dos lados) y el
 * vínculo parece inequívoco. Pero publicar el costo de la caja como costo de la
 * botella multiplica el costo por doce, y ese número entra en el margen, en la
 * lista de precios y en la valorización del stock. No hay forma de que una
 * persona lo note mirando la pantalla: los dos renglones dicen «ACEITE
 * GIRASOL».
 *
 * Por eso la presentación se lee aparte, y una presentación distinta manda la
 * fila a revisión aunque todo lo demás cierre.
 *
 * **Qué reconoce y qué no.** Reconoce lo que está escrito como número y medida
 * —`900 ML`, `2,25 L`, `1 KG`, `500 G`, `X 12`, `CAJA X 6`—, que es como lo
 * escriben los dos catálogos. No adivina: «ACEITE GIRASOL» a secas no tiene
 * presentación declarada, y eso se informa como «no se sabe», que no es lo
 * mismo que «coincide». La diferencia es la que decide si se puede vincular de
 * una tanda o no.
 *
 * **Puro**: no toca la base ni el reloj.
 */

/** El contenido de una pieza, llevado a una medida común. */
export interface ContenidoDeclarado {
  /** En gramos si es peso, en mililitros si es volumen. */
  cantidad: number;
  medida: 'PESO' | 'VOLUMEN';
}

export interface Presentacion {
  /**
   * Cuántas piezas trae el bulto. `CAJA X 12` → 12.
   *
   * Nulo cuando la descripción no lo dice, que es el caso corriente de lo que
   * se vende suelto.
   */
  bulto: number | null;
  /** Cuánto trae cada pieza. Nulo cuando la descripción no lo dice. */
  contenido: ContenidoDeclarado | null;
  /** Los pedazos de texto que se reconocieron, para poder mostrarlos. */
  textoReconocido: string[];
}

/*
 * Las medidas, con su factor hacia la unidad común.
 *
 * `CC` y `CM3` son mililitros: así los escriben los dos catálogos y así los
 * dice la gente. No se incluye nada que no aparezca de verdad en un catálogo de
 * alimentación: inventar medidas agrega falsos positivos.
 */
const MEDIDAS: Record<string, { factor: number; medida: 'PESO' | 'VOLUMEN' }> = {
  KG: { factor: 1000, medida: 'PESO' },
  KGS: { factor: 1000, medida: 'PESO' },
  KILO: { factor: 1000, medida: 'PESO' },
  KILOS: { factor: 1000, medida: 'PESO' },
  G: { factor: 1, medida: 'PESO' },
  GR: { factor: 1, medida: 'PESO' },
  GRS: { factor: 1, medida: 'PESO' },
  GRAMOS: { factor: 1, medida: 'PESO' },
  L: { factor: 1000, medida: 'VOLUMEN' },
  LT: { factor: 1000, medida: 'VOLUMEN' },
  LTS: { factor: 1000, medida: 'VOLUMEN' },
  LITRO: { factor: 1000, medida: 'VOLUMEN' },
  LITROS: { factor: 1000, medida: 'VOLUMEN' },
  ML: { factor: 1, medida: 'VOLUMEN' },
  CC: { factor: 1, medida: 'VOLUMEN' },
  CM3: { factor: 1, medida: 'VOLUMEN' },
};

const CONTENIDO = new RegExp(
  String.raw`(?<![\w,.])(\d+(?:[.,]\d+)?)\s*(` +
    Object.keys(MEDIDAS).join('|') +
    String.raw`)(?![A-Z0-9])`,
  'gi',
);

/*
 * El bulto: «X 12», «CAJA X 12», «PACK X6», «BOLSA POR 24».
 *
 * Pide la `X` (o el `POR`) porque un número suelto en una descripción es
 * cualquier cosa —un año, un gramaje mal escrito, parte del nombre de la
 * marca—. Con la `X` adelante es una cantidad de piezas y no otra cosa.
 */
const BULTO = /(?:^|[\s(])(?:X|POR)\s*(\d{1,4})(?![\d.,])/gi;

function aNumero(crudo: string): number | null {
  /*
   * En estos catálogos el separador decimal es la coma: «2,25 L». El punto
   * aparece como decimal en las exportaciones («2.25 L»), y como separador de
   * miles no aparece: nadie escribe «1.500 G».
   */
  const n = Number(crudo.replace(',', '.'));
  return Number.isFinite(n) && n > 0 ? n : null;
}

/** Lee la presentación declarada en una descripción. */
export function leerPresentacion(descripcion: string): Presentacion {
  const texto = (descripcion ?? '').toUpperCase();
  const textoReconocido: string[] = [];

  let contenido: ContenidoDeclarado | null = null;
  for (const m of texto.matchAll(CONTENIDO)) {
    const cantidad = aNumero(m[1]!);
    const medida = MEDIDAS[m[2]!.toUpperCase()];
    if (cantidad === null || !medida) continue;
    /*
     * Si la descripción declara dos contenidos —pasa con «PACK 6 X 500 ML»—, se
     * queda con el primero y se anota el resto. Elegir entre dos sería adivinar,
     * y para eso ya está la revisión de a uno.
     */
    textoReconocido.push(m[0]!.trim());
    if (contenido === null) {
      contenido = { cantidad: cantidad * medida.factor, medida: medida.medida };
    }
  }

  let bulto: number | null = null;
  for (const m of texto.matchAll(BULTO)) {
    const n = aNumero(m[1]!);
    if (n === null || !Number.isInteger(n)) continue;
    textoReconocido.push(m[0]!.trim());
    if (bulto === null) bulto = n;
  }

  return { bulto, contenido, textoReconocido };
}

export type ComparacionDePresentacion =
  /** Las dos declaran lo mismo. */
  | 'IGUAL'
  /** Las dos declaran, y no es lo mismo. Esto no se vincula de una tanda. */
  | 'DISTINTA'
  /** Al menos una no declara nada: no hay con qué comparar. */
  | 'NO_SE_SABE';

/**
 * ¿Los dos catálogos hablan de la misma presentación?
 *
 * Devuelve `NO_SE_SABE` siempre que falte el dato de un lado, y eso es a
 * propósito: **`NO_SE_SABE` no bloquea**. Si bloqueara, la mitad de un catálogo
 * de alimentación —donde casi nada declara gramaje porque se vende por kilo—
 * caería en revisión manual y la herramienta no serviría para nada.
 *
 * Lo que sí bloquea es un bulto declarado de un solo lado, cuando trae más de
 * una pieza. «CAJA X 12» contra una descripción que no dice nada de cajas no es
 * una duda: es la diferencia entre el costo de la caja y el de la botella, que
 * es el error que este módulo existe para atajar.
 */
export function compararPresentaciones(
  a: Presentacion,
  b: Presentacion,
): ComparacionDePresentacion {
  let algoCoincidio = false;

  if (a.contenido && b.contenido) {
    if (a.contenido.medida !== b.contenido.medida) return 'DISTINTA';
    /*
     * Un uno por ciento de tolerancia, por el redondeo de las exportaciones:
     * «0,9 L» y «900 ML» son la misma botella.
     */
    const mayor = Math.max(a.contenido.cantidad, b.contenido.cantidad);
    const diferencia = Math.abs(a.contenido.cantidad - b.contenido.cantidad);
    if (diferencia > mayor * 0.01) return 'DISTINTA';
    algoCoincidio = true;
  }

  const bultoA = a.bulto ?? 1;
  const bultoB = b.bulto ?? 1;
  if (bultoA !== bultoB) return 'DISTINTA';
  if (a.bulto !== null && b.bulto !== null) algoCoincidio = true;

  return algoCoincidio ? 'IGUAL' : 'NO_SE_SABE';
}

/** Cómo se lee una presentación en una pantalla. */
export function comoSeLeeLaPresentacion(p: Presentacion): string | null {
  const partes: string[] = [];
  if (p.bulto !== null) partes.push(`bulto de ${p.bulto}`);
  if (p.contenido) {
    const { cantidad, medida } = p.contenido;
    partes.push(
      medida === 'PESO'
        ? cantidad >= 1000
          ? `${(cantidad / 1000).toLocaleString('es-AR')} kg`
          : `${cantidad.toLocaleString('es-AR')} g`
        : cantidad >= 1000
          ? `${(cantidad / 1000).toLocaleString('es-AR')} l`
          : `${cantidad.toLocaleString('es-AR')} ml`,
    );
  }
  return partes.length > 0 ? partes.join(' · ') : null;
}
