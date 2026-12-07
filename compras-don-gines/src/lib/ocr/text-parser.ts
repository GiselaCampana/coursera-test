import { Decimal, parseArNumber, parseRate } from '@/lib/money';
import { parseArDate, toISODate } from '@/lib/datetime';
import type { OcrHeader, OcrItem, OcrSummary, OcrTaxLine } from '@/lib/ocr/types';
import { CLASE_DIGITOS_OCR } from '@/lib/ocr/parsers/tipos';

/**
 * Lector de respaldo sobre texto plano.
 *
 * Sirve para dos cosas: interpretar la salida de un OCR clásico (Tesseract o un
 * proveedor documental) que devuelve texto conservando la disposición, y hacer
 * que las pruebas ejerciten todo el circuito sin depender de un servicio
 * externo.
 *
 * Trabaja por columnas, no por expresiones regulares sobre la línea entera: en
 * un comprobante las columnas se separan con varios espacios, mientras que un
 * solo espacio puede estar agrupando miles ("2 196 120,52"). Confundir las dos
 * cosas hace que dos importes contiguos se lean como uno solo.
 *
 * Es deliberadamente conservador: una línea que no se entiende no genera un
 * renglón. Lo que no se puede leer queda en null y lo levanta el validador.
 */

/** Un número completo: miles con punto o espacio y, si hay decimales, una sola coma al final. */
/** Un centavo: la tolerancia con la que se compara contra un importe impreso. */
const CENTAVO = new Decimal('0.01');

const NUMERO_COMPLETO = new RegExp(
  `^[$]?\\s*-?[${CLASE_DIGITOS_OCR}]{1,3}(?:[.\\s][${CLASE_DIGITOS_OCR}]{3})*(?:,[${CLASE_DIGITOS_OCR}]+)?\\s*%?$`,
);
/** Una tanda que sólo tiene dígitos, separadores y espacios: candidata a ser varios importes. */
const SOLO_NUMEROS = new RegExp(`^[$%\\s.,-]*[${CLASE_DIGITOS_OCR}][${CLASE_DIGITOS_OCR}$%\\s.,-]*$`);
/**
 * Pieza que continúa el número anterior: un grupo de miles de tres dígitos,
 * con o sin la parte decimal que cierra el número ("196", "120,52").
 */
const GRUPO_DE_MILES = new RegExp(`^[${CLASE_DIGITOS_OCR}]{3}(?:,[${CLASE_DIGITOS_OCR}]+)?$`);

/**
 * Separa importes que quedaron pegados por un solo espacio.
 *
 * Cuando la foto sale apretada, Tesseract devuelve "16,10 16.037,00 14,00" con
 * un espacio simple entre columnas, igual que separa los miles en
 * "2 196 120,52". La diferencia está en la forma: un grupo de miles son
 * exactamente tres dígitos y viene antes de la coma decimal; todo lo demás
 * empieza un número nuevo.
 */
/**
 * Un símbolo de moneda suelto no es una columna: es el principio del importe.
 *
 * Cuando el OCR separa el signo del número —«$ 30.000,00»— queda una columna
 * que no es ni texto ni número, y esa columna parte la serie de importes del
 * final del renglón. El renglón entonces no tiene tres columnas numéricas
 * contiguas al final y se descarta **entero y en silencio**.
 *
 * Medido sobre una factura real leída en el teléfono: la fila del artículo se
 * cortaba en nueve columnas con un «$» solo entre el precio y el importe, y el
 * renglón desaparecía. Eran los dos únicos renglones que tenía.
 *
 * Se pegan también los signos que el OCR confunde con el peso cuando quedan
 * solos delante de un número: una «E» o una «S» sueltas antes de un importe son
 * el mismo signo mal leído, no una columna de datos.
 */
const SIGNO_SUELTO = /^[$€£SE]$/;

function esImporte(pieza: string): boolean {
  return /^[$€£]?\s*-?\d[\d.,\s]*$/.test(pieza);
}

function separarImportesPegados(texto: string): string[] {
  const piezas = texto.trim().split(/\s+/).filter((p) => p !== '');
  const salida: string[] = [];
  let actual = '';

  for (const pieza of piezas) {
    if (actual === '') {
      actual = pieza;
      continue;
    }
    // Un signo solo seguido de un importe se pega al importe, no al anterior.
    if (SIGNO_SUELTO.test(actual) && esImporte(pieza)) {
      actual = `${actual}${pieza}`;
      continue;
    }
    // La pieza sigue al número anterior sólo si es un grupo de miles y el
    // número que viene arrastrando todavía no llegó a los decimales.
    const continuaMiles = GRUPO_DE_MILES.test(pieza) && !actual.includes(',') && NUMERO_COMPLETO.test(actual);
    if (continuaMiles) {
      actual = `${actual} ${pieza}`;
    } else {
      salida.push(actual);
      actual = pieza;
    }
  }
  if (actual !== '') salida.push(actual);
  return salida;
}

