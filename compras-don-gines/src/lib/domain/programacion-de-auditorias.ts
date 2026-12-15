import { createHash } from 'node:crypto';

/**
 * # Cuándo le toca a un programa, y a qué hora exacta
 *
 * Código puro: no toca la base ni los permisos. Está separado para poder
 * probarlo con fechas a mano, que es la única forma razonable de verificar algo
 * que depende del calendario.
 *
 * ## La regla que gobierna este archivo
 *
 * **El que cuenta no puede poder adivinar cuándo le va a tocar.** Si la
 * auditoría cae todos los martes a las nueve, a la tercera semana deja de ser
 * una auditoría: el que quiera que le dé bien acomoda la góndola el lunes.
 *
 * De ahí salen las dos decisiones de abajo.
 */

export type Frecuencia = 'DIARIA' | 'SEMANAL' | 'QUINCENAL' | 'MENSUAL';

export interface Programa {
  id: string;
  frequency: Frecuencia;
  /** Qué días puede caer, 0 = domingo. Vacío: cualquier día. */
  daysOfWeek: number[];
  windowStartMinute: number;
  windowEndMinute: number;
}

/**
 * **La hora dentro de la franja, sorteada pero reproducible.**
 *
 * Dos propiedades que parecen opuestas y las dos hacen falta:
 *
 * - **Impredecible para el que cuenta.** Deriva de un hash del programa y del
 *   día, así que de un martes al siguiente no hay patrón que se pueda ver desde
 *   la góndola.
 * - **Estable para el servidor.** El mismo programa y el mismo día dan siempre
 *   el mismo minuto. Si se sorteara con un número al azar de verdad, cada
 *   disparo del reloj daría una hora distinta y la tarea aparecería en el
 *   primer disparo que tuviera suerte —que es otra forma de decir «siempre a la
 *   hora del primer disparo del día»—.
 *
 * El `forDate` entra en el hash, así que el minuto cambia todos los días. El
 * `id` del programa también, así que dos programas de la misma sucursal no caen
 * juntos.
 */
export function minutoSorteado(programa: Programa, forDate: string): number {
  const inicio = Math.max(0, Math.min(programa.windowStartMinute, 24 * 60 - 1));
  const fin = Math.max(inicio, Math.min(programa.windowEndMinute, 24 * 60 - 1));
  const ancho = fin - inicio;
  if (ancho === 0) return inicio;

  const hash = createHash('sha256').update(`${programa.id}:${forDate}`).digest();
  /* Cuatro bytes alcanzan de sobra para un rango de minutos de un día. */
  const n = hash.readUInt32BE(0);
  return inicio + (n % (ancho + 1));
}

/**
 * ¿A este programa le toca este día?
 *
 * La frecuencia dice cada cuánto y `daysOfWeek` dice en qué días puede caer. Se
 * combinan: un programa semanal con `[2]` cae los martes; uno semanal sin días
 * cae una vez por semana, el día que el calendario le dé.
 *
 * Las semanas y las quincenas se cuentan desde una época fija y no desde la
 * creación del programa, para que apagar y volver a encender un programa no
 * corra su calendario.
 */
