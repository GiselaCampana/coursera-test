import { Decimal, parseRate } from '@/lib/money';
import { parseArDate, toISODate } from '@/lib/datetime';
import { esNotaDeCredito } from '@/lib/ocr/text-parser';
import type { OcrHeader, OcrItem, OcrSummary, OcrTaxLine } from '@/lib/ocr/types';
import type {
  AnalisisComprobante,
  AnalizadorComprobante,
  TextosComprobante,
} from '@/lib/ocr/parsers/tipos';

/**
 * Analizador del formato Finnegans.
 *
 * Es el que imprime Frigorífico Jerona, pero **no es de Jerona**: es el de un
 * sistema de facturación que usan varios proveedores. Por eso este analizador no
 * escribe ningún nombre a mano —lee el del emisor de la cabecera— y se reconoce
 * por la forma del comprobante y no por quién lo firma. Atribuir una factura al
 * proveedor equivocado es el peor error que puede cometer esta lectura: queda
 * con el plazo de pago, las tasas y la cuenta corriente de otro, y no se parece
 * a un error.
 *
 * Forma de la tabla:
 *
 *                                                   Alicuota  Subtotal c/
 *   Producto         Descripción   Cantidad Unidad    Precio   Subtotal  IVA    IVA
 *   Salame cantimpalo                 4.90   Kilos 9482.3396 46,463.46  21.00 % 56,220.79
 *
 * y un pie de una sola línea:
 *
 *   Neto Gravado: $ 2,394,792.77 IVA: $ 502,906.50 Otros tributos: $ 0.00
 *   Exento: $ 0.00      Total: $ 2,897,699.27
 *
 * Tres cosas de este formato rompen al analizador genérico, y son justamente
 * las que este resuelve:
 *
 *  - **Los números están en convención inglesa**: el punto es decimal y la coma
 *    es de miles. «46,463.46» son cuarenta y seis mil, no cuarenta y seis con
 *    cuarenta y seis mil. Leído con la convención argentina cada importe de la
 *    factura queda mil veces mal, y lo peor es que queda *coherente*: el genérico
 *    reconocía dos renglones de trece y en los dos tomaba el precio por cantidad
 *    y el 21 % de IVA por un descuento.
 *
 *  - **La columna «Descripción» viene vacía** y el detalle está en «Producto»,
 *    con «Unidad» —la palabra «Kilos»— metida entre dos columnas numéricas. Un
 *    analizador que reparta por columnas se pierde; acá el renglón se reconoce
 *    por su forma completa, de la cantidad al subtotal con IVA, así que no hay
 *    ninguna duda sobre quién es cada número.
 *
 *  - **El pie trae el neto gravado y el total en la misma línea**, y el
 *    genérico se quedaba con el total como si fuera el neto. Eso infla el costo
 *    de cada artículo un 21 % y no lo ve ningún control, porque la factura
 *    cierra igual.
 *
 * Lo que no hace, como todos: tocar un importe para que la cuenta cierre. El
 * renglón que no cierra se informa y el control lo bloquea.
 */

/** Unidades que imprime este formato, y a qué equivalen acá. */
const UNIDADES: { patron: RegExp; unidad: 'KG' | 'UNIT' }[] = [
  { patron: /^kilos?$|^kgs?$/i, unidad: 'KG' },
  { patron: /^unidades?$|^unid\.?$|^un\.?$|^u\.?$/i, unidad: 'UNIT' },
];

/**
 * Un renglón de la tabla, de punta a punta.
 *
 * Se exige la fila **entera** —descripción, cantidad, unidad, precio, subtotal,
 * alícuota y subtotal con IVA— y por eso no hace falta adivinar qué columna es
 * cada número. Entre las numéricas se acepta un solo espacio: en esta factura
 * «13481.9993 39,097.80» viene así, pegado, y partir por espacios anchos dejaría
 * los dos números en una sola columna que no es un número.
 *
 * La descripción es codiciosa a propósito. Si el nombre del artículo tuviera
 * adentro algo con forma de cantidad y unidad —«Queso 3 Kilos»—, la versión
 * perezosa cortaría ahí y dejaría la mitad del nombre adentro de los números.
 */