/**
 * Parte una línea en columnas. El separador natural es una tanda de dos o más
 * espacios; si así no aparecen columnas suficientes, se cae a un solo espacio.
 *
 * Después, cada columna que quedó siendo sólo números pero no *un* número se
 * vuelve a partir: son importes contiguos que la foto dejó pegados.
 */
export function splitColumns(line: string): string[] {
  const wide = line.trim().split(/\s{2,}/).filter((c) => c !== '');
  if (wide.length >= 3) {
    return wide.flatMap((columna) => {
      if (!columna.includes(' ')) return [columna];
      if (!SOLO_NUMEROS.test(columna) || NUMERO_COMPLETO.test(columna)) return [columna];
      return separarImportesPegados(columna);
    });
  }
  // Sin columnas anchas se cae al espacio simple, pero volviendo a unir los
  // grupos de miles: "2 196 120,52" es un solo importe, no tres.
  return separarImportesPegados(line);
}

/** Columnas que se interpretan como número, con su posición. */
function numericColumns(columns: string[]): { index: number; value: Decimal; text: string }[] {
  const out: { index: number; value: Decimal; text: string }[] = [];
  columns.forEach((text, index) => {
    // Una columna es numérica sólo si es *toda* número: "14,00" sí,
    // "Bonif 14,00" no.
    if (!/^[$\s]*-?[\d.,\s]+%?$/.test(text)) return;
    const value = parseArNumber(text);
    if (value !== null) out.push({ index, value, text });
  });
  return out;
}

/** Último número de una línea, ignorando la etiqueta que lo precede. */
function lastNumberOf(line: string): Decimal | null {
  const numbers = numericColumns(splitColumns(line));
  if (numbers.length > 0) return numbers[numbers.length - 1].value;
  // Etiqueta y número pegados en una sola columna ("TOTAL: 2.196.120,52").
  const tail = line.match(/([\d][\d.,\s]*\d|\d)\s*$/);
  return tail ? parseArNumber(tail[1]) : null;
}

const SUMMARY_PATTERNS: { key: 'grossSubtotal' | 'discountTotal' | 'netTotal' | 'total'; match: RegExp }[] = [
  { key: 'grossSubtotal', match: /^(sub\s?-?\s?total|importe bruto)\b/i },
  { key: 'discountTotal', match: /^(descuentos?|bonificaci[oó]n(?:es)?|dto\.?)\b/i },
  { key: 'netTotal', match: /^(neto\s+gravado|importe\s+neto|base\s+imponible|neto|gravado)\b/i },
  { key: 'total', match: /^total\b|^importe\s+total\b/i },
];

/**
 * El saldo de la cuenta corriente, que NO es el total del comprobante.
 *
 * La factura que destapó esto imprime abajo un «Saldo Actual» —lo que el local
 * le debe al proveedor en total, de todas las facturas— al lado del total de
 * ésta, que es casi cuatro veces menor y está en el mismo formato. Tomar uno
 * por el otro cargaría la deuda entera como si fuera esta compra.
 */
const MENCIONA_SALDO = /\bsaldos?\b/i;

/**
 * El TOTAL cuando está impreso en un cuadro, sin etiqueta a la izquierda.
 *
 * El pie de esta factura no dice «TOTAL: <importe>» en una línea: es un cuadro
 * con los encabezados en una fila —NETO, ABASTO, IVA, PERCEPCION, TOTAL— y los
 * importes en la de abajo. Así el total no tiene ninguna etiqueta a su lado, y
 * quedaba en null.
 *
 * Buscar la palabra TOTAL arriba no alcanza: el recorte del pie que hace el
 * lector arranca por debajo de esa fila de encabezados, así que la etiqueta no
 * está en el texto. Lo que sí está, y es más fuerte que cualquier etiqueta, es
 * la aritmética: **la fila de importes cierra contra sí misma**. Neto + IVA +
 * percepción da el último número de la fila. Que una fila de cuatro o más
 * importes cumpla eso por casualidad, con cinco centavos de tolerancia, no
 * pasa.
 *
 * Los recaudos, todos necesarios:
 *
 * Los números se sacan de la línea entera y no de sus columnas, porque en este
 * cuadro una columna trae la jurisdicción pegada al importe —«<importe> CABA»— y
 * leída como columna no es un número: así se perdía justo la percepción, la
 * suma no cerraba y el total no aparecía.
 *
 * Los recaudos, todos necesarios:
 *
 *  - Cuatro números como mínimo. Con tres, «a b a+b» es cualquier renglón.
 *  - El total tiene que ser el mayor de la fila y mayor que cero. Una fila de
 *    ceros —el cuadro de tasas por kilo que esta factura trae vacío— cierra
 *    perfecto y no dice nada.
 *  - Algún signo de moneda en la línea, para no tomar una fila de cantidades.
 *  - Que la línea no mencione un saldo. El «Saldo Actual» es la deuda entera de
 *    la cuenta corriente, no el total de esta factura, y confundirlos cargaría
 *    toda la deuda como si fuera esta compra.
 *
 * Si ninguna fila cierra, no se devuelve nada y el total queda pendiente de
 * revisar: preferimos que falte a que esté mal.
 */
