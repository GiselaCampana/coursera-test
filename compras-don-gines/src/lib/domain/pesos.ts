import { Decimal, QTY_DP } from '@/lib/money';

/**
 * **Tara, bruto y neto: qué pesa la mercadería que entró.**
 *
 * Una factura de fiambres dice «10 kg». La balanza del depósito dice otra
 * cosa, y entre las dos hay cajas, bolsas y hielo. Este módulo resuelve, con
 * los datos que haya, cuál es el peso neto que entra al inventario y —sobre
 * todo— **de dónde salió ese número**, porque un peso calculado y un peso
 * pesado no valen lo mismo y confundirlos arruina el costo por kilo.
 *
 * Es dominio puro: no toca la base, no mira permisos y no redondea plata. El
 * servidor lo usa para calcular y para validar con la misma cuenta que la
 * vista previa del celular, que es la única forma de que la pantalla y la
 * confirmación no discutan.
 *
 * Las tres reglas que no se negocian:
 *
 * 1. La tara se resta de un **bruto**. Nunca de un peso que ya está en neto:
 *    eso descuenta dos veces las cajas y el inventario queda corto.
 * 2. El peso impreso en el comprobante es un dato del comprobante. Sólo entra
 *    en un cálculo físico si alguien declaró que está en bruto **y** confirmó
 *    que representa lo que se pesó.
 * 3. Si no hay medición válida, el neto real queda en null. No se inventa, no
 *    se asume cero: queda pendiente, y el costo físico con él.
 */

/** En qué está expresado el peso que imprime el proveedor. */
export type BaseDelPesoFacturado = 'NETO' | 'BRUTO';

/** De dónde salió el neto que entra al inventario. */
export type OrigenDelPeso =
  /** Lo pesó la balanza en bruto y le restamos la tara declarada. */
  | 'BRUTO_MENOS_TARA'
  /** Lo pesó la balanza directamente en neto: mercadería suelta. */
  | 'NETO_MEDIDO'
  /** Alguien corrigió el neto calculado, con motivo. */
  | 'NETO_CORREGIDO'
  /** No hay medición. El neto real queda pendiente. */
  | 'SIN_MEDICION';

export interface MedicionDeclarada {
  /** Lo que imprime el papel, si se sabe en qué base está. */
  basePesoFacturado?: BaseDelPesoFacturado | null;
  /** El peso impreso en el comprobante, en kilos. */
  pesoFacturadoKg?: string | null;
  /**
   * ¿La operación confirma que el peso impreso es el que se pesó?
   *
   * Sin esta confirmación explícita el peso del papel no entra en ningún
   * cálculo físico, aunque la base diga BRUTO.
   */
  elPesoFacturadoEsLoPesado?: boolean;
  /** Bultos contados. Entero: media caja no existe. */
  bultos?: number | null;
  /** Lo que pesa un bulto vacío. Puede ser cero. */
  taraPorBultoKg?: string | null;
  /** Lo que marcó la balanza con todo: mercadería y envase. */
  brutoMedidoKg?: string | null;
  /** Lo que marcó la balanza sin envase: mercadería suelta. */
  netoMedidoKg?: string | null;
  /** El neto que una persona corrigió a mano. */
  netoCorregidoKg?: string | null;
  /** Por qué se corrigió. Obligatorio si hay corrección. */
  motivoDeLaCorreccion?: string | null;
  /** ¿Se está declarando una recepción positiva con esta medición? */
  recepcionPositiva?: boolean;
}

export interface ProblemaDePeso {
  code: string;
  message: string;
  field?: string;
}

export interface PesoResuelto {
  taraTotalKg: string | null;
  /** Bruto medido menos tara total. Null si no hay bruto. */
  netoCalculadoKg: string | null;
  /** El neto que entra al inventario. Null si no hay medición válida. */
  netoRealKg: string | null;
  origen: OrigenDelPeso;
  problemas: ProblemaDePeso[];
}

function aDecimal(valor: string | null | undefined): Decimal | null {
  if (valor === null || valor === undefined || valor === '') return null;
  const d = new Decimal(valor);
  return d.isFinite() ? d : null;
}

function excedeLaPrecision(d: Decimal): boolean {
  return !d.equals(d.toDecimalPlaces(QTY_DP));
}