export function leTocaHoy(programa: Programa, forDate: string): boolean {
  const dia = diaDeLaSemana(forDate);
  if (programa.daysOfWeek.length > 0 && !programa.daysOfWeek.includes(dia)) return false;

  switch (programa.frequency) {
    case 'DIARIA':
      return true;

    case 'SEMANAL':
    case 'QUINCENAL': {
      const semanas = Math.floor(diasDesdeLaEpoca(forDate) / 7);
      const cada = programa.frequency === 'SEMANAL' ? 1 : 2;
      /*
       * Con días elegidos, el filtro de arriba ya decidió qué día de la semana
       * es; acá sólo queda saber si esta semana le toca.
       */
      if (programa.daysOfWeek.length > 0) return semanas % cada === 0;
      /*
       * Sin días elegidos cae un día por semana (o por quincena), y cuál es
       * depende del programa Y de la semana.
       *
       * Que cambie de una semana a la otra es el punto: un semanal que cayera
       * siempre el martes dejaría la góndola ordenada los martes a la mañana y
       * sin mirar el resto. Como efecto secundario, dos programas semanales
       * casi nunca caen el mismo día, que también conviene.
       *
       * Consecuencia que no es obvia: entre una caída y la siguiente puede
       * haber desde un día hasta trece. Lo que el programa promete es una por
       * cada siete días, no una cada siete días exactos.
       */
      if (semanas % cada !== 0) return false;
      return dia === elegidoDeLaSemana(programa.id, semanas);
    }

    case 'MENSUAL': {
      const [, mes] = forDate.split('-');
      if (programa.daysOfWeek.length > 0) {
        /*
         * Mensual con días elegidos: el primero de esos días en el mes. Si no,
         * un programa mensual «los martes» caería los cuatro martes del mes.
         */
        return esElPrimeroDelMes(forDate, dia);
      }
      const diaDelMes = Number(forDate.split('-')[2]);
      return diaDelMes === elegidoDelMes(programa.id, mes!);
    }
  }
}

/** Día de la semana de una fecha "YYYY-MM-DD", 0 = domingo. */
export function diaDeLaSemana(forDate: string): number {
  const [a, m, d] = forDate.split('-').map(Number);
  return new Date(Date.UTC(a!, m! - 1, d!)).getUTCDay();
}

function diasDesdeLaEpoca(forDate: string): number {
  const [a, m, d] = forDate.split('-').map(Number);
  return Math.floor(Date.UTC(a!, m! - 1, d!) / 86_400_000);
}

/** Qué día de la semana le toca a este programa, estable y repartido. */
function elegidoDeLaSemana(id: string, semanas: number): number {
  const hash = createHash('sha256').update(`${id}:semana:${semanas}`).digest();
  return hash[0]! % 7;
}

/** Qué día del mes le toca. Se acota a 28 para que exista en febrero. */
function elegidoDelMes(id: string, mes: string): number {
  const hash = createHash('sha256').update(`${id}:mes:${mes}`).digest();
  return (hash[0]! % 28) + 1;
}

/** ¿Es la primera vez en el mes que cae este día de la semana? */
function esElPrimeroDelMes(forDate: string, dia: number): boolean {
  const diaDelMes = Number(forDate.split('-')[2]);
  return diaDelMes <= 7 && diaDeLaSemana(forDate) === dia;
}

/**
 * **Elegir al azar, de forma reproducible.**
 *
 * Mismo motivo que la hora: el reloj puede correr varias veces antes de que la
 * ocurrencia se genere, y la lista de artículos no puede cambiar en cada
 * pasada. Con la semilla del programa y el día, la elección es siempre la
 * misma hasta que se genera.
 *
 * Es un Fisher-Yates cuyos números salen del hash de la semilla, uno por paso.
 *
 * HALLAZGO que obligó a escribirlo así: la primera versión usaba un generador
 * congruencial lineal con el estado en un `number`. El producto de sus dos
 * constantes pasa de 2^53, así que JavaScript redondeaba en cada paso y el
 * generador perdía casi toda su variedad: en treinta días de sorteos sobre
 * diez artículos, dos no salían NUNCA. Un programa aleatorio que mira siempre
 * el mismo rincón de la góndola es un programa fijo con otro nombre, y el
 * rincón que no mira nunca es justo donde conviene no mirar.
 *
 * Derivar cada número de `sha256(semilla:paso)` no tiene ese problema y sigue
 * siendo reproducible, que es lo que hace falta: el reloj puede correr varias
 * veces antes de que la ocurrencia se genere, y la lista no puede cambiar en
 * cada pasada.
 */
export function elegirAlAzar<T>(elementos: T[], cuantos: number, semilla: string): T[] {
  const copia = [...elementos];

  for (let i = copia.length - 1; i > 0; i -= 1) {
    const hash = createHash('sha256').update(`${semilla}:${i}`).digest();
    const j = hash.readUInt32BE(0) % (i + 1);
    [copia[i], copia[j]] = [copia[j]!, copia[i]!];
  }
  return copia.slice(0, Math.max(0, cuantos));
}