/** Todos los números de una línea, sin importar en qué columna cayeron. */
function numerosDeLaLinea(linea: string): Decimal[] {
  const out: Decimal[] = [];
  for (const crudo of linea.match(/\d[\d.,]*\d|\d/g) ?? []) {
    const valor = parseArNumber(crudo);
    if (valor !== null) out.push(valor);
  }
  return out;
}

function buscarTotalEnCuadro(lines: string[]): { total: string; neto: string } | null {
  const TOLERANCIA = new Decimal('0.05');

  for (const linea of lines) {
    if (linea === '') continue;
    if (MENCIONA_SALDO.test(linea)) continue;
    if (!/[$€£]/.test(linea)) continue;

    const numeros = numerosDeLaLinea(linea);
    if (numeros.length < 4) continue;

    const total = numeros[numeros.length - 1];
    if (total.lte(0)) continue;
    if (numeros.slice(0, -1).some((n) => n.gt(total))) continue;

    const suma = numeros.slice(0, -1).reduce((acc, n) => acc.plus(n), new Decimal(0));
    if (!suma.minus(total).abs().lte(TOLERANCIA)) continue;

    /*
     * Y de esa misma fila sale el neto, que es su primera columna.
     *
     * No es una suposición sobre el orden de las columnas: es la cuenta. La
     * fila cierra —neto más impuestos da el total— y lo que está antes de los
     * impuestos es la base. En este cuadro el orden impreso es NETO, ABASTO,
     * IVA, PERCEPCION, TOTAL.
     *
     * Hace falta de verdad. Sin el neto impreso no hay con qué contrastar la
     * suma de los renglones, y ése es el único control de la lectura que no
     * depende de contar líneas en la foto: el que decide si un comprobante con
     * dos renglones bien leídos se acepta o se rechaza entero.
     *
     * Si el orden fuera otro y el neto saliera mal, el control de neto contra
     * el detalle lo marca en rojo en la revisión. Es un modo de fallar visible,
     * no silencioso.
     */
    return { total: total.toString(), neto: numeros[0].toString() };
  }
  return null;
}

/**
 * ¿El comprobante es una nota de crédito?
 *
 * Vive acá y lo usan todos los analizadores, incluidos los de proveedor, porque
 * es la clase de cosa que no se puede resolver una vez por formato: un
 * analizador que da por sentado que su proveedor sólo emite facturas convierte
 * la nota de crédito de ese proveedor en una factura, y la nota pasa a **sumar**
 * en la cuenta corriente en lugar de restar.
 *
 * Casi todas las notas de crédito traen impresa la palabra "FACTURA" en alguna
 * parte —"por la factura 0003-00012345"—, así que buscar "factura" no alcanza:
 * hay que buscar la nota primero y que le gane.
 */
export function esNotaDeCredito(texto: string): boolean {
  return /\bnotas?\s+de\s+cr[eé]dito\b|\bn\s*\/?\s*c\s+[ABCEM]\b/i.test(texto);
}

export function parseHeaderFromText(text: string): OcrHeader {
  const header: OcrHeader = {
    docType: null,
    letter: null,
    pointOfSale: null,
    number: null,
    fullNumber: null,
    issueDate: null,
    supplierName: null,
    legalName: null,
    cuit: null,
    currency: 'ARS',
  };

  if (/\bremito\b/i.test(text)) header.docType = 'REMITO';
  if (/\bfactura\b/i.test(text)) header.docType = 'FACTURA';
  // Última, para que le gane a "factura": ver esNotaDeCredito.
  if (esNotaDeCredito(text)) header.docType = 'NOTA_CREDITO';

  const letter = text.match(
    /\b(?:factura|nota\s+de\s+cr[eé]dito|n\s*\/?\s*c)\s+([ABCEM])\b/i,
  );
  if (letter) header.letter = letter[1].toUpperCase();

  const pos = text.match(/punto\s+de\s+venta\s*[:.]?\s*(\d{1,5})/i);
  if (pos) header.pointOfSale = pos[1].padStart(4, '0');

  const nro = text.match(
    /(?:comp\.?\s*(?:nro|n[°º]|numero|número)|nro|n[°º])\s*[:.]?\s*(\d{4,12})/i,
  );
  if (nro) header.number = nro[1].padStart(8, '0');

  // "0010-00212356" escrito de una sola vez.
  const full = text.match(/\b(\d{4,5})\s*-\s*(\d{7,9})\b/);
  if (full) {
    header.pointOfSale ??= full[1].padStart(4, '0');
    header.number ??= full[2].padStart(8, '0');
  }
  if (header.pointOfSale && header.number) {
    header.fullNumber = `${header.pointOfSale}-${header.number}`;
  }

  const date = text.match(
    /fecha\s*(?:de\s*)?(?:emisi[oó]n)?\s*[:.]?\s*(\d{1,2}[/\-.]\d{1,2}[/\-.]\d{2,4}|\d{4}-\d{2}-\d{2})/i,
  );
  const parsedDate = date ? parseArDate(date[1]) : null;
  if (parsedDate) header.issueDate = toISODate(parsedDate);

  const cuit = text.match(/cuit\s*[:.]?\s*(\d{2}-?\d{8}-?\d)/i);
  if (cuit) header.cuit = cuit[1];

  // La razón social suele ser la primera línea con contenido del comprobante.
  const firstLine = text
    .split('\n')
    .map((l) => l.trim())
    .find((l) => l.length > 2 && !/^(factura|remito)\b/i.test(l));
  if (firstLine) {
    header.legalName = firstLine;
    header.supplierName = firstLine
      .replace(/\s+(s\.?a\.?|s\.?r\.?l\.?|s\.?a\.?s\.?)\.?$/i, '')
      .trim();
  }

  return header;
}