const NUMERO = String.raw`\d{1,3}(?:,\d{3})*(?:\.\d+)?|\d+(?:\.\d+)?`;
const RENGLON = new RegExp(
  String.raw`^(?<descripcion>.+?)\s{2,}` +
    String.raw`(?<cantidad>${NUMERO})\s+` +
    String.raw`(?<unidad>[A-Za-zÁÉÍÓÚÜÑáéíóúüñ.]+)\s+` +
    String.raw`(?<precio>${NUMERO})\s+` +
    String.raw`(?<subtotal>${NUMERO})\s+` +
    String.raw`(?<alicuota>${NUMERO})\s*%\s+` +
    String.raw`(?<conIva>${NUMERO})\s*$`,
);

/**
 * Lo que se sabe que no es un renglón.
 *
 * La fila de títulos de la tabla no llega nunca a `RENGLON` —no tiene la forma—,
 * pero el pie sí podría: «Neto Gravado: $ … IVA: $ …» es una línea con muchos
 * números. Se corta antes.
 */
const NO_ES_RENGLON = /^(producto\b|son\s*:|neto\s+gravado|iva\s+\d|cae\s*:|fecha\s+de\s+vto)/i;

/**
 * Renglones de la cabecera que son sólo una etiqueta, no el nombre de nadie.
 *
 * Se compara el renglón **entero**, y no su comienzo, por un motivo concreto: la
 * letra del comprobante viene sola en su línea —«A»—, y una regla que mirara
 * nada más el principio dejaría afuera a cualquier proveedor cuyo nombre empiece
 * con A, B, C, E o M. «ALIMENTOS DEL SUR SRL» se quedaba sin nombre por esa
 * razón.
 */
const SOLO_UNA_ETIQUETA =
  /^(?:factura|remito|nota\s+de\s+cr[eé]dito|presupuesto|original|duplicado|triplicado|[ABCEM]|responsable\s+inscripto|iva\s+responsable.*|monotributista|exento)$/i;

/** Renglones que empiezan con una etiqueta del formulario y traen el dato al lado. */
const EMPIEZA_CON_ETIQUETA =
  /^(?:cod\.?|c[oó]digo|n[uú]mero|numero|fecha|c\.?\s?u\.?\s?i\.?\s?t\.?|ing\.?\s*brutos|ingresos\s+brutos|inic\.?\s*act|cond\.?|moneda|domicilio|direcci[oó]n|sr\.?|se[nñ]or(?:es)?|tel\.?|tel[eé]fono|p[aá]gina|remitos?|vendedor|transporte)\b/i;

/**
 * Dónde termina la cabecera del emisor y empieza la del cliente.
 *
 * Importa para dos datos que de otro modo salen cruzados: el nombre y el CUIT.
 * Este formato imprime los dos CUIT con casi la misma etiqueta —el del emisor
 * con dos puntos y el del cliente sin ellos—, así que distinguirlos por la
 * puntuación sería frágil. Se distinguen por dónde están: el del emisor está
 * arriba, en el recuadro fiscal; el del cliente, del «Sr. (es):» para abajo.
 */
const EMPIEZA_EL_CLIENTE = /^(sr\.?\s*\(?es\)?\s*:|se[nñ]or(?:es)?\s*:|cliente\s*:|c[oó]digo\s*:)/i;

