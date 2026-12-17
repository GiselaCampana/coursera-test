import { Decimal, QTY_DP } from '@/lib/money';

/**
 * **El reparto de una recepción entre sucursales.**
 *
 * La compra general existía a medias: el comprobante se podía marcar como
 * «compra general de la empresa», pero la recepción metía TODA la mercadería
 * en la sucursal donde se había cargado el papel. La pantalla prometía que «la
 * mercadería se reparte cuando se declara dónde entró» y no había dónde
 * declararlo. Esto es ese dónde.
 *
 * Todo lo de acá es puro: no toca la base ni la red. Lo usan la pantalla —que
 * muestra lo que va a pasar— y el servicio —que lo escribe—, y por eso no
 * pueden discrepar. La regla que protege el inventario es una sola:
 *
 * > **La suma de lo repartido es exactamente lo que entró. Ni un gramo más, ni
 * > un gramo menos.**
 *
 * No es formalismo. Un reparto que suma de menos deja kilos que se compraron,
 * se pagaron y no están en ninguna sucursal: aparecen como faltante en la
 * primera auditoría y nadie va a poder explicar de dónde salió la diferencia.
 * Uno que suma de más inventa existencias, que es peor, porque nadie reclama
 * mercadería que el sistema dice tener.
 *
 * Por eso acá no hay tolerancia de redondeo. La tolerancia es una decisión de
 * la auditoría de existencias, sobre mercadería que se evapora de verdad —el
 * goteo de la cámara, el recorte—, y vive en `tolerancias.ts`. Un reparto no
 * tiene nada que evaporarse: es aritmética, y la aritmética cierra.
 */

/** Lo que una persona declara: cuántos kilos (o unidades) van a cada sucursal. */
export interface ParteDelReparto {
  branchId: string;
  /** En la unidad de existencia del renglón. Texto exacto, nunca `number`. */
  cantidad: string;
}

export type CodigoDeErrorDeReparto =
  | 'SIN_PARTES'
  | 'SUCURSAL_REPETIDA'
  | 'SUCURSAL_NO_PERMITIDA'
  | 'CANTIDAD_ILEGIBLE'
  | 'CANTIDAD_NO_POSITIVA'
  | 'DEMASIADOS_DECIMALES'
  | 'NO_SUMA';

export interface ErrorDeReparto {
  codigo: CodigoDeErrorDeReparto;
  /** En castellano y accionable: lo lee quien está recibiendo el camión. */
  mensaje: string;
  branchId?: string;
}

/**
 * Lee una cantidad escrita por una persona.
 *
 * Acepta la coma decimal, que es como se escribe acá, y devuelve `null` si no
 * es un número. No acepta negativos ni cero: una sucursal que no recibe nada
 * no se escribe con un cero, se saca del reparto. Parece lo mismo y no lo es
 * —un cero deja un movimiento de cero kilos en el libro de esa sucursal, que
 * después hay que explicar—.
 */
export function leerCantidad(texto: string): Decimal | null {
  const limpio = (texto ?? '').trim().replace(/\s+/g, '').replace(',', '.');
  if (limpio === '' || !/^\d*\.?\d*$/.test(limpio)) return null;
  try {
    const valor = new Decimal(limpio);
    if (!valor.isFinite()) return null;
    return valor;
  } catch {
    return null;
  }
}

/**
 * Valida un reparto contra lo que realmente entra por ese renglón.
 *
 * `cantidadQueEntra` es la cantidad en unidad de existencia que la recepción
 * iba a escribir: lo pesado en balanza si se pesó, y si no lo del comprobante
 * convertido. El reparto se hace sobre eso y no sobre lo facturado, porque lo
 * que se guarda en cada sucursal es lo que entró, no lo que el proveedor dice
 * que mandó.
 */
