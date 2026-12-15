import {
  Decimal,
  ZERO,
  formatARS,
  formatQty,
  money,
  roundingTolerance,
  toDecimal,
  type MoneyInput,
} from '@/lib/money';
import { summarizeItems, type CostedItem } from '@/lib/domain/costing';
import type { Conciliacion } from '@/lib/domain/conciliacion';
import {
  CODIGO_LECTURA_UTILIZABLE,
  MENSAJE_LECTURA_INSUFICIENTE,
  evaluarLecturaUtilizable,
  type SenalesDeLectura,
} from '@/lib/domain/lectura-utilizable';

export type CheckSeverity = 'OK' | 'WARN' | 'ERROR';
export type CheckState = 'OK' | 'RECONCILIADO' | 'DIFERENCIA' | 'PENDIENTE';

export interface CheckResult {
  code: string;
  label: string;
  severity: CheckSeverity;
  message: string;
  expected?: string;
  actual?: string;
  difference?: string;
  /** El comprobante no imprime el dato: el control no se pudo hacer. */
  skipped?: boolean;
}

export interface PrintedSummary {
  grossSubtotal?: MoneyInput;
  discountTotal?: MoneyInput;
  netTotal?: MoneyInput;
  ivaTotal?: MoneyInput;
  perceptionsTotal?: MoneyInput;
  total?: MoneyInput;
  lineCount?: number | null;
  netWeightKg?: MoneyInput;
  totalUnits?: MoneyInput;
}

export interface SupplierTaxExpectation {
  ivaRate?: MoneyInput;
  iibbRate?: MoneyInput;
}

export interface ValidationInput {
  items: CostedItem[];
  /**
   * Qué comprobante es: `FACTURA`, `REMITO` o `NOTA_CREDITO`.
   *
   * Hace falta para un solo control, `MERCADERIA_SIN_IMPORTE`, y por una razón
   * que el propio mensaje de ese control dice: un remito **no trae importes**,
   * la mercadería entra con el comprobante que los trae. Sin este dato el
   * control rechazaba todo remito sin precios, que es la forma normal de un
   * remito.
   *
   * Apareció al unir las dos ramas: el control es de la línea de Compras y la
   * recepción de Stock ERP se apoya en remitos sin importes, así que las dos
   * conductas eran correctas por separado y se contradecían juntas.
   *
   * Opcional porque los demás controles no lo usan y no quiero obligar a todos
   * los llamadores a declararlo: sin él, el control se aplica como antes.
   */
  docType?: string;
  printed: PrintedSummary;
  supplierRules?: SupplierTaxExpectation;
  /** Cantidad de lecturas que hizo falta. >1 y sin errores => amarillo. */
  attempts?: number;
  /**
   * Cuántas filas se vieron en la imagen, contadas sobre los renglones que
   * devolvió el OCR de la página completa antes de interpretarlos.
   *
   * Es una medida independiente del analizador: dice cuántas filas hay en el
   * papel, no cuántas se pudieron entender. La diferencia entre las dos es
   * justamente lo que hay que detectar.
   */
  filasEnLaImagen?: number | null;
  /**
   * Centavos que se conciliaron antes de validar, si se conciliaron.
   *
   * Llega ya resuelta desde `conciliarCentavos`: acá sólo se deja constancia en
   * el informe. No cambia ningún control ni el estado del semáforo.
   */
  reconciliation?: Conciliacion | null;
  /**
   * Cómo salió la lectura, para poder frenar una foto que no se pudo leer.
   *
   * Va acá y no en un control aparte porque `canSave` se decide en un solo
   * lugar: si esto viviera afuera, habría dos criterios para lo mismo y tarde o
   * temprano dirían cosas distintas.
   */
  lectura?: SenalesDeLectura | null;
}

export interface ValidationReport {
  state: CheckState;
  /** Sólo se puede guardar como controlado si esto es true. */
  canSave: boolean;
  checks: CheckResult[];
  computed: {
    itemCount: number;
    grossSubtotal: string;
    discountAmount: string;
    netAmount: string;
    ivaAmount: string;
    perceptionAmount: string;
    /**
     * Las percepciones abiertas por etiqueta, en el orden del comprobante.
     *
     * El resumen las muestra por separado —"Percepción IVA RG 5329" y
     * "Percepción IIBB Buenos Aires"— porque así están impresas y así se
     * pueden contrastar. Un único "Percepciones" no se compara con nada.
     */
    perceptionsByLabel: { label: string; amount: string }[];
    /**
     * Los centavos de redondeo entre la suma de los renglones y el neto impreso.
     *
     * El costo final se arma sobre los importes del pie, que son la fuente de
     * verdad, así que cuando los renglones quedan a unos centavos hay que decir
     * dónde están: sin este renglón el resumen mostraría un total que no se
     * puede reconstruir sumando lo que está arriba.
     */
    netRounding: string;
    totalCost: string;
    totalQuantityKg: string;
    totalUnits: string;
    /** Cuántos artículos van por kilo y cuántos por unidad. */
    kgItemCount: number;
    unitItemCount: number;
  };
  errorCount: number;
  warningCount: number;
  /**
   * Centavos conciliados automáticamente, con el detalle de qué se cambió.
   *
   * Queda guardado con el comprobante —el informe se persiste entero— así que
   * el importe que se leyó de la foto, el que quedó y la diferencia se pueden
   * consultar después junto a la imagen del comprobante.
   */
  reconciliation?: Conciliacion | null;
  /**
   * Cómo salió la lectura, para poder frenar una foto que no se pudo leer.
   *
   * Va acá y no en un control aparte porque `canSave` se decide en un solo
   * lugar: si esto viviera afuera, habría dos criterios para lo mismo y tarde o
   * temprano dirían cosas distintas.
   */
  lectura?: SenalesDeLectura | null;
}

const present = (v: MoneyInput): boolean =>
  v !== null && v !== undefined && !(typeof v === 'string' && v.trim() === '');