export function parseSummaryFromText(text: string): OcrSummary {
  const summary: OcrSummary = {
    grossSubtotal: null,
    discountTotal: null,
    netTotal: null,
    ivaLines: [],
    perceptionLines: [],
    ivaTotal: null,
    perceptionsTotal: null,
    total: null,
    lineCount: null,
    netWeightKg: null,
    totalUnits: null,
    packageCount: null,
  };

  const lines = text.split('\n').map((l) => l.trim());

  for (const line of lines) {
    if (line === '') continue;

    const lineCount = line.match(/cantidad\s+de\s+rengl[oó]n(?:es)?\s*[:.]?\s*(\d+)/i);
    if (lineCount) summary.lineCount = Number(lineCount[1]);

    const weight = line.match(/peso\s+neto\s*[:.]?\s*([\d.,\s]+?)\s*(?:kg|kilos?)?(?:\s{2,}|$)/i);
    if (weight) {
      const value = parseArNumber(weight[1]);
      if (value) summary.netWeightKg = value.toString();
    }

    const packages = line.match(/(?:cantidad\s+de\s+)?bultos\s*[:.]?\s*(\d+)/i);
    if (packages) summary.packageCount = Number(packages[1]);

    // IVA discriminado por tasa: "IVA 21%: 376.477,81".
    const iva = line.match(/^i\.?\s?v\.?\s?a\.?\s*(?:inscripto)?\s*([\d.,]+)?\s*%?\s*[:.]?\s*(.*)$/i);
    if (iva) {
      const amount = lastNumberOf(line);
      if (amount) {
        summary.ivaLines!.push(buildTaxLine('IVA', iva[1] ?? null, amount.toString()));
        continue;
      }
    }

    // Percepciones: "Percepción IIBB 1,5%: 26.891,27".
    if (/^(percepci[oó]n|i\.?i\.?b\.?b\.?|ret(?:enci[oó]n)?)\b/i.test(line)) {
      const amount = lastNumberOf(line);
      const rateMatch = line.match(/([\d.,]+)\s*%/);
      if (amount) {
        const label = line.split(/[:0-9]/)[0].trim() || 'Percepción';
        summary.perceptionLines!.push(
          buildTaxLine(label, rateMatch ? rateMatch[1] : null, amount.toString()),
        );
        continue;
      }
    }

    for (const { key, match } of SUMMARY_PATTERNS) {
      if (summary[key] != null) continue;
      if (!match.test(line)) continue;
      const value = lastNumberOf(line);
      if (value) summary[key] = value.toString();
      break;
    }
  }

  // Último recurso, y sólo si la etiqueta no vino con su valor al lado.
  const cuadro = buscarTotalEnCuadro(lines);
  if (cuadro) {
    summary.total ??= cuadro.total;
    summary.netTotal ??= cuadro.neto;
  }

  summary.ivaTotal = sumTaxLines(summary.ivaLines);
  summary.perceptionsTotal = sumTaxLines(summary.perceptionLines);
  return summary;
}

function buildTaxLine(label: string, rate: string | null, amount: string): OcrTaxLine {
  const parsedRate = rate ? parseRate(rate) : null;
  return { label, rate: parsedRate ? parsedRate.toString() : null, amount };
}

function sumTaxLines(lines: OcrTaxLine[] | undefined): string | null {
  if (!lines || lines.length === 0) return null;
  let total = new Decimal(0);
  for (const line of lines) {
    const value = parseArNumber(line.amount);
    if (value) total = total.plus(value);
  }
  return total.toString();
}