export const analizadorFinnegans: AnalizadorComprobante = {
  codigo: 'finnegans',
  nombre: 'Formato Finnegans',

  reconoce(textos: TextosComprobante): number {
    const texto = `${textos.encabezado ?? ''}\n${textos.completo}\n${textos.resumen ?? ''}`;
    let puntaje = 0;

    /*
     * El pie de una sola línea es la huella del formato.
     *
     * Ningún otro de los comprobantes que entran acá pone el neto gravado, el
     * IVA, los otros tributos, el exento y el total en el mismo renglón.
     */
    if (/neto\s+gravado\s*:/i.test(texto) && /otros\s+tributos\s*:/i.test(texto)) puntaje += 0.5;
    // La cabecera con las dos columnas que el genérico no sabe leer.
    if (/alicuota/i.test(texto) && /subtotal\s*c\s*\/\s*\s*iva/i.test(texto)) puntaje += 0.25;
    if (/\bproducto\b/i.test(texto) && /\bunidad\b/i.test(texto)) puntaje += 0.1;
    // Y los datos fiscales que imprime este sistema y casi ningún otro.
    if (/inic\.?\s*act\s*:/i.test(texto)) puntaje += 0.1;
    if (/ing\.?\s*brutos\s*:/i.test(texto)) puntaje += 0.05;

    /*
     * Sin un renglón que se lea entero no hay analizador.
     *
     * Reconocer el formato y después no sacar ningún artículo es peor que no
     * reconocerlo: el genérico, con otras reglas, podría sacar alguno. Así que
     * el puntaje se gana recién cuando la tabla se deja leer.
     */
    if (puntaje > 0 && contarRenglones(textos.articulos || textos.completo) === 0) return 0;

    return Math.min(1, puntaje);
  },

  analizar(textos: TextosComprobante): AnalisisComprobante {
    const observaciones: string[] = [];
    const header = analizarEncabezado(textos.encabezado || textos.completo);
    const { items, avisos } = analizarArticulos(textos.articulos || textos.completo);
    observaciones.push(...avisos);

    const summary = analizarPie(textos.resumen || textos.completo);

    if (items.length === 0) {
      observaciones.push('No se reconoció ningún renglón en la tabla de artículos.');
    }

    /*
     * El control que este formato permite hacer y conviene hacer acá: los
     * subtotales de los renglones tienen que sumar el neto gravado impreso.
     *
     * No hay bonificaciones ni descuentos en el medio, así que la igualdad es
     * exacta y delata el renglón que falta. Un comprobante al que se le perdió
     * una fila cierra igual contra el total —el total lo da el pie— y la
     * diferencia aparecería recién en el costo de los artículos que sí se
     * leyeron.
     */
    const neto = summary.netTotal ? new Decimal(summary.netTotal) : null;
    if (neto && items.length > 0) {
      const suma = items.reduce(
        (acumulado, item) => acumulado.plus(new Decimal(item.grossSubtotal ?? '0')),
        new Decimal(0),
      );
      const diferencia = suma.minus(neto).abs();
      if (diferencia.gt('0.05')) {
        observaciones.push(
          `Los ${items.length} renglones suman ${suma.toFixed(2)} y el neto gravado impreso ` +
            `es ${neto.toFixed(2)}: faltan ${diferencia.toFixed(2)}. Hay que revisarlo.`,
        );
      }
    }

    return { header, items, summary, observaciones };
  },
};

/**
 * Un número de este formato, en convención inglesa.
 *
 * Acá **no** se usa `parseArNumber`: la coma es de miles y el punto es decimal,
 * al revés que en el resto de los comprobantes. Se exige que la escritura sea la
 * correcta —grupos de tres cifras después de cada coma— y si no lo es se
 * devuelve null, que es lo que corresponde: el número no se adivina.
 *
 * No hay reparación de dígitos del OCR, y es a propósito. Este formato llega por
 * la capa de texto del PDF, donde los caracteres son los que el emisor escribió;
 * cambiar una «S» por un 5 ahí no corrige una confusión del reconocimiento sino
 * que altera un dato.
 */
export function parseNumeroIngles(texto: string): Decimal | null {
  const limpio = texto.trim().replace(/[$\s]/g, '').replace(/%$/, '');
  if (limpio === '') return null;
  if (!/^\d{1,3}(,\d{3})*(\.\d+)?$/.test(limpio) && !/^\d+(\.\d+)?$/.test(limpio)) return null;
  const valor = new Decimal(limpio.replace(/,/g, ''));
  return valor.isFinite() ? valor : null;
}

/** Cuántas filas de la tabla se leen enteras, para decidir si el formato aplica. */
function contarRenglones(texto: string): number {
  let cuantas = 0;
  for (const cruda of texto.split('\n')) {
    if (leerRenglon(cruda) !== null) cuantas += 1;
  }
  return cuantas;
}

interface RenglonLeido {
  descripcion: string;
  cantidad: Decimal;
  unidad: 'KG' | 'UNIT' | null;
  precio: Decimal;
  subtotal: Decimal;
  alicuota: Decimal | null;
  conIva: Decimal;
}