function compare(opts: {
  code: string;
  label: string;
  expected: Decimal;
  actual: Decimal;
  tolerance: Decimal;
  format: (d: Decimal) => string;
  okMessage: string;
  failMessage: (diff: Decimal) => string;
  severityOnFail?: CheckSeverity;
}): CheckResult {
  const diff = opts.actual.minus(opts.expected);
  const ok = diff.abs().lte(opts.tolerance);
  return {
    code: opts.code,
    label: opts.label,
    severity: ok ? 'OK' : (opts.severityOnFail ?? 'ERROR'),
    message: ok ? opts.okMessage : opts.failMessage(diff),
    expected: opts.format(opts.expected),
    actual: opts.format(opts.actual),
    difference: opts.format(diff),
  };
}

function skipped(code: string, label: string, message: string): CheckResult {
  return { code, label, severity: 'OK', message, skipped: true };
}

/**
 * Autocontroles contables del comprobante.
 *
 * El criterio central: las reglas impositivas del proveedor sirven para
 * controlar, nunca para tapar una base incompleta. Que el IVA sea exactamente
 * el 21 % del neto leído no alcanza si ese neto no coincide con el impreso.
 */
/**
 * Cuánto puede apartarse `cantidad × precio` del importe impreso.
 *
 * Acá **no** va la tolerancia contable de max($1, 0,5 %). Esa existe para los
 * totales, donde el redondeo renglón por renglón se acumula de verdad. Un
 * renglón es otra cosa: es una multiplicación impresa, y el único margen
 * legítimo es el redondeo. Si el precio unitario viene redondeado a dos
 * decimales, su error es de medio centavo y se multiplica por la cantidad; el
 * importe impreso agrega su propio medio centavo.
 *
 * La diferencia importa: con el 0,5 % un "10,90" leído como "10,909" —que es
 * el error típico del OCR, un dígito de más al final de la columna— pasa el
 * control sin que nadie se entere, y el comprobante cierra en verde con la
 * cantidad equivocada. Con el margen del redondeo, no pasa.
 */
function lineProductTolerance(item: { quantity: Decimal }): Decimal {
  return item.quantity.abs().times('0.005').plus('0.02');
}

/**
 * Lo que el redondeo puede justificar, y nada más.
 *
 * Antes estos controles usaban `roundingTolerance`, que admite el mayor entre
 * un peso y **el 0,5 % del importe de referencia**. Sobre una factura de
 * $474.800 eso son $1.822,91 de diferencia aceptada sin preguntar, y por ahí se
 * coló un caso real: el OCR leyó $39.483,20 en un renglón donde el papel decía
 * $39.463,20, el detalle sumó veinte pesos de más y el comprobante entró en
 * verde. Veinte pesos es el 0,0055 % de esa factura; el control no tenía forma
 * de verlo.
 *
 * El problema no es que el 0,5 % sea grande: es que un porcentaje del total no
 * mide nada que ocurra de verdad. Lo que el redondeo produce, en cambio, se
 * deriva de cómo se arma un renglón. Cada uno pasa por tres redondeos a dos
 * decimales, y cada redondeo se aparta hasta medio centavo del valor exacto:
 *
 *   bruto     = redondear(cantidad × precio)
 *   descuento = redondear(bruto × bonificación)
 *   neto      = redondear(bruto − descuento)
 *
 * Son hasta un centavo y medio por renglón, así que N renglones acumulan hasta
 * 0,015 × N. El neto impreso del pie es a su vez un número redondeado, que
 * agrega medio centavo más. De ahí sale la cuenta: el número no está elegido
 * para que pase ninguna factura en particular.
 *
 * Que la derivación es la correcta lo confirma el caso más exigente que hay en
 * las pruebas. La factura de Errecalde tiene veintitrés renglones con
 * bonificación por renglón y su detalle queda a **$0,33** del neto impreso,
 * contra un tope derivado de $0,35. Entra, y entra por poco, que es exactamente
 * como tiene que entrar algo que es redondeo y no otra cosa.
 *
 * Una diferencia mayor no es redondeo: es un dígito mal leído, un renglón que
 * falta o un importe que nadie pudo establecer, y las tres cosas tienen que
 * quedar a la vista. Para los centavos de un renglón suelto ya está
 * `conciliarCentavos`, que los corrige con la cuenta del propio renglón y deja
 * constancia; lo de acá es el resto, el que se reparte entre todos y no se le
 * puede atribuir a ninguno.
 *
 * El piso de cinco centavos existe para que un comprobante de uno o dos
 * renglones no quede trabado por una diferencia de medio centavo.
 */
/**
 * **El margen de redondeo de un renglón, y si su importe impreso lo respeta.**
 *
 * El proveedor calcula con un precio de más decimales que los que imprime. Errecalde imprime
 * $3.847,48 por kilo y multiplica por 156,30 kg: medio centavo escondido en ese precio son
 * setenta y ocho centavos en ese renglón. Por eso el margen no se mide en renglones sino en
 * **unidades compradas**: medio centavo de precio por cada kilo o cada unidad, más el medio
 * centavo del propio importe, que también viene redondeado a centavos.
 *
 * Qué reemplaza. Antes el margen crecía con la cantidad de renglones —0,015 por renglón— y
 * después se pedía una «demostración» deshaciendo el redondeo con un umbral diez veces más
 * chico. Sobre esta factura eso daba 3,5 centavos para toda la compra, cuando un solo renglón
 * puede desviarse legítimamente veinte veces más. El control saltaba siempre en facturas de
 * pocos renglones y muchos kilos, que es la forma de las de Errecalde.
 *
 * Y lo que **no** cambia: un importe que no se pudo leer, un renglón que falta o un importe
 * incompatible con lo impreso siguen trabando la carga. La diferencia se mide por renglón, así
 * que un error concentrado en uno —que es la forma de un importe mal leído— no se disuelve en
 * el margen de los otros veintidós. Esa es justamente la distinción que el margen global solo
 * no podía hacer.
 */
interface MargenDeRenglon {
  item: CostedItem;
  /** Cuánto puede desviarse su importe por la precisión del precio impreso. */
  margen: Decimal;
  /** |importe impreso − cantidad × precio|, o null si el importe no vino impreso. */
  desvio: Decimal | null;
}

/** Medio centavo: lo que esconde cualquier número impreso con dos decimales. */
const MEDIO_CENTAVO = new Decimal('0.005');