export function validarReparto(input: {
  /** Canónica, como la escribe el libro: punto decimal, no coma. La pone el sistema. */
  cantidadQueEntra: string;
  partes: ParteDelReparto[];
  /** Las sucursales a las que esta persona puede mandar mercadería. */
  sucursalesPermitidas: string[];
  /** Para los mensajes: el identificador y el nombre de cada sucursal. */
  nombres?: Record<string, string>;
}): ErrorDeReparto[] {
  const errores: ErrorDeReparto[] = [];
  const nombre = (id: string) => input.nombres?.[id] ?? 'esa sucursal';

  if (input.partes.length === 0) {
    return [
      {
        codigo: 'SIN_PARTES',
        mensaje: 'El reparto está vacío: declará a qué sucursal entra la mercadería.',
      },
    ];
  }

  const vistas = new Set<string>();
  let suma = new Decimal(0);

  for (const parte of input.partes) {
    if (vistas.has(parte.branchId)) {
      errores.push({
        codigo: 'SUCURSAL_REPETIDA',
        branchId: parte.branchId,
        mensaje: `${nombre(parte.branchId)} aparece dos veces en el reparto. Poné una sola cantidad por sucursal.`,
      });
      continue;
    }
    vistas.add(parte.branchId);

    if (!input.sucursalesPermitidas.includes(parte.branchId)) {
      errores.push({
        codigo: 'SUCURSAL_NO_PERMITIDA',
        branchId: parte.branchId,
        mensaje: `No podés mandar mercadería a ${nombre(parte.branchId)}.`,
      });
      continue;
    }

    const valor = leerCantidad(parte.cantidad);
    if (valor === null) {
      errores.push({
        codigo: 'CANTIDAD_ILEGIBLE',
        branchId: parte.branchId,
        mensaje: `La cantidad de ${nombre(parte.branchId)} no se entiende. Escribí un número, con coma para los decimales.`,
      });
      continue;
    }
    if (valor.lessThanOrEqualTo(0)) {
      errores.push({
        codigo: 'CANTIDAD_NO_POSITIVA',
        branchId: parte.branchId,
        mensaje: `${nombre(parte.branchId)} tiene cantidad cero o negativa. Si no recibe nada, sacala del reparto.`,
      });
      continue;
    }
    if (valor.decimalPlaces() > QTY_DP) {
      errores.push({
        codigo: 'DEMASIADOS_DECIMALES',
        branchId: parte.branchId,
        mensaje: `La cantidad de ${nombre(parte.branchId)} tiene más de ${QTY_DP} decimales. El libro guarda hasta ${QTY_DP}.`,
      });
      continue;
    }
    suma = suma.plus(valor);
  }

  /* Si algo no se pudo leer, la suma no significa nada: no se dice dos veces. */
  if (errores.length > 0) return errores;

  const entra = new Decimal(input.cantidadQueEntra);
  if (!suma.equals(entra)) {
    const diferencia = entra.minus(suma);
    const falta = diferencia.greaterThan(0);
    errores.push({
      codigo: 'NO_SUMA',
      mensaje: falta
        ? `Faltan ${canonico(diferencia)} por repartir: entran ${canonico(entra)} y asignaste ${canonico(suma)}.`
        : `Estás repartiendo ${canonico(diferencia.abs())} de más: entran ${canonico(entra)} y asignaste ${canonico(suma)}.`,
    });
  }

  return errores;
}

/**
 * Lo que queda sin repartir. Negativo si se pasó.
 *
 * Es el número del atajo «el resto acá», que es como se usa de verdad: quien
 * recibe escribe lo que se lleva cada local chico y lo que sobra queda en el
 * suyo, sin hacer la resta de memoria arriba del camión.
 */
export function loQueFalta(cantidadQueEntra: string, partes: ParteDelReparto[]): Decimal {
  let suma = new Decimal(0);
  for (const p of partes) {
    const valor = leerCantidad(p.cantidad);
    if (valor !== null) suma = suma.plus(valor);
  }
  return new Decimal(cantidadQueEntra).minus(suma);
}