/** Interpreta una línea como fila de la tabla, o devuelve null. */
function leerRenglon(cruda: string): RenglonLeido | null {
  const linea = cruda.trim();
  if (linea === '' || NO_ES_RENGLON.test(linea)) return null;

  const encontrado = RENGLON.exec(linea);
  if (!encontrado?.groups) return null;
  const g = encontrado.groups;

  const descripcion = g.descripcion.replace(/\s{2,}/g, ' ').trim();
  // Un renglón sin nombre no es un renglón: es un jirón del pie o de la cabecera.
  if (descripcion.length < 3 || !/[A-Za-zÁÉÍÓÚÑáéíóúñ]{3}/.test(descripcion)) return null;

  const cantidad = parseNumeroIngles(g.cantidad);
  const precio = parseNumeroIngles(g.precio);
  const subtotal = parseNumeroIngles(g.subtotal);
  const conIva = parseNumeroIngles(g.conIva);
  if (!cantidad || !precio || !subtotal || !conIva) return null;
  if (!cantidad.gt(0) || !subtotal.gt(0)) return null;

  const unidad = UNIDADES.find((u) => u.patron.test(g.unidad))?.unidad ?? null;
  // La palabra del medio tiene que ser una unidad. Si no lo es, lo que se
  // capturó no es esta tabla y confundir sus columnas sería peor que saltearla.
  if (unidad === null) return null;

  return {
    descripcion,
    cantidad,
    unidad,
    precio,
    subtotal,
    alicuota: parseNumeroIngles(g.alicuota),
    conIva,
  };
}

function analizarArticulos(texto: string): { items: OcrItem[]; avisos: string[] } {
  const items: OcrItem[] = [];
  const avisos: string[] = [];
  const vistos = new Set<string>();

  for (const cruda of texto.split('\n')) {
    const renglon = leerRenglon(cruda);
    if (renglon === null) continue;

    /*
     * Una lectura puede traer la misma fila dos veces —la tabla se lee por
     * franjas que se solapan, y un PDF de varias páginas repite la cabecera—.
     * Se unifica por el renglón completo: dos artículos iguales con la misma
     * cantidad y el mismo importe son el mismo renglón leído dos veces.
     */
    const huella = `${renglon.descripcion}|${renglon.cantidad}|${renglon.subtotal}`;
    if (vistos.has(huella)) continue;
    vistos.add(huella);

    const numero = items.length + 1;

    /*
     * El control del renglón: cantidad × precio tiene que dar el subtotal.
     *
     * La tolerancia no es por desconfianza del papel sino por su aritmética: el
     * precio impreso ya viene redondeado a cuatro decimales, así que el
     * producto puede quedar a unos milésimos del subtotal. En esta factura el
     * renglón de 176 kilos difiere en medio centavo, porque el emisor lo sacó
     * del subtotal con IVA y no al revés. Un centavo de margen alcanza; un
     * renglón mal leído se va por mucho más que eso.
     */
    const esperado = renglon.cantidad.times(renglon.precio);
    if (esperado.minus(renglon.subtotal).abs().gt('0.05')) {
      avisos.push(
        `Renglón ${numero} (${renglon.descripcion}): ${renglon.cantidad.toString()} × ` +
          `${renglon.precio.toString()} da ${esperado.toFixed(2)} y el subtotal impreso es ` +
          `${renglon.subtotal.toFixed(2)}. Hay que releerlo.`,
      );
    }

    const tasa = renglon.alicuota ? parseRate(renglon.alicuota.toString()) : null;

    items.push({
      lineNumber: numero,
      // Este formato no imprime código de artículo del proveedor.
      supplierCode: null,
      description: renglon.descripcion,
      quantity: renglon.cantidad.toString(),
      unit: renglon.unidad,
      pieceCount: null,
      totalWeightKg: renglon.unidad === 'KG' ? renglon.cantidad.toString() : null,
      kilosPorCaja: null,
      pesoSugeridoKg: null,
      unitNetPrice: renglon.precio.toString(),
      /*
       * El subtotal impreso es el neto del renglón: en este formato no hay
       * columna de bonificación, así que el bruto y el neto son el mismo número
       * y alcanza con dejar uno. `netAmount` queda en null y el costeo lo deriva
       * del bruto sin descuento, que es exactamente esto.
       */
      grossSubtotal: renglon.subtotal.toString(),
      discountPct: null,
      discountAmount: null,
      netAmount: null,
      // La alícuota está impresa renglón por renglón: se lee, no se supone.
      ivaRate: tasa ? tasa.toString() : null,
    });
  }

  return { items, avisos };
}