/** Líneas que nunca son un artículo: encabezados de columna y renglones del pie. */
/**
 * Líneas que son encabezado de la tabla o parte del pie, no renglones.
 *
 * Comparaba por prefijo, y así se comía los renglones cuyo código de proveedor
 * empieza igual que una de estas palabras. «ART» es justamente el prefijo más
 * natural para un código de artículo —en este negocio hay proveedores que
 * facturan `ART-00228`— así que el renglón
 * `ART-001  QUESO SARDO  12,500  8.450,00  105.625,00` desaparecía entero, con
 * el mismo texto que `XYZ-001` leía perfecto.
 *
 * Lo que distingue un código de una palabra del encabezado no es que la palabra
 * esté sola: varias de estas son troncos a propósito (`percepci` cubre
 * «percepción» y «percepciones», `bonific` cubre «bonificación»). Lo que las
 * distingue es lo que sigue: un código sigue con dígitos, con o sin separador.
 * De ahí el `(?![-_/.]?\d)`: «ART-001» y «ART001» pasan, «ART  DESCRIPCIÓN» y
 * «PERCEPCIÓN IIBB» siguen descartadas.
 *
 * Desaparecía **en silencio**, que es lo peor: no quedaba un renglón marcado
 * para revisión ni una advertencia; el comprobante se cargaba con menos
 * renglones de los que tiene y lo que lo delataba era que el neto no cerraba,
 * varios pasos después y sin decir por qué.
 */
const NOT_AN_ITEM =
  /^(cod|c[oó]d|c[oó]digo|art|descripci[oó]n|detalle|cantidad|precio|importe|sub\s?-?\s?total|total|i\.?\s?v\.?\s?a|percepci|neto|gravado|descuento|bonific|peso|bultos|cantidad\s+de\s+rengl)(?![-_/.]?\d)/i;

/**
 * Reconstruye los renglones de la tabla.
 *
 * Un renglón es una línea con al menos tres columnas numéricas al final y texto
 * antes. Se apoya en el orden de columnas de los comprobantes argentinos de
 * mercadería: [código] descripción, cantidad, precio unitario, [bonif %],
 * importe. Una línea que no encaja se descarta: un renglón mal armado ensucia
 * el historial de precios y es más difícil de detectar que uno que falta.
 */
/** «x 5KG.», «x 10 KG», «X 20 KILOS»: la presentación, impresa en la descripción. */
const PRESENTACION_EN_DESCRIPCION = /\bx\s*(\d+(?:[.,]\d+)?)\s*(?:kgs?|kilos?)\b/i;

interface CajasYKilos {
  /** null cuando la columna no se pudo leer: la cantidad queda pendiente. */
  kilosTotales: string | null;
  kilosPorCaja: string;
  cajas: number | null;
  precio: string;
  pesoSugerido: string | null;
}

/**
 * ¿Este renglón trae cajas, kilos por caja y kilos totales?
 *
 * La forma completa es: [código] [cajas] descripción … kilosPorCaja
 * kilosTotales precio importe, con la condición de que **kilosTotales × precio
 * dé el importe impreso**. Esa comprobación es lo que distingue esta forma de
 * un renglón común con cuatro números: si no cierra, no se reconoce así.
 *
 * Cuando no cierra pero la descripción trae la presentación impresa —«x 10
 * KG»— y una de las columnas vale justo eso, se reconoce la forma igual y la
 * cantidad queda en null, pendiente de revisar. Esto pasa de verdad: en el
 * recorte de prueba la columna de kilos totales se leyó «2» en vez de «20» y,
 * sin esto, el renglón se cargaba con 10 kg —los kilos por caja— y el importe
 * de 20. El costo por kilo quedaba al doble y ningún control de sumas lo caza,
 * porque el importe es el correcto.
 */