function margenesDeRedondeo(items: CostedItem[]): {
  /** La suma de los márgenes: cuánto puede desviarse el detalle completo. */
  total: Decimal;
  /** Renglones cuyo importe impreso NO se explica por el redondeo del precio. */
  incompatibles: MargenDeRenglon[];
  /** true si a algún renglón le falta la cantidad: sin ella no hay margen que calcular. */
  sinCantidad: boolean;
} {
  let total = new Decimal(0);
  const incompatibles: MargenDeRenglon[] = [];
  let sinCantidad = false;

  for (const item of items) {
    if (!item.quantityFromPrint || item.quantity.lte(0)) {
      sinCantidad = true;
      continue;
    }

    /*
     * El precio en cero NO es falta de dato: el comprobante puede declarar una muestra sin
     * cargo o un renglón bonificado al cien por ciento. Ahí el margen es sólo el del propio
     * importe. La versión anterior devolvía «no se explica» ante cualquier precio en cero, así
     * que una factura con un obsequio no podía justificar ninguna diferencia.
     */
    const margen = MEDIO_CENTAVO.times(item.quantity).plus(MEDIO_CENTAVO);
    total = total.plus(margen);

    /*
     * El importe impreso es la referencia, cuando está. Un importe calculado como cantidad ×
     * precio coincide consigo mismo por construcción y no verifica nada.
     */
    const desvio = item.grossFromPrint
      ? item.grossSubtotal.minus(item.quantity.times(item.unitNetPrice)).abs()
      : null;

    if (desvio !== null && desvio.gt(margen)) {
      incompatibles.push({ item, margen, desvio });
    }
  }

  return { total, incompatibles, sinCantidad };
}

function toleranciaDeRedondeo(renglones: number): Decimal {
  const acumulada = new Decimal('0.015').times(Math.max(1, renglones)).plus('0.005');
  const piso = new Decimal('0.05');
  return acumulada.gt(piso) ? acumulada : piso;
}

/**
 * A partir de cuántas filas se considera que hay una tabla de verdad.
 *
 * Con menos que esto el conteo del lector es demasiado ruidoso para exigirle
 * nada: una factura de tres renglones puede dar dos o cuatro según cómo caiga
 * el recorte, y el control haría más ruido que bien.
 */
const UMBRAL_TABLA_RECONOCIBLE = 8;

/*
 * Antes acá había una proporción mínima: alcanzaba con interpretar el 70 % de
 * las filas vistas para dar el control por bueno. La idea era no hacer ruido
 * cuando el conteo del lector se pasara de largo.
 *
 * El problema es qué deja pasar. Sobre esta factura la pantalla decía
 * "se interpretaron 20 renglones y en la imagen se ven 22 filas" con un tilde
 * verde al lado: 20/22 es el 91 %, así que el control estaba conforme mientras
 * faltaban tres artículos. Un control que aprueba una lectura incompleta es
 * peor que no tenerlo, porque además tranquiliza.
 *
 * Ahora se exige haber interpretado al menos tantas filas como las que se
 * vieron. Si el conteo se pasa de largo, el costo es una revisión de más; si se
 * afloja, el costo es mercadería que se paga sin haberla contado.
 */