/**
 * `tara_total_kg = cantidad_bultos × tara_por_bulto_kg`.
 *
 * Devuelve null cuando falta uno de los dos factores: cero y «no sé» no son
 * el mismo dato, y tratar la falta como cero regala kilos al inventario.
 */
export function taraTotal(bultos: number | null | undefined, taraPorBultoKg: string | null | undefined): Decimal | null {
  const tara = aDecimal(taraPorBultoKg);
  if (tara === null) return null;
  if (bultos === null || bultos === undefined) {
    /* Una tara de cero no necesita bultos para saber que suma cero. */
    return tara.isZero() ? new Decimal(0) : null;
  }
  return tara.mul(bultos);
}

/**
 * Resuelve el neto que entra al inventario y deja dicho de dónde salió.
 *
 * Nunca lanza: devuelve los problemas en la lista para que la pantalla los
 * pueda mostrar atados al campo que hay que corregir. Con problemas, el neto
 * real vuelve en null: un dato con un error no entra al libro.
 */
export function resolverPeso(m: MedicionDeclarada): PesoResuelto {
  const problemas: ProblemaDePeso[] = [];
  const recepcionPositiva = m.recepcionPositiva ?? false;

  const bruto = aDecimal(m.brutoMedidoKg);
  const netoMedido = aDecimal(m.netoMedidoKg);
  const netoCorregido = aDecimal(m.netoCorregidoKg);
  const taraPorBulto = aDecimal(m.taraPorBultoKg);
  const facturado = aDecimal(m.pesoFacturadoKg);

  /* --- Lo que no puede ser, antes de calcular nada. ------------------- */

  for (const [campo, valor] of [
    ['brutoMedidoKg', bruto],
    ['netoMedidoKg', netoMedido],
    ['netoCorregidoKg', netoCorregido],
    ['taraPorBultoKg', taraPorBulto],
  ] as const) {
    if (valor === null) continue;
    if (valor.isNegative()) {
      problemas.push({ code: 'PESO_NEGATIVO', field: campo, message: 'Un peso no puede ser negativo.' });
    }
    if (excedeLaPrecision(valor)) {
      problemas.push({
        code: 'PRECISION_DE_INVENTARIO',
        field: campo,
        message: `El inventario admite ${QTY_DP} decimales en kilos.`,
      });
    }
  }

  if (m.bultos !== null && m.bultos !== undefined) {
    if (!Number.isInteger(m.bultos)) {
      problemas.push({ code: 'BULTOS_FRACCIONARIOS', field: 'bultos', message: 'Los bultos se cuentan enteros.' });
    }
    if (m.bultos < 0) {
      problemas.push({ code: 'BULTOS_NEGATIVOS', field: 'bultos', message: 'Los bultos no pueden ser negativos.' });
    }
  }

  if (netoCorregido !== null && !(m.motivoDeLaCorreccion ?? '').trim()) {
    problemas.push({
      code: 'CORRECCION_SIN_MOTIVO',
      field: 'motivoDeLaCorreccion',
      message: 'Una corrección del neto se guarda con su motivo.',
    });
  }

  if (bruto !== null && netoMedido !== null) {
    problemas.push({
      code: 'DOS_MEDICIONES',
      field: 'netoMedidoKg',
      message: 'Elegí una medición: el bruto con su tara, o el neto pesado directo.',
    });
  }

  const tara = taraTotal(m.bultos ?? null, m.taraPorBultoKg ?? null);

  if (taraPorBulto !== null && !taraPorBulto.isZero() && tara === null) {
    problemas.push({
      code: 'TARA_SIN_BULTOS',
      field: 'bultos',
      message: 'Completá las piezas del renglón para poder repartir la tara.',
    });
  }

  /*
   * La regla 1, que es la que más caro sale romper: restar tara a un peso que
   * ya viene en neto. Pasa cuando el papel imprime neto, no hubo balanza y
   * alguien igual cargó la tara esperando que el sistema la descuente.
   */
  const soloHayPesoDelPapel = bruto === null && netoMedido === null && netoCorregido === null;
  if (
    soloHayPesoDelPapel &&
    taraPorBulto !== null &&
    !taraPorBulto.isZero() &&
    m.basePesoFacturado === 'NETO'
  ) {
    problemas.push({
      code: 'TARA_SOBRE_PESO_NETO',
      field: 'taraPorBultoKg',
      message: 'El comprobante ya está en neto: su peso no admite que se le reste la tara.',
    });
  }

  /* --- El cálculo. ---------------------------------------------------- */

  const netoCalculado = bruto !== null && tara !== null ? bruto.minus(tara) : null;

  if (recepcionPositiva && bruto !== null && tara !== null && tara.gte(bruto)) {
    problemas.push({
      code: 'TARA_CUBRE_EL_BRUTO',
      field: 'taraPorBultoKg',
      message: 'La tara se come todo el bruto: no queda mercadería que recibir.',
    });
  }

  let origen: OrigenDelPeso = 'SIN_MEDICION';
  let netoReal: Decimal | null = null;

  if (netoCorregido !== null) {
    origen = 'NETO_CORREGIDO';
    netoReal = netoCorregido;
  } else if (netoMedido !== null) {
    origen = 'NETO_MEDIDO';
    netoReal = netoMedido;
  } else if (netoCalculado !== null) {
    origen = 'BRUTO_MENOS_TARA';
    netoReal = netoCalculado;
  } else if (bruto !== null && tara === null && taraPorBulto === null) {
    /* Bruto pesado sin tara declarada: la tara es cero sólo si alguien lo dice. */
    origen = 'SIN_MEDICION';
    netoReal = null;
    problemas.push({
      code: 'BRUTO_SIN_TARA',
      field: 'taraPorBultoKg',
      message: 'Declará la tara por bulto, aunque sea cero, para convertir el bruto en neto.',
    });
  } else if (
    /* La regla 2: el papel entra al cálculo sólo declarado en bruto y confirmado. */
    soloHayPesoDelPapel &&
    facturado !== null &&
    m.basePesoFacturado === 'BRUTO' &&
    m.elPesoFacturadoEsLoPesado === true &&
    tara !== null
  ) {
    origen = 'BRUTO_MENOS_TARA';
    netoReal = facturado.minus(tara);
    if (recepcionPositiva && tara.gte(facturado)) {
      problemas.push({
        code: 'TARA_CUBRE_EL_BRUTO',
        field: 'taraPorBultoKg',
        message: 'La tara se come todo el bruto: no queda mercadería que recibir.',
      });
    }
  }

  if (netoReal !== null && netoReal.isNegative()) {
    problemas.push({
      code: 'NETO_NEGATIVO',
      field: 'brutoMedidoKg',
      message: 'El neto no puede dar negativo: revisá el bruto y la tara.',
    });
  }

  if (recepcionPositiva && netoReal !== null && netoReal.isZero()) {
    problemas.push({
      code: 'NETO_EN_CERO',
      field: 'brutoMedidoKg',
      message: 'Una recepción positiva no puede entrar con cero kilos.',
    });
  }

  /* La regla 3: con un problema, no hay neto. Queda pendiente. */
  if (problemas.length > 0) {
    return {
      taraTotalKg: tara === null ? null : tara.toDecimalPlaces(QTY_DP).toString(),
      netoCalculadoKg: netoCalculado === null ? null : netoCalculado.toDecimalPlaces(QTY_DP).toString(),
      netoRealKg: null,
      origen: 'SIN_MEDICION',
      problemas,
    };
  }

  return {
    taraTotalKg: tara === null ? null : tara.toDecimalPlaces(QTY_DP).toString(),
    netoCalculadoKg: netoCalculado === null ? null : netoCalculado.toDecimalPlaces(QTY_DP).toString(),
    netoRealKg: netoReal === null ? null : netoReal.toDecimalPlaces(QTY_DP).toString(),
    origen,
    problemas,
  };
}

/**
 * `aumento_pct = (precio_neto_actual ÷ precio_neto_anterior − 1) × 100`.
 *
 * Null cuando el anterior no es positivo: sin antecedente no hay porcentaje,
 * y un anterior en cero daría infinito. Devuelve la fracción en texto con
 * cuatro decimales, para guardarla sin perder precisión.
 */
export function aumentoPorcentual(
  precioAnterior: string | null | undefined,
  precioActual: string | null | undefined,
): string | null {
  const anterior = aDecimal(precioAnterior);
  const actual = aDecimal(precioActual);
  if (anterior === null || actual === null) return null;
  /* `isPositive()` da true en el cero, y un cero dividiría en infinito. */
  if (anterior.lte(0)) return null;
  return actual.div(anterior).minus(1).mul(100).toDecimalPlaces(4).toString();
}