/**
 * Reparte un total acompañando a las cantidades, sin perder ni inventar nada.
 *
 * Para qué: el renglón no lleva sólo una cantidad. Lleva además lo facturado
 * —que puede estar en otra unidad—, el peso que entra al libro y las piezas.
 * Esos tres acompañan al reparto en proporción, y la proporción con decimales
 * no cierra sola: tres partes iguales de 10 kg dan 3,333 cada una y el libro
 * queda con 9,999.
 *
 * El método es el del resto mayor: se reparte lo que da exacto y el sobrante se
 * entrega de a una unidad mínima, empezando por quien quedó con el resto más
 * grande. Así la suma es **idéntica** al total y el desvío de cada parte es a
 * lo sumo esa unidad mínima. Y es determinístico: dos corridas con los mismos
 * datos dan lo mismo, que es condición para que reintentar una recepción no
 * escriba movimientos distintos.
 */
export function repartirProporcional(
  total: Decimal,
  pesos: Decimal[],
  decimales: number,
): Decimal[] {
  if (pesos.length === 0) return [];
  /*
   * El total, a la precisión en la que se va a repartir.
   *
   * Sin esto, un total con más decimales de los que admite el destino deja un
   * sobrante que no es múltiplo de la unidad mínima, y la última parte se lleva
   * una fracción que su columna no puede guardar. El número que se reparte
   * tiene que ser el número que se puede escribir.
   */
  const objetivo = total.toDecimalPlaces(decimales);
  const sumaDePesos = pesos.reduce((a, b) => a.plus(b), new Decimal(0));
  if (sumaDePesos.isZero()) {
    /* Sin proporción posible: todo a la primera parte, que es mejor que perderlo. */
    return pesos.map((_, i) => (i === 0 ? objetivo : new Decimal(0)));
  }

  const exactos = pesos.map((p) => objetivo.times(p).dividedBy(sumaDePesos));
  const truncados = exactos.map((v) => v.toDecimalPlaces(decimales, Decimal.ROUND_DOWN));
  const asignado = truncados.reduce((a, b) => a.plus(b), new Decimal(0));
  const unidad = new Decimal(1).dividedBy(new Decimal(10).pow(decimales));

  let sobrante = objetivo.minus(asignado);
  if (sobrante.lessThanOrEqualTo(0)) return truncados;

  /*
   * El orden: primero el resto más grande; a igual resto, el que viene antes.
   * El desempate por posición es lo que lo hace determinístico —sin él, dos
   * partes con el mismo resto podrían alternarse entre corridas—.
   */
  const orden = exactos
    .map((v, i) => ({ i, resto: v.minus(truncados[i]) }))
    .sort((a, b) => {
      const c = b.resto.comparedTo(a.resto);
      return c !== 0 ? c : a.i - b.i;
    });

  const resultado = [...truncados];
  let k = 0;
  while (sobrante.greaterThan(0) && k < orden.length * 2) {
    const destino = orden[k % orden.length].i;
    const paso = Decimal.min(unidad, sobrante);
    resultado[destino] = resultado[destino].plus(paso);
    sobrante = sobrante.minus(paso);
    k += 1;
  }
  return resultado;
}

/**
 * Lo mismo, con piezas: números enteros que tienen que sumar el total.
 *
 * Las piezas no admiten decimales —media caja no existe— así que acá la unidad
 * mínima es uno. Si hay menos piezas que sucursales, alguna se queda sin
 * piezas declaradas, y está bien: el movimiento igual lleva su cantidad.
 */
export function repartirPiezas(total: number, pesos: Decimal[]): number[] {
  const repartido = repartirProporcional(new Decimal(total), pesos, 0);
  return repartido.map((v) => v.toNumber());
}

/** Tres decimales, sin ceros de relleno: «3» y «3.000» son la misma cantidad. */
export function canonico(valor: Decimal): string {
  return valor.toDecimalPlaces(QTY_DP).toString();
}
