import { Decimal } from '@/lib/money';

/**
 * # Qué diferencia es normal y cuál no
 *
 * Este archivo no toca la base ni los permisos: dada una diferencia y la
 * tolerancia que le corresponde, dice en cuál de cuatro casos cae. Está
 * separado del servicio justamente para que la regla se pueda probar con
 * números a mano, sin sembrar un inventario.
 *
 * ## Las dos decisiones que sostienen todo
 *
 * **No hay tolerancia universal.** No es una falta de tiempo: es que no
 * existe. Un queso que se fetea pierde en el corte, una botella no pierde
 * nada, y el 1 % que es razonable para el primero es una licencia de dos
 * botellas por caja para la segunda. Un número único sería o demasiado
 * estricto para el queso o demasiado generoso para la botella, y lo segundo es
 * peor, porque un faltante tolerado no vuelve a mirarse nunca.
 *
 * **Una diferencia sin tolerancia definida no es una diferencia aceptable.**
 * Es una diferencia sobre la que nadie decidió todavía. Por eso
 * `SIN_TOLERANCIA` existe como caso propio y no colapsa en «dentro de lo
 * normal»: la ausencia de una regla no puede funcionar como permiso. Tampoco
 * colapsa en «faltante»: decir que falta algo cuando nadie fijó el margen
 * sería inventar una merma, que es el otro error que se pidió no cometer.
 */

/** La tolerancia que se le aplica a un artículo, ya resuelta. */
export interface ToleranciaAplicable {
  /** Porcentaje sobre el saldo esperado, como fracción: 0,02 es el 2 %. */
  percent: Decimal | null;
  /** Cantidad fija, en la unidad de existencia del artículo. */
  absolute: Decimal | null;
}

export type ClaseDeDiferencia =
  | 'DENTRO_DE_TOLERANCIA'
  | 'FALTANTE_FUERA_DE_TOLERANCIA'
  | 'SOBRANTE_ANORMAL'
  | 'SIN_TOLERANCIA';

export interface DiferenciaClasificada {
  diferencia: Decimal;
  /** La diferencia como fracción del esperado, o null si el esperado es cero. */
  porcentaje: Decimal | null;
  /** Cuánto se tolera, en la unidad del artículo. Null si no hay tolerancia. */
  margen: Decimal | null;
  clase: ClaseDeDiferencia;
}

/**
 * **El margen en unidades, a partir de la tolerancia y del saldo esperado.**
 *
 * Cuando están las dos formas, el margen es **el mayor de los dos**, y no el
 * menor ni la suma.
 *
 * Por qué el mayor: las dos formas cubren extremos opuestos y cada una es
 * inútil en el extremo de la otra. El porcentaje acompaña el volumen —el 2 %
 * de 80 kg son 1,6 kg, que es lo que de verdad se pierde feteando 80 kg— pero
 * se vuelve insignificante abajo: el 2 % de 0,30 kg son 6 gramos, menos que lo
 * que varía una balanza. El absoluto es ese piso. Al revés, un absoluto solo
 * sería ridículamente estricto en volumen: 0,2 kg de margen sobre 200 kg es
 * exigir una precisión del uno por mil contando a mano.
 *
 * Tomar el menor dejaría a cada forma arruinando a la otra, y la suma sería
 * una tercera tolerancia que nadie definió.
 */
export function margenEnUnidades(
  tolerancia: ToleranciaAplicable | null,
  esperado: Decimal,
): Decimal | null {
  if (!tolerancia) return null;
  const porPorcentaje = tolerancia.percent ? esperado.abs().times(tolerancia.percent) : null;
  const porAbsoluto = tolerancia.absolute ? tolerancia.absolute.abs() : null;
  if (porPorcentaje && porAbsoluto) {
    return porPorcentaje.gte(porAbsoluto) ? porPorcentaje : porAbsoluto;
  }
  return porPorcentaje ?? porAbsoluto;
}

/**
 * **Clasificar una diferencia.**
 *
 * Un sobrante chico, dentro del margen, se clasifica como dentro de tolerancia
 * y no como sobrante anormal: a la balanza le erra para los dos lados, y quien
 * cuenta a mano también. «Anormal» es lo que no entra en el margen. Lo que sí
 * entra, entre para arriba o para abajo, es el ruido que el margen describe.
 *
 * Fuera del margen los dos lados **no** son simétricos, y por eso son dos
 * casos y no uno: que falte mercadería tiene explicaciones conocidas —se
 * rompió, se venció, se recortó, se la llevaron—; que sobre no tiene ninguna
 * buena. Si hay más de lo que el libro dice, algo entró sin asentarse o algo
 * salió sin descontarse, y en los dos casos el error está antes del recuento.
 * De ahí que el sobrante se llame anormal aunque sea «a favor».
 */
export function clasificarDiferencia(input: {
  esperado: Decimal;
  contado: Decimal;
  tolerancia: ToleranciaAplicable | null;
}): DiferenciaClasificada {
  const diferencia = input.contado.minus(input.esperado);
  const porcentaje = input.esperado.isZero()
    ? null
    : diferencia.dividedBy(input.esperado.abs()).toDecimalPlaces(6);
  const margen = margenEnUnidades(input.tolerancia, input.esperado);

  /*
   * Contó exactamente lo que el libro decía. No hay nada que tolerar, así que
   * tampoco hay nada que esperar de una tolerancia que no esté definida: esta
   * línea no es un pendiente para nadie.
   */
  if (diferencia.isZero()) {
    return { diferencia, porcentaje, margen, clase: 'DENTRO_DE_TOLERANCIA' };
  }

  if (!margen) {
    return { diferencia, porcentaje, margen: null, clase: 'SIN_TOLERANCIA' };
  }

  if (diferencia.abs().lte(margen)) {
    return { diferencia, porcentaje, margen, clase: 'DENTRO_DE_TOLERANCIA' };
  }

  return {
    diferencia,
    porcentaje,
    margen,
    clase: diferencia.isNegative() ? 'FALTANTE_FUERA_DE_TOLERANCIA' : 'SOBRANTE_ANORMAL',
  };
}

/** Si esta clase de diferencia tiene que avisarle a los propietarios. */
export function requiereAviso(clase: ClaseDeDiferencia): boolean {
  return clase === 'FALTANTE_FUERA_DE_TOLERANCIA' || clase === 'SOBRANTE_ANORMAL';
}