export function validateDocument(input: ValidationInput): ValidationReport {
  const { items, printed, supplierRules } = input;
  const attempts = input.attempts ?? 1;
  const checks: CheckResult[] = [];
  const sums = summarizeItems(items);

  /*
   * Control 0: ¿esta lectura sirve para revisar?
   *
   * Va primero porque es distinto de todos los demás. Los otros dicen que el
   * comprobante no cierra —algo que se corrige a mano en la revisión—; éste
   * dice que la foto no se pudo leer, y ahí revisar no tiene sentido: no hay
   * qué revisar. Frena el guardado por el mismo camino que el resto, así
   * `canSave` sigue decidiéndose en un solo lugar.
   */
  if (input.lectura) {
    const veredicto = evaluarLecturaUtilizable(input.lectura);
    checks.push(
      veredicto.utilizable
        ? {
            code: CODIGO_LECTURA_UTILIZABLE,
            label: 'Calidad de la lectura',
            severity: 'OK',
            message: 'La foto se leyó lo suficiente como para revisar el comprobante.',
          }
        : {
            code: CODIGO_LECTURA_UTILIZABLE,
            label: 'Calidad de la lectura',
            severity: 'ERROR',
            message: `${MENSAJE_LECTURA_INSUFICIENTE} ${veredicto.motivos.join(' ')}`,
          },
    );
  }

  // --- 1. Aritmética de cada renglón ------------------------------------
  const badArithmetic: string[] = [];
  for (const item of items) {
    const expectedGross = money(item.quantity.times(item.unitNetPrice));
    if (item.grossSubtotal.minus(expectedGross).abs().gt(lineProductTolerance(item))) {
      badArithmetic.push(
        `renglón ${item.lineNumber} (${item.description}): ${formatQty(item.quantity, 2)} × ` +
          `${formatARS(item.unitNetPrice)} = ${formatARS(expectedGross)}, ` +
          `pero el importe leído es ${formatARS(item.grossSubtotal)}`,
      );
      continue;
    }
    const expectedNet = money(item.grossSubtotal.minus(item.discountAmount));
    if (item.netAmount.minus(expectedNet).abs().gt(toleranciaDeRedondeo(1))) {
      badArithmetic.push(
        `renglón ${item.lineNumber} (${item.description}): bruto menos descuento da ` +
          `${formatARS(expectedNet)} y el neto leído es ${formatARS(item.netAmount)}`,
      );
    }
  }
  // Un renglón cuyo importe hubo que calcular no verifica nada: cantidad ×
  // precio le da igual por construcción. Decir que está controlado sería
  // mentir, así que se avisa y el semáforo no puede quedar en verde.
  const sinImporteImpreso = items.filter((i) => !i.grossFromPrint);
  checks.push({
    code: 'ART_IMPORTE_IMPRESO',
    label: 'Importe impreso de cada renglón',
    severity: sinImporteImpreso.length === 0 ? 'OK' : 'WARN',
    message:
      sinImporteImpreso.length === 0
        ? 'Todos los renglones se controlaron contra el importe impreso.'
        : `No se pudo leer el importe impreso de ${sinImporteImpreso.length} renglón/es ` +
          `(${sinImporteImpreso.map((i) => `renglón ${i.lineNumber}`).join(', ')}): ` +
          'se calculó como cantidad × precio, así que la cantidad no quedó verificada contra el comprobante.',
  });

  /*
   * ¿Se interpretaron todas las filas que se ven en la imagen?
   *
   * El control existe porque el modo de fallar más peligroso del OCR no es
   * equivocarse en un número: es devolver un renglón donde hay veintitrés y que
   * ese único renglón cierre solo. Ahí no hay ninguna cuenta que no dé —el
   * comprobante queda "controlado" con el 4 % de la mercadería— y la diferencia
   * sólo se descubre pagándola.
   *
   * Las dos cifras vienen de lugares distintos: `filasEnLaImagen` la cuenta el
   * lector sobre la página, antes de interpretar nada, y `items.length` es lo
   * que el analizador logró entender. Si la segunda se queda muy corta respecto
   * de la primera, la lectura está incompleta, sin importar cuán bien cierren
   * los renglones que sí se leyeron.
   */
  const filasVistas = input.filasEnLaImagen ?? null;
  if (filasVistas !== null && filasVistas >= UMBRAL_TABLA_RECONOCIBLE) {
    const faltan = filasVistas - items.length;
    const completo = items.length >= filasVistas;

    /*
     * Una o dos filas de menos, con el detalle cerrando exacto, es del detector.
     *
     * El conteo de filas es evidencia visual y el pie impreso es aritmética, y
     * cuando la suma del detalle da exacta contra el neto impreso no puede
     * faltar un importe: un renglón que falta se lleva el suyo con él. Sobre la
     * foto de Mabelherdi el detector cuenta diez filas donde hay nueve —una
     * línea del membrete o un borde de la tabla— y los nueve renglones suman
     * 32.998,85 contra los 32.998,85 del pie. Con la severidad anterior ese
     * comprobante quedaba trabado para siempre por una fila que no existe.
     *
     * **Las dos condiciones hacen falta, y la del tope es la que importa.** Que
     * la suma cierre no alcanza por sí solo: cuando de veintitrés filas se lee
     * una, esa única lectura cierra perfecto consigo misma, y si el pie tampoco
     * se leyó bien el neto impreso puede salir de ella y confirmarla. Ese es
     * exactamente el modo de fallar para el que existe este control, y ahí la
     * aritmética no es evidencia de nada.
     *
     * El tope de dos no sale de estas facturas: un detector de filas se
     * equivoca por un artefacto o dos —una línea del encabezado, el borde de
     * abajo—, no por veintidós. Un descalce grande es una lectura incompleta
     * aunque las cuentas parezcan cerrar.
     */
    const TOLERADAS_POR_EL_DETECTOR = 2;
    const elDetalleCierra =
      present(printed.netTotal) &&
      sums.netAmount.minus(money(printed.netTotal)).abs().lte(toleranciaDeRedondeo(items.length));

    /*
     * O que el pie se confirme solo, y entonces el tope no hace falta.
     *
     * El tope de dos existe por un modo de fallar concreto: que de veintitrés
     * filas se lea una, que esa lectura cierre consigo misma, y que el neto
     * impreso **salga de ella** porque el pie tampoco se leyó bien. Ahí la
     * aritmética no prueba nada, porque las dos cifras que se comparan son la
     * misma.
     *
     * Ese modo de fallar desaparece cuando el pie se confirma contra sí mismo:
     * neto + IVA + percepciones = total son tres lecturas independientes del
     * papel, y un neto inventado a partir de un renglón no cuadra con un IVA y
     * un total que se leyeron aparte. Con el pie confirmado, la suma del detalle
     * contra el neto vuelve a ser evidencia de verdad, y el conteo de filas
     * —que es lo más frágil que tiene esta cadena— deja de poder trabar un
     * comprobante que cierra exacto.
     *
     * Hace falta para la factura de Distribuidora Ezra: el detector cuenta diez
     * filas donde hay seis, porque el recorte de la tabla repite tres renglones,
     * y los seis suman 221.388,84 contra los 221.388,84 del pie, con IVA
     * 46.491,66 y total 267.880,50, los tres impresos y los tres coincidiendo.
     * Cuatro filas de descalce pasan el tope, y el comprobante quedaba trabado
     * por una fila que no existe.
     */
    const elPieSeConfirmaSolo =
      present(printed.netTotal) &&
      present(printed.total) &&
      present(printed.ivaTotal) &&
      money(printed.netTotal)
        .plus(money(printed.ivaTotal))
        .plus(present(printed.perceptionsTotal) ? money(printed.perceptionsTotal) : ZERO)
        .minus(money(printed.total))
        .abs()
        .lte(toleranciaDeRedondeo(items.length));

    const esFalsoPositivoDelDetector =
      elDetalleCierra && (faltan <= TOLERADAS_POR_EL_DETECTOR || elPieSeConfirmaSolo);

    checks.push({
      code: 'ART_RENGLONES_COMPLETOS',
      label: 'Renglones leídos contra filas de la tabla',
      severity: completo ? 'OK' : esFalsoPositivoDelDetector ? 'WARN' : 'ERROR',
      expected: String(filasVistas),
      actual: String(items.length),
      difference: String(-faltan),
      message: completo
        ? `Se interpretaron ${items.length} renglones y en la imagen se ven ${filasVistas} filas.`
        : esFalsoPositivoDelDetector
          ? `En la imagen se ven ${filasVistas} filas y se interpretaron ${items.length}, pero la ` +
            'suma de los renglones da exactamente el neto impreso: no falta ningún importe, así ' +
            'que la fila de más es del detector y no del comprobante.'
          : `En la imagen se ven ${filasVistas} filas de la tabla y se interpretaron ` +
            `${items.length}: ${faltan === 1 ? 'falta 1 artículo' : `faltan ${faltan} artículos`}. ` +
            'La lectura está incompleta y no sirve aunque los renglones leídos cierren entre sí.',
    });
  }

  /*
   * Un renglón cuyo importe nadie pudo establecer.
   *
   * Es distinto de `ART_IMPORTE_IMPRESO`, que avisa cuando el importe se
   * calculó como cantidad × precio: ahí hay dos números leídos del papel y el
   * tercero sale de ellos. Acá no hay ninguno. Sin importe impreso, sin precio
   * y sin cantidad, `resolveItemAmounts` resuelve el bruto multiplicando dos
   * ceros y el neto sale de ahí: el renglón entra a la compra valiendo nada, se
   * le reparte IVA y percepciones sobre cero, y el artículo queda con costo
   * cero. El daño no se ve en el comprobante sino en el costo promedio de ese
   * artículo, y de ahí en el precio de venta de la semana siguiente.
   *
   * Que eso llegue a confirmarse dependía de un solo control: que la suma del
   * detalle cerrara contra el neto impreso. Y ese control tiene tolerancia, así
   * que **un renglón barato desaparecido pasaba en verde**. Con la tolerancia
   * vieja —el 0,5 % del total— en una factura de medio millón se podía perder
   * un renglón de mil ochocientos pesos sin que nada se encendiera.
   *
   * La tolerancia derivada achica muchísimo esa ventana pero no la cierra: un
   * renglón de veinte centavos en un comprobante de veinte renglones seguiría
   * entrando. Por eso este control no mira la suma, mira cada renglón. Un
   * importe que no se pudo establecer es un dato que falta, y un dato que falta
   * no se vuelve verdadero porque el total cierre.
   *
   * El cero que **sí** se conserva es el que el comprobante declara: una
   * muestra sin cargo, un obsequio, un renglón bonificado al cien por ciento.
   * Ahí el papel dice que no se cobra, y eso es un dato leído, no uno faltante.
   */
  const SIN_CARGO = /SIN\s*CARGO|BONIFICAD|OBSEQUIO|CORTES[IÍ]A|SIN\s*VALOR\s*COMERCIAL|MUESTRA/i;
  const importePendiente = items.filter(
    (i) => i.netAmount.lte(0) && !i.discountPct.gte(1) && !SIN_CARGO.test(i.description),
  );
  // Si **todo** el comprobante viene sin importes no se dice dos veces: de eso
  // habla MERCADERIA_SIN_IMPORTE, que además explica qué clase de papel es.
  if (importePendiente.length > 0 && sums.netAmount.gt(0)) {
    checks.push({
      code: 'ART_IMPORTE_PENDIENTE',
      label: 'Renglones sin importe',
      severity: 'ERROR',
      expected: String(items.length),
      actual: String(items.length - importePendiente.length),
      message:
        `No se pudo establecer el importe de ${importePendiente.length} renglón/es: ` +
        `${importePendiente.map((i) => `renglón ${i.lineNumber} (${i.description})`).join(', ')}. ` +
        'Hay que completarlo mirando el comprobante. Mientras falte, la compra no se puede ' +
        'confirmar aunque el total cierre: ese artículo entraría a costo cero y arrastraría su ' +
        'costo promedio. Si el comprobante dice que es sin cargo, escribilo en la descripción o ' +
        'poné la bonificación en 100 %.',
    });
  }

  /*
   * Y el espejo: un renglón con importe y sin cantidad.
   *
   * Es el caso que abre la lectura de cajas y kilos. Cuando el comprobante
   * imprime «4 cajas · 5 kg por caja · 20 kg totales» y la columna de kilos
   * totales no se lee, el analizador deja la cantidad pendiente a propósito, en
   * lugar de cargar los 5 kg por caja: ésa fue la decisión, porque cargar 5
   * donde entraron 20 cuadruplica el costo por kilo y el total del comprobante
   * cierra igual.
   *
   * Pero «pendiente» tiene que llegar hasta acá. La traducción al vocabulario
   * del dominio convierte lo que no se leyó en cero —lo hace una sola línea,
   * `quantity: num(item.quantity) ?? '0'`— y un renglón de 0 kg por $ 156.000
   * no lo frenaba nada: el movimiento de stock entraba con cantidad cero y el
   * costo por kilo quedaba sin definir. Era el mismo daño que el renglón sin
   * importe, por el otro lado de la división.
   *
   * No se mira si la cantidad «parece» faltante: se mira la contradicción, que
   * es cero cantidad con importe. Un renglón así no se puede recibir, venga de
   * donde venga.
   */
  const cantidadPendiente = items.filter((i) => i.quantity.lte(0) && i.netAmount.gt(0));
  if (cantidadPendiente.length > 0) {
    checks.push({
      code: 'ART_CANTIDAD_PENDIENTE',
      label: 'Renglones sin cantidad',
      severity: 'ERROR',
      expected: String(items.length),
      actual: String(items.length - cantidadPendiente.length),
      message:
        `No se pudo establecer la cantidad de ${cantidadPendiente.length} renglón/es: ` +
        `${cantidadPendiente.map((i) => `renglón ${i.lineNumber} (${i.description})`).join(', ')}. ` +
        'Hay que completarla mirando el comprobante. Mientras falte, la compra no se puede ' +
        'confirmar aunque el total cierre: ese renglón entraría al stock con cantidad cero y su ' +
        'costo por kilo quedaría sin definir. Si el comprobante trae cajas y kilos por caja, la ' +
        'cantidad son los KILOS TOTALES, no los kilos por caja.',
    });
  }

  /*
   * Mercadería sin importe: eso no es una compra.
   *
   * Un remito o una orden de entrega puede traer artículos y cantidades con la
   * columna de precio vacía y el total en cero —«Son $ CERO CON 0/100»—, porque
   * la mercadería se mueve ahora y el dinero viene en la factura. Es un
   * comprobante válido del negocio, y por eso hay que decir qué es en lugar de
   * tratarlo como una lectura fallida.
   *
   * Lo que no puede es cargarse como compra, y el motivo es el mismo de arriba
   * multiplicado por todos los renglones: entraría **toda** esa mercadería a
   * costo cero.
   *
   * Es un modo de fallar que ningún otro control agarra, porque todos los demás
   * comparan el detalle contra el pie: con los renglones en cero y el pie en
   * cero, **todo cierra**. Cierra perfecto y está perfectamente mal.
   */
  /*
   * El remito queda afuera de este control a propósito.
   *
   * Un remito sin importes no es un error: es un remito. Lo que el control
   * evita es cargar una FACTURA con el detalle en cero, que haría entrar la
   * mercadería a costo cero. En un remito la mercadería entra sin costo porque
   * el costo llega con la factura, y eso es el diseño, no una falla.
   */
  const esRemito = input.docType === 'REMITO';
  if (items.length > 0 && sums.netAmount.lte(0) && !esRemito) {
    checks.push({
      code: 'MERCADERIA_SIN_IMPORTE',
      label: 'Importe de la mercadería',
      severity: 'ERROR',
      actual: formatARS(sums.netAmount),
      message:
        `El comprobante trae ${items.length} renglón/es de mercadería y ninguno tiene importe: ` +
        'el detalle suma cero. Es un remito o una orden de entrega, no una compra. Cargarlo así ' +
        'haría entrar la mercadería a costo cero y bajaría el costo promedio de esos artículos; ' +
        'la mercadería entra con el comprobante que trae los importes.',
    });
  }

  checks.push({
    code: 'ART_ARITMETICA',
    label: 'Aritmética de los renglones',
    severity: badArithmetic.length === 0 ? 'OK' : 'ERROR',
    message:
      badArithmetic.length === 0
        ? 'Cantidad × precio y neto después del descuento cierran en todos los renglones.'
        : `Hay ${badArithmetic.length} renglón/es con importes que no cierran: ${badArithmetic.join('; ')}.`,
  });

  // --- 2. Cantidad de renglones -----------------------------------------
  if (printed.lineCount === null || printed.lineCount === undefined) {
    checks.push(
      skipped(
        'ART_CANTIDAD',
        'Cantidad de renglones',
        'El comprobante no informa la cantidad de renglones: no se pudo controlar.',
      ),
    );
  } else {
    const diff = items.length - printed.lineCount;
    checks.push({
      code: 'ART_CANTIDAD',
      label: 'Cantidad de renglones',
      severity: diff === 0 ? 'OK' : 'ERROR',
      expected: String(printed.lineCount),
      actual: String(items.length),
      difference: String(diff),
      message:
        diff === 0
          ? `Se leyeron los ${items.length} renglones impresos.`
          : diff < 0
            ? `Faltan ${Math.abs(diff)} renglón/es: el comprobante declara ${printed.lineCount} y se leyeron ${items.length}.`
            : `Se leyeron ${diff} renglón/es de más: el comprobante declara ${printed.lineCount} y se leyeron ${items.length}.`,
    });
  }

  // --- 3. Neto de los artículos contra el neto impreso -------------------
  if (!present(printed.netTotal)) {
    checks.push({
      code: 'ART_NETO',
      label: 'Neto de los artículos',
      severity: 'ERROR',
      message:
        'No se pudo leer el neto impreso del comprobante, así que no hay contra qué controlar la suma de los artículos.',
    });
  } else {
    const expected = money(printed.netTotal);
    const diferencia = sums.netAmount.minus(expected);
    const margen = margenesDeRedondeo(items);

    /*
     * Tres respuestas posibles, no dos.
     *
     * Si el detalle da exactamente el neto impreso no hay nada que explicar. Si difiere, se
     * acepta **sólo** cuando las tres condiciones se cumplen juntas: que ningún renglón tenga
     * un importe incompatible con su propia cantidad y precio, que a ninguno le falte la
     * cantidad, y que la diferencia entre en la suma de los márgenes de cada renglón.
     *
     * Las tres hacen falta y ninguna sobra. La tercera sola dejaría pasar un importe mal leído
     * por un peso en una compra de quinientos kilos, porque el margen global le sobra; la
     * primera lo ataja, porque ese peso está concentrado en un renglón que no cierra consigo
     * mismo. Y la segunda evita justificar nada cuando falta el dato con el que se justifica.
     */
    const coincide = diferencia.abs().lte('0.005');
    const justificada =
      !coincide &&
      !margen.sinCantidad &&
      margen.incompatibles.length === 0 &&
      diferencia.abs().lte(margen.total);

    /* Qué hay que ir a mirar, con nombre y apellido, cuando algo no cierra. */
    const aRevisar = margen.incompatibles
      .slice(0, 3)
      .map(
        (m) =>
          `renglón ${m.item.lineNumber} (${m.item.description}): el importe impreso ` +
          `${formatARS(m.item.grossSubtotal)} no coincide con cantidad × precio ` +
          `${formatARS(m.item.quantity.times(m.item.unitNetPrice))}, y la diferencia ` +
          `${formatARS(m.desvio!)} supera el margen ${formatARS(m.margen)} de ese renglón`,
      );

    checks.push({
      code: 'ART_NETO',
      label: 'Neto de los artículos',
      severity: coincide || justificada ? 'OK' : 'ERROR',
      expected: formatARS(expected),
      actual: formatARS(sums.netAmount),
      difference: formatARS(diferencia),
      message: coincide
        ? `La suma de los netos coincide con el neto impreso (${formatARS(expected)}).`
        : justificada
          ? `La suma de los artículos da ${formatARS(sums.netAmount)} contra ${formatARS(expected)} ` +
            `impresos: ${formatARS(diferencia.abs())} que se explican por la precisión del precio ` +
            'impreso. Con el precio redondeado a dos decimales, cada renglón puede desviarse hasta ' +
            `medio centavo por unidad, y sobre esta compra eso da ${formatARS(margen.total)}. ` +
            'El importe impreso de cada renglón cierra con su cantidad y su precio.'
          : `La suma de los artículos da ${formatARS(sums.netAmount)} y el neto impreso es ` +
            `${formatARS(expected)}: hay una diferencia de ${formatARS(diferencia.abs())} que no ` +
            'se explica por la precisión del precio impreso. ' +
            (aRevisar.length > 0
              ? `Revisá el ${aRevisar.join('; el ')}.`
              : margen.sinCantidad
                ? 'Hay renglones sin cantidad leída, así que la diferencia no se puede explicar.'
                : diferencia.isNegative()
                  ? 'Faltan importes o renglones en el detalle.'
                  : 'El detalle tiene importes de más.'),
    });
  }

  // --- 4. Bruto y descuento ---------------------------------------------
  if (present(printed.grossSubtotal)) {
    const expected = money(printed.grossSubtotal);
    checks.push(
      compare({
        code: 'ART_BRUTO',
        label: 'Subtotal bruto',
        expected,
        actual: sums.grossSubtotal,
        tolerance: toleranciaDeRedondeo(items.length),
        format: formatARS,
        okMessage: `El subtotal bruto de los artículos coincide con el impreso (${formatARS(expected)}).`,
        failMessage: (d) =>
          `El bruto de los artículos da ${formatARS(sums.grossSubtotal)} contra ` +
          `${formatARS(expected)} impreso: diferencia de ${formatARS(d.abs())}.`,
      }),
    );
  } else {
    checks.push(
      skipped('ART_BRUTO', 'Subtotal bruto', 'El comprobante no imprime el subtotal bruto.'),
    );
  }

  if (present(printed.discountTotal)) {
    const expected = money(printed.discountTotal);
    checks.push(
      compare({
        code: 'ART_DESCUENTO',
        label: 'Descuento total',
        expected,
        actual: sums.discountAmount,
        tolerance: toleranciaDeRedondeo(items.length),
        format: formatARS,
        okMessage: `Los descuentos por renglón suman el descuento impreso (${formatARS(expected)}).`,
        failMessage: (d) =>
          `Los descuentos de los renglones suman ${formatARS(sums.discountAmount)} contra ` +
          `${formatARS(expected)} impreso: diferencia de ${formatARS(d.abs())}.`,
      }),
    );
  } else {
    checks.push(
      skipped('ART_DESCUENTO', 'Descuento total', 'El comprobante no imprime un descuento total.'),
    );
  }

  // --- 5. Kilos y unidades ----------------------------------------------
  if (present(printed.netWeightKg)) {
    const expected = toDecimal(printed.netWeightKg);
    checks.push(
      compare({
        code: 'PESO_NETO',
        label: 'Peso neto',
        expected,
        actual: sums.totalQuantityKg,
        tolerance: roundingTolerance(expected, 0.05, 0.005),
        format: (d) => `${formatQty(d, 2)} kg`,
        okMessage: `Los kilos de los renglones suman el peso neto impreso (${formatQty(expected, 2)} kg).`,
        failMessage: (d) =>
          `Los renglones suman ${formatQty(sums.totalQuantityKg, 2)} kg y el peso neto impreso es ` +
          `${formatQty(expected, 2)} kg: ${d.isNegative() ? 'faltan' : 'sobran'} ` +
          `${formatQty(d.abs(), 2)} kg.`,
      }),
    );
  } else {
    checks.push(skipped('PESO_NETO', 'Peso neto', 'El comprobante no imprime un peso neto.'));
  }

  if (present(printed.totalUnits)) {
    const expected = toDecimal(printed.totalUnits);
    checks.push(
      compare({
        code: 'TOTAL_UNIDADES',
        label: 'Total de unidades',
        expected,
        actual: sums.totalUnits,
        tolerance: roundingTolerance(expected, 0.01, 0.005),
        format: (d) => formatQty(d, 2),
        okMessage: 'Las unidades de los renglones coinciden con el total impreso.',
        failMessage: (d) =>
          `Las unidades suman ${formatQty(sums.totalUnits, 2)} contra ${formatQty(expected, 2)} ` +
          `impresas: diferencia de ${formatQty(d.abs(), 2)}.`,
      }),
    );
  } else {
    checks.push(
      skipped(
        'TOTAL_UNIDADES',
        'Total de unidades',
        'El comprobante no imprime un total de unidades.',
      ),
    );
  }

  // --- 6. Impuestos según las reglas del proveedor ----------------------
  const netForTax = present(printed.netTotal) ? money(printed.netTotal) : sums.netAmount;

  if (supplierRules?.ivaRate !== undefined && present(printed.ivaTotal)) {
    const rate = toDecimal(supplierRules.ivaRate);
    const expected = money(netForTax.times(rate));
    const actual = money(printed.ivaTotal);
    checks.push(
      compare({
        code: 'IVA_TASA',
        label: 'IVA según la tasa del proveedor',
        expected,
        actual,
        // El IVA impreso suele venir de redondear renglón por renglón, así que
        // difiere unos centavos del cálculo sobre el neto total.
        tolerance: toleranciaDeRedondeo(items.length),
        format: formatARS,
        okMessage: `El IVA impreso (${formatARS(actual)}) coincide con la tasa configurada del proveedor.`,
        failMessage: (d) =>
          `El IVA impreso es ${formatARS(actual)} y aplicando la tasa del proveedor sobre el neto ` +
          `daría ${formatARS(expected)}: diferencia de ${formatARS(d.abs())}.`,
        severityOnFail: 'WARN',
      }),
    );
  } else {
    checks.push(
      skipped(
        'IVA_TASA',
        'IVA según la tasa del proveedor',
        'No hay tasa de IVA configurada para el proveedor o el comprobante no discrimina IVA.',
      ),
    );
  }

  if (supplierRules?.iibbRate !== undefined && present(printed.perceptionsTotal)) {
    const rate = toDecimal(supplierRules.iibbRate);
    const expected = money(netForTax.times(rate));
    const actual = money(printed.perceptionsTotal);
    checks.push(
      compare({
        code: 'PERCEPCION_TASA',
        label: 'Percepciones según la tasa del proveedor',
        expected,
        actual,
        tolerance: toleranciaDeRedondeo(items.length),
        format: formatARS,
        okMessage: `Las percepciones impresas (${formatARS(actual)}) coinciden con la tasa configurada.`,
        failMessage: (d) =>
          `Las percepciones impresas son ${formatARS(actual)} y con la tasa del proveedor darían ` +
          `${formatARS(expected)}: diferencia de ${formatARS(d.abs())}.`,
        severityOnFail: 'WARN',
      }),
    );
  } else {
    checks.push(
      skipped(
        'PERCEPCION_TASA',
        'Percepciones según la tasa del proveedor',
        'No hay tasa de percepción configurada o el comprobante no discrimina percepciones.',
      ),
    );
  }

  // --- 7. Total general --------------------------------------------------
  if (!present(printed.total)) {
    checks.push({
      code: 'TOTAL_GENERAL',
      label: 'Total del comprobante',
      severity: 'ERROR',
      message: 'No se pudo leer el total del comprobante.',
    });
  } else {
    const iva = present(printed.ivaTotal) ? money(printed.ivaTotal) : ZERO;
    const perc = present(printed.perceptionsTotal) ? money(printed.perceptionsTotal) : ZERO;
    const expected = money(netForTax.plus(iva).plus(perc));
    const actual = money(printed.total);
    checks.push(
      compare({
        code: 'TOTAL_GENERAL',
        label: 'Total del comprobante',
        expected,
        actual,
        tolerance: toleranciaDeRedondeo(items.length),
        format: formatARS,
        okMessage: `Neto más IVA más percepciones da el total impreso (${formatARS(actual)}).`,
        failMessage: (d) =>
          `Neto (${formatARS(netForTax)}) + IVA (${formatARS(iva)}) + percepciones ` +
          `(${formatARS(perc)}) da ${formatARS(expected)}, pero el total impreso es ` +
          `${formatARS(actual)}: diferencia de ${formatARS(d.abs())}.`,
      }),
    );
  }

  // --- 8. ¿Los "totales" son en realidad los de un renglón? --------------
  checks.push(detectLineTotalsMistakenForDocumentTotals(items, printed, sums.netAmount));

  /*
   * Centavos conciliados: se informa, no se penaliza.
   *
   * Va como OK y no como WARN a propósito. La conciliación sólo se aplica
   * cuando el renglón ya coincidía con el papel hasta los pesos, el pie cierra
   * entre sí y el detalle corregido cae sobre el neto impreso: con todo eso
   * dado, el comprobante *está* controlado, y ponerlo en amarillo sería pedirle
   * al operador que revise algo que ya se verificó. Lo que sí corresponde es
   * que quede escrito qué se cambió, y para eso está este renglón del informe.
   */
  const conciliacion = input.reconciliation ?? null;
  if (conciliacion) {
    checks.push({
      code: 'CENTAVOS_CONCILIADOS',
      label: 'Centavos conciliados automáticamente',
      severity: 'OK',
      difference: conciliacion.totalAbsoluto,
      message:
        `${conciliacion.mensaje} ` +
        conciliacion.renglones
          .map(
            (r) =>
              `Renglón ${r.lineNumber} (${r.description}): se leyó ${formatARS(r.leido)} y quedó ` +
              `${formatARS(r.conciliado)}.`,
          )
          .join(' '),
    });
  }

  // --- Estado final ------------------------------------------------------
  const errorCount = checks.filter((c) => c.severity === 'ERROR').length;
  const warningCount = checks.filter((c) => c.severity === 'WARN').length;

  let state: CheckState;
  if (errorCount > 0) state = 'DIFERENCIA';
  else if (warningCount > 0 || attempts > 1) state = 'RECONCILIADO';
  else state = 'OK';

  return {
    state,
    canSave: errorCount === 0,
    checks,
    errorCount,
    warningCount,
    reconciliation: conciliacion,
    computed: {
      itemCount: sums.count,
      grossSubtotal: sums.grossSubtotal.toFixed(2),
      discountAmount: sums.discountAmount.toFixed(2),
      netAmount: sums.netAmount.toFixed(2),
      ivaAmount: sums.ivaAmount.toFixed(2),
      perceptionAmount: sums.perceptionAmount.toFixed(2),
      perceptionsByLabel: sums.perceptionsByLabel.map((p) => ({
        label: p.label,
        amount: p.amount.toFixed(2),
      })),
      netRounding: sums.netRounding.toFixed(2),
      totalCost: sums.totalCost.toFixed(2),
      totalQuantityKg: sums.totalQuantityKg.toFixed(3),
      totalUnits: sums.totalUnits.toFixed(3),
      kgItemCount: sums.kgItemCount,
      unitItemCount: sums.unitItemCount,
    },
  };
}