function reconocerCajasYKilos(
  descriptionParts: string[],
  description: string,
  trailing: { index: number; value: Decimal; text: string }[],
  importe: { index: number; value: Decimal; text: string },
): CajasYKilos | null {
  // Hacen falta al menos kilosPorCaja, precio e importe.
  if (trailing.length < 3) return null;

  /*
   * La forma completa, verificada contra el importe impreso.
   *
   * Y los kilos totales tienen que ser además un múltiplo de los kilos por
   * caja: es lo que separa «5 kg por caja, 20 kg totales» —cuatro cajas— de
   * dos columnas numéricas cualesquiera que dieron la casualidad. Sin eso, un
   * renglón con bonificación podría entrar por acá.
   */
  if (trailing.length >= 4) {
    const [kilosPorCaja, kilosTotales, precio] = trailing.slice(-4);
    const positivos =
      kilosTotales.value.gt(0) && precio.value.gt(0) && kilosPorCaja.value.gt(0);
    const cierra =
      positivos &&
      kilosTotales.value.mul(precio.value).minus(importe.value).abs().lte(CENTAVO);
    if (cierra) {
      const cajas = kilosTotales.value.div(kilosPorCaja.value);
      if (cajas.equals(cajas.floor()) && cajas.gt(0) && cajas.lte(10_000)) {
        return {
          kilosTotales: kilosTotales.value.toString(),
          kilosPorCaja: kilosPorCaja.value.toString(),
          cajas: Number(cajas.toString()),
          precio: precio.value.toString(),
          pesoSugerido: null,
        };
      }
    }
  }

  /*
   * La forma con la cantidad ilegible.
   *
   * Qué tiene que pasar para llegar acá: la descripción imprime la
   * presentación, una columna del renglón vale exactamente eso, y **ninguna
   * pareja de columnas da el importe impreso**. Si alguna pareja cerrara, el
   * renglón se lee por el camino de siempre y esto no corre: una columna que
   * coincide con la presentación no deja de ser la cantidad por coincidir
   * —«x 5 KG» a 5 kg comprados es un renglón perfectamente normal—.
   */
  const presentacion = PRESENTACION_EN_DESCRIPCION.exec(description);
  if (!presentacion) return null;
  const impresos = new Decimal(presentacion[1].replace(',', '.'));
  if (impresos.lte(0)) return null;

  const candidatas = trailing.slice(-4, -1);
  if (!candidatas.some((c) => c.value.equals(impresos))) return null;
  for (const a of candidatas) {
    for (const b of candidatas) {
      if (a === b) continue;
      if (a.value.lte(0) || b.value.lte(0)) continue;
      if (a.value.mul(b.value).minus(importe.value).abs().lte(CENTAVO)) return null;
    }
  }

  // El precio es la columna pegada al importe; es la que el papel pone ahí.
  const precio = candidatas[candidatas.length - 1];
  if (precio.value.lte(0) || precio.value.equals(impresos)) return null;

  /*
   * La sugerencia: una cuenta sobre dos datos legibles, dicha como sugerencia.
   *
   * El importe y el precio están impresos y se leyeron. Su cociente es el peso
   * que explica ese importe, y se acepta como sugerencia sólo si además da un
   * número entero de cajas contra los kilos por caja: dos condiciones que se
   * restringen entre sí. Si las cajas impresas al principio del renglón
   * también coinciden, se informan; si no, se deja la sugerencia sin ellas.
   *
   * Nunca ocupa el lugar de la cantidad: va en un campo aparte para que
   * alguien la confirme mirando el papel.
   */
  const porImporte = importe.value.div(precio.value);
  const cajasPorImporte = porImporte.div(impresos);
  const limpio =
    cajasPorImporte.equals(cajasPorImporte.floor()) &&
    cajasPorImporte.gt(0) &&
    cajasPorImporte.lte(10_000);

  const cabeza = descriptionParts[0] ?? '';
  const cajasImpresas = /^\d{1,3}$/.test(cabeza) ? new Decimal(cabeza) : null;
  const corroborado = limpio && cajasImpresas !== null && cajasImpresas.equals(cajasPorImporte);

  return {
    kilosTotales: null,
    kilosPorCaja: impresos.toString(),
    cajas: corroborado ? Number(cajasPorImporte.toString()) : null,
    precio: precio.value.toString(),
    pesoSugerido: limpio ? porImporte.toString() : null,
  };
}

/**
 * El borde de la tabla, leído como si fuera una columna.
 *
 * Al recortar la zona de artículos entra la línea vertical del marco, y el
 * lector la devuelve como un carácter suelto al final del renglón: «… $
 * <importe 1> y», «… $ <importe 2> |». Esa basura rompía el renglón entero,
 * porque las columnas numéricas finales dejan de ser las últimas y el renglón
 * se descarta: así desaparecía el primero de los dos artículos.
 *
 * Se descarta sólo una cola de uno o dos caracteres **sin ningún dígito**: un
 * resto de marco, nunca un dato. Una palabra entera se deja donde está.
 */
function quitarColaDeBorde(columns: string[]): string[] {
  let fin = columns.length;
  while (fin > 0) {
    const ultima = columns[fin - 1];
    if (ultima.length > 2 || /\d/.test(ultima)) break;
    fin -= 1;
    // Dos pasadas como máximo: más que eso ya no es un borde.
    if (columns.length - fin >= 2) break;
  }
  return fin === columns.length ? columns : columns.slice(0, fin);
}

/**
 * Un dígito suelto del marco, pegado al final de las columnas numéricas.
 *
 * Variante de lo anterior que el filtro de caracteres no alcanza a tapar:
 * cuando el borde se lee como «1» es una columna numérica válida y pasa a ser
 * el importe del renglón. El resultado era un renglón de $ 1 con una
 * bonificación inventada de miles por ciento, en lugar del importe impreso.
 *
 * Se poda sólo si todo esto se cumple a la vez: hay columnas de sobra, la cola
 * es uno o dos dígitos sin signo de moneda ni centavos, la columna anterior sí
 * tiene centavos —tiene forma de importe impreso— y, con la cola afuera,
 * **alguna pareja cantidad × precio da ese importe**. Esa última condición es
 * la que lo hace una comprobación y no una suposición: si no cierra nada, la
 * cola se deja y el renglón se lee como vino.
 */
function quitarDigitoDeBorde(
  trailing: { index: number; value: Decimal; text: string }[],
): { index: number; value: Decimal; text: string }[] {
  if (trailing.length < 5) return trailing;

  const cola = trailing[trailing.length - 1];
  if (!/^\s*\d{1,2}\s*$/.test(cola.text)) return trailing;

  const candidatoAImporte = trailing[trailing.length - 2];
  if (!/[.,]\d{2}\s*$/.test(candidatoAImporte.text)) return trailing;

  const podado = trailing.slice(0, -1);
  const importe = candidatoAImporte.value;
  const candidatas = podado.slice(-4, -1);
  for (const a of candidatas) {
    for (const b of candidatas) {
      if (a === b) continue;
      if (a.value.lte(0) || b.value.lte(0)) continue;
      if (a.value.mul(b.value).minus(importe).abs().lte(CENTAVO)) return podado;
    }
  }
  return trailing;
}