function analizarEncabezado(texto: string): OcrHeader {
  const lineas = texto.split('\n');
  const dondeEmpiezaElCliente = lineas.findIndex((l) => EMPIEZA_EL_CLIENTE.test(l.trim()));
  const zonaDelEmisor = (
    dondeEmpiezaElCliente >= 0 ? lineas.slice(0, dondeEmpiezaElCliente) : lineas
  ).join('\n');

  const header: OcrHeader = {
    docType: esNotaDeCredito(texto)
      ? 'NOTA_CREDITO'
      : /\bremito\b/i.test(texto) && !/\bfactura\b/i.test(texto)
        ? 'REMITO'
        : 'FACTURA',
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

  /*
   * La letra viene sola en su renglón, debajo de «FACTURA» y encima del
   * «Cod.: 001» del tipo de comprobante. No se la busca pegada a la palabra
   * «FACTURA» porque en este formato nunca lo está.
   */
  const letra = lineas.find((l) => /^[ABCEM]$/.test(l.trim()));
  if (letra) header.letter = letra.trim().toUpperCase();
  else {
    const pegada = texto.match(/\bfactura\s+([ABCEM])\b/i);
    if (pegada) header.letter = pegada[1].toUpperCase();
  }

  // «Numero:    0006-00014730»
  const numero = texto.match(/n[uú]mero\s*:?\s*(\d{4,5})\s*-\s*(\d{6,9})/i);
  if (numero) {
    header.pointOfSale = numero[1].padStart(4, '0');
    header.number = numero[2].padStart(8, '0');
  } else {
    const suelto = texto.match(/\b(\d{4,5})\s*-\s*(\d{7,9})\b/);
    if (suelto) {
      header.pointOfSale = suelto[1].padStart(4, '0');
      header.number = suelto[2].padStart(8, '0');
    }
  }
  if (header.pointOfSale && header.number) {
    header.fullNumber = `${header.pointOfSale}-${header.number}`;
  }

  /*
   * La fecha de emisión, y sólo esa.
   *
   * El comprobante trae tres fechas más —inicio de actividades, vencimiento del
   * CAE y a veces el vencimiento del pago—, así que se busca la etiqueta
   * «Fecha:» exacta y no la primera fecha del texto. «Inic. Act: 28/07/1976»
   * como fecha de emisión mandaría la factura a 1976.
   */
  const fecha = texto.match(/(?:^|\n)\s*fecha\s*:\s*(\d{1,2}[/\-.]\d{1,2}[/\-.]\d{2,4})/i);
  const analizada = fecha ? parseArDate(fecha[1]) : null;
  if (analizada) header.issueDate = toISODate(analizada);

  /*
   * El CUIT del emisor es el que está arriba del bloque del cliente.
   *
   * Hay dos en el papel y se parecen: el de quien factura y el de Gisela. Tomar
   * el equivocado deja la factura atribuida a un proveedor que no existe, o peor,
   * a ella misma.
   */
  const cuit = zonaDelEmisor.match(/c\.?\s?u\.?\s?i\.?\s?t\.?\s*:?\s*(\d{2}-?\d{8}-?\d)/i);
  if (cuit) header.cuit = normalizarCuit(cuit[1]);

  const emisor = nombreDelEmisor(zonaDelEmisor);
  if (emisor) {
    header.supplierName = emisor;
    header.legalName = emisor;
  }

  return header;
}

/** «30-50255757-9», siempre con los guiones donde van. */
function normalizarCuit(crudo: string): string {
  const digitos = crudo.replace(/\D/g, '');
  if (digitos.length !== 11) return crudo;
  return `${digitos.slice(0, 2)}-${digitos.slice(2, 10)}-${digitos.slice(10)}`;
}

/**
 * El nombre de quien emite, de la cabecera.
 *
 * Es la primera línea del recuadro de la izquierda que no sea una etiqueta del
 * formulario. Se exige que tenga letras de verdad y no sólo números, y se la
 * corta antes del bloque del cliente: abajo de «Sr. (es):» está el nombre de
 * quien compra, que es justo el que no hay que poner.
 */
function nombreDelEmisor(zona: string): string | null {
  for (const cruda of zona.split('\n')) {
    const linea = cruda.trim();
    if (linea === '') continue;
    if (SOLO_UNA_ETIQUETA.test(linea) || EMPIEZA_CON_ETIQUETA.test(linea)) continue;
    // Una dirección no es un nombre: empieza por calle y número.
    if (/^(av\.?|avda\.?|calle|ruta|km\b)/i.test(linea)) continue;
    if (/^\(\d{4}\)/.test(linea)) continue;
    const letras = linea.replace(/[^A-Za-zÁÉÍÓÚÜÑáéíóúüñ]/g, '');
    if (letras.length < 5) continue;
    return linea.replace(/\s{2,}/g, ' ');
  }
  return null;
}

/**
 * Las etiquetas del pie, con el importe que viene detrás de cada una.
 *
 * Están todas en la misma línea, así que no sirve «el último número del
 * renglón»: hay que ir a buscar el que sigue a cada etiqueta. Esa es la
 * diferencia que hacía que el genérico tomara el total por neto gravado.
 */
const ETIQUETAS_DEL_PIE: { campo: keyof OcrSummary; patron: RegExp }[] = [
  { campo: 'netTotal', patron: /neto\s+gravado\s*:?\s*\$?\s*([\d,]+\.?\d*)/i },
  { campo: 'total', patron: /total\s*:?\s*\$?\s*([\d,]+\.?\d*)/i },
];

function analizarPie(texto: string): OcrSummary {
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

  for (const cruda of texto.split('\n')) {
    const linea = cruda.trim();
    if (linea === '') continue;

    for (const { campo, patron } of ETIQUETAS_DEL_PIE) {
      if (summary[campo] != null) continue;
      const encontrado = linea.match(patron);
      if (!encontrado) continue;
      const valor = parseNumeroIngles(encontrado[1]);
      if (valor) (summary[campo] as string | null) = valor.toString();
    }

    /*
     * El IVA discriminado, con su alícuota.
     *
     * Viene de dos maneras en el mismo comprobante: arriba del pie como
     * «IVA 21:   502,906.50», con la tasa en la etiqueta, y adentro de la línea
     * de totales como «IVA: $ 502,906.50», sin ella. Se prefiere la primera,
     * que dice la tasa; la segunda sirve de respaldo cuando esa línea no está.
     */
    const conTasa = linea.match(/^iva\s*(\d{1,2}(?:[.,]\d{1,2})?)\s*:?\s*\$?\s*([\d,]+\.?\d*)/i);
    if (conTasa) {
      const importe = parseNumeroIngles(conTasa[2]);
      const tasa = parseRate(conTasa[1].replace(',', '.'));
      if (importe) {
        summary.ivaLines = [lineaImpuesto('IVA', tasa, importe)];
      }
      continue;
    }

    if ((summary.ivaLines ?? []).length === 0) {
      const suelto = linea.match(/(?:^|\s)iva\s*:\s*\$?\s*([\d,]+\.?\d*)/i);
      const importe = suelto ? parseNumeroIngles(suelto[1]) : null;
      if (importe && importe.gt(0)) {
        summary.ivaLines = [lineaImpuesto('IVA', null, importe)];
      }
    }

    /*
     * «Otros tributos» es la casilla donde este formato pone las percepciones.
     *
     * Casi siempre viene en cero, y en cero no se agrega ninguna línea: una
     * percepción de cero pesos no existe y figurarla llenaría la pantalla de
     * ruido.
     */
    const tributos = linea.match(/otros\s+tributos\s*:?\s*\$?\s*([\d,]+\.?\d*)/i);
    if (tributos) {
      const importe = parseNumeroIngles(tributos[1]);
      if (importe && importe.gt(0)) {
        summary.perceptionLines = [lineaImpuesto('Otros tributos', null, importe)];
      }
    }
  }

  summary.ivaTotal = sumar(summary.ivaLines);
  summary.perceptionsTotal = sumar(summary.perceptionLines);
  return summary;
}

function lineaImpuesto(etiqueta: string, tasa: Decimal | null, importe: Decimal): OcrTaxLine {
  return { label: etiqueta, rate: tasa ? tasa.toString() : null, amount: importe.toString() };
}

function sumar(lineas: OcrTaxLine[] | undefined): string | null {
  if (!lineas || lineas.length === 0) return null;
  let total = new Decimal(0);
  for (const linea of lineas) total = total.plus(new Decimal(linea.amount));
  return total.toString();
}