/**
 * El OCR a veces toma como totales generales los importes de la última línea
 * del detalle. El síntoma es siempre el mismo: el detalle suma un orden de
 * magnitud más que el "total". Antes de dar por buena una diferencia enorme,
 * conviene decir que lo más probable es que se hayan leído mal los totales.
 */
function detectLineTotalsMistakenForDocumentTotals(
  items: CostedItem[],
  printed: PrintedSummary,
  itemsNet: Decimal,
): CheckResult {
  const label = 'Coherencia de los totales leídos';
  const code = 'TOTALES_SOSPECHOSOS';

  if (items.length < 2 || !present(printed.total)) {
    return skipped(code, label, 'No hay datos suficientes para evaluar la coherencia.');
  }

  const declaredNet = present(printed.netTotal)
    ? money(printed.netTotal)
    : money(
        toDecimal(printed.total)
          .minus(present(printed.ivaTotal) ? toDecimal(printed.ivaTotal) : ZERO)
          .minus(present(printed.perceptionsTotal) ? toDecimal(printed.perceptionsTotal) : ZERO),
      );

  if (declaredNet.lte(0) || itemsNet.lte(0)) {
    return skipped(code, label, 'No hay datos suficientes para evaluar la coherencia.');
  }

  // Los artículos suman al menos el doble que el "total" leído.
  if (itemsNet.lt(declaredNet.times(2))) {
    return {
      code,
      label,
      severity: 'OK',
      message: 'Los totales leídos son del orden de magnitud del detalle.',
    };
  }

  // ¿Coincide con algún renglón? Refuerza el diagnóstico.
  const matching = items.find(
    (i) =>
      i.netAmount.minus(declaredNet).abs().lte(toleranciaDeRedondeo(1)) ||
      i.totalCost.minus(money(printed.total)).abs().lte(toleranciaDeRedondeo(1)),
  );

  return {
    code,
    label,
    severity: 'ERROR',
    expected: formatARS(itemsNet),
    actual: formatARS(declaredNet),
    message:
      `Los importes leídos como totales (${formatARS(printed.total)} de total) son mucho más chicos ` +
      `que el detalle, que suma ${formatARS(itemsNet)} de neto. ` +
      (matching
        ? `Coinciden con el renglón ${matching.lineNumber} (${matching.description}), así que probablemente se leyó el importe de una línea en lugar del resumen del comprobante.`
        : 'Probablemente se leyeron los importes de un renglón en lugar del resumen del comprobante.') +
      ' Hay que releer el pie del comprobante.',
  };
}