export function parseItemsFromText(text: string): OcrItem[] {
  const items: OcrItem[] = [];
  let lineNumber = 0;

  for (const rawLine of text.split('\n')) {
    const line = rawLine.trim();
    if (line === '' || NOT_AN_ITEM.test(line)) continue;

    const columns = quitarColaDeBorde(splitColumns(line));
    if (columns.length < 4) continue;

    const numbers = numericColumns(columns);
    if (numbers.length < 3) continue;

    // Los importes van al final: se toman las columnas numéricas finales que
    // sean contiguas.
    const todasLasFinales: typeof numbers = [];
    for (let i = numbers.length - 1; i >= 0; i--) {
      const expectedIndex = columns.length - 1 - (numbers.length - 1 - i);
      if (numbers[i].index !== expectedIndex) break;
      todasLasFinales.unshift(numbers[i]);
    }
    const trailing = quitarDigitoDeBorde(todasLasFinales);
    if (trailing.length < 3) continue;

    const firstNumericIndex = trailing[0].index;
    const headColumns = columns.slice(0, firstNumericIndex);
    if (headColumns.length === 0) continue;

    let supplierCode: string | null = null;
    let descriptionParts = headColumns;
    if (/^(\d{2,8}|[A-Z]{1,4}\d{2,8})$/.test(headColumns[0]) && headColumns.length > 1) {
      supplierCode = headColumns[0];
      descriptionParts = headColumns.slice(1);
    }
    const description = descriptionParts.join(' ').replace(/\s{2,}/g, ' ').trim();
    if (description.length < 3) continue;

    /*
     * Qué columna es la cantidad y cuál el precio: se comprueba, no se supone.
     *
     * El orden [cantidad, precio, [bonif], importe] cubre la mayoría de los
     * comprobantes, pero no todos. La factura de ese proveedor trae DOS columnas de
     * cantidad antes del precio —«KGS. x CAJ.» y «TOTAL KILOS»— y tomando las
     * posiciones fijas salía `10 × 20`, que no da el importe impreso.
     *
     * El importe es el último número del renglón y es el dato más confiable:
     * está impreso y es el que después tiene que cerrar contra el neto. Así que
     * se buscan las dos columnas cuyo producto DÉ ese importe. Si ninguna
     * pareja lo da, se cae al orden de siempre: es lo que había, y sirve para
     * los comprobantes donde el importe no es cantidad × precio (un renglón
     * bonificado, por ejemplo).
     *
     * Verificar en vez de suponer es lo que evita cargar un renglón de veinte
     * kilos como si fueran diez, con el importe correcto al lado: un renglón
     * así no lo caza ningún control de totales, porque el total cierra.
     */
    const tail = trailing.slice(-4);
    const importe = tail[tail.length - 1];
    /*
     * Un renglón no cuesta cero.
     *
     * El encabezado de esta factura deja una línea de basura —«A o NN 9 0021
     * 0»— con la forma de un renglón: texto y tres números. Entraba como
     * artículo, con cantidad 9 y precio 21 inventados de la nada. El importe
     * es el dato que decide: si es cero, la línea no es un renglón de compra.
     */
    if (importe.value.lte(0)) continue;
    const candidatas = tail.slice(0, -1);

    let quantity: string | null = null;
    let unitNetPrice: string | null = null;
    let discountPct: string | null = null;
    let grossSubtotal: string | null = importe.value.toString();
    let pieceCountDetectado: number | null = null;
    let kilosPorCajaDetectado: string | null = null;
    let pesoSugerido: string | null = null;

    const parejaQueCierra = (() => {
      for (let i = 0; i < candidatas.length; i++) {
        for (let j = 0; j < candidatas.length; j++) {
          if (i === j) continue;
          const cant = candidatas[i].value;
          const precio = candidatas[j].value;
          if (cant.lte(0) || precio.lte(0)) continue;
          const producto = cant.mul(precio);
          // Un centavo de tolerancia: el redondeo del comprobante es del papel.
          if (producto.minus(importe.value).abs().lte(new Decimal('0.01'))) {
            return { cant, precio, indices: [i, j] };
          }
        }
      }
      return null;
    })();

    /*
     * Cajas, kilos por caja y kilos totales son TRES cosas distintas.
     *
     * Hay comprobantes de mercadería pesada que traen las tres: «4 cajas · 5
     * kg por caja · 20 kg totales». Lo que se compra —y lo que cuesta— son los
     * **kilos totales**; las cajas son el envase y los kilos por caja son la
     * presentación.
     *
     * Usar los kilos por caja como cantidad es el error caro: carga 5 kg donde
     * entraron 20, con el importe correcto al lado. El total del comprobante
     * cierra igual, así que no lo caza ningún control de sumas, y el costo por
     * kilo queda cuatro veces más alto en el historial de precios.
     *
     * Por eso, cuando se reconoce esta forma, la cantidad sale de los kilos
     * totales y **sólo** de ahí. Si los kilos totales no se leyeron, la
     * cantidad queda pendiente: no se la reemplaza por los kilos por caja.
     */
    const porCajas = reconocerCajasYKilos(descriptionParts, description, trailing, importe);
    if (porCajas) {
      quantity = porCajas.kilosTotales;
      unitNetPrice = porCajas.precio;
      pieceCountDetectado = porCajas.cajas;
      kilosPorCajaDetectado = porCajas.kilosPorCaja;
      pesoSugerido = porCajas.pesoSugerido;
    } else if (parejaQueCierra) {
      quantity = parejaQueCierra.cant.toString();
      unitNetPrice = parejaQueCierra.precio.toString();
      /*
       * La bonificación, sólo si quedó justo donde va.
       *
       * En el orden clásico la bonificación es la última columna antes del
       * importe. Si la pareja que cierra usó las dos anteriores y ésa quedó
       * libre, es la bonificación: en Los Calvos, la cantidad por el precio da el importe y
       * el 14 que sobra es el descuento.
       *
       * Si la columna libre está en cualquier otro lugar, NO se toca. En la
       * factura con dos columnas de cantidad la que sobra es «KGS. x CAJ.» = 10,
       * y leerla como bonificación sería inventar un 10 % de descuento que no
       * existe. Una columna sobrante no es un descuento por el solo hecho de
       * sobrar.
       */
      const ultima = parejaQueCierra.indices.includes(candidatas.length - 1)
        ? null
        : candidatas[candidatas.length - 1];
      if (ultima && candidatas.length >= 3) {
        const rate = parseRate(ultima.text);
        discountPct = rate ? rate.toString() : null;
      }
    } else if (tail.length >= 4) {
      quantity = tail[0].value.toString();
      unitNetPrice = tail[1].value.toString();
      const rate = parseRate(tail[2].text);
      discountPct = rate ? rate.toString() : null;
      grossSubtotal = tail[3].value.toString();
    } else {
      quantity = tail[0].value.toString();
      unitNetPrice = tail[1].value.toString();
      grossSubtotal = tail[2].value.toString();
    }

    /*
     * Una compra de cero unidades por un importe que no es cero no existe.
     *
     * La línea de condiciones de pago —«CONTADO EFECTIVO 0000 az 7802»— tiene
     * la forma de un renglón y entraba como artículo «CONTADO EFECTIVO», con
     * cantidad 0, precio 32 e importe 7.802 sacados de las columnas de
     * vendedor y cliente. Es distinto de la cantidad pendiente de revisar: ahí
     * la cantidad es null porque no se leyó, acá se leyó y dice cero.
     */
    if (quantity !== null && new Decimal(quantity).lte(0)) continue;

    /*
     * La columna de cajas no es parte del nombre del artículo.
     *
     * Queda pegada adelante porque en el papel está entre el código y la
     * descripción, y el analizador no sabía qué era. Ahora que se reconoció,
     * se la saca: la descripción es lo que después busca el artículo en el
     * catálogo, y «4 NOMBRE DEL ARTICULO» no encuentra a «NOMBRE DEL
     * ARTICULO».
     */
    let descripcionFinal = description;
    if (pieceCountDetectado !== null) {
      const sinCajas = description.replace(
        new RegExp(`^${pieceCountDetectado}\\s+(?=\\D)`),
        '',
      );
      if (sinCajas.length >= 3) descripcionFinal = sinCajas;
    }

    lineNumber += 1;
    items.push({
      lineNumber,
      supplierCode,
      description: descripcionFinal,
      quantity,
      unit: /\b(un|uni|unid|unidades|bandejas?|latas?|cajas?)\b/i.test(description)
        ? 'UNIT'
        : 'KG',
      pieceCount: pieceCountDetectado,
      totalWeightKg: quantity,
      /*
       * Lo que se pudo calcular, dicho como sugerencia y no como dato.
       *
       * Cuando faltan los kilos totales pero se leyeron las cajas y los kilos
       * por caja, su producto es una estimación razonable del peso. Razonable
       * no es lo mismo que leído: va aparte, para que alguien la confirme
       * mirando el papel, y NUNCA ocupa el lugar de la cantidad.
       */
      pesoSugeridoKg: pesoSugerido,
      kilosPorCaja: kilosPorCajaDetectado,
      unitNetPrice,
      grossSubtotal,
      discountPct,
      discountAmount: null,
      netAmount: null,
      ivaRate: null,
    });
  }

  return items;
}

export function parseDocumentFromText(text: string) {
  return {
    header: parseHeaderFromText(text),
    items: parseItemsFromText(text),
    summary: parseSummaryFromText(text),
  };
}
