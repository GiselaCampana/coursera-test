import 'server-only';

/**
 * Si el publicador está encendido, y hacia dónde.
 *
 * Apagado por omisión: sin `CONTABILIDAD_EVENTOS_URL` no se encola ni se envía
 * nada, y la aplicación se comporta exactamente como antes de que esto
 * existiera. Encenderlo es un acto explícito de quien configura el ambiente.
 *
 * Y **no se puede encender en producción**, porque la integración está en
 * homologación: el contrato exige `sintetico: true` fuera de producción, los
 * asientos quedan en borrador y nadie acordó todavía qué pasa con un asiento
 * real. Un interruptor que se puede prender por error en el ambiente
 * equivocado no es un interruptor, es una trampa.
 */

export const CONTRATO_COMPRAS = { nombre: 'contabilidad.compras', version: 1 } as const;
export const CONTRATO_STOCK = { nombre: 'contabilidad.stock', version: 1 } as const;

export interface DestinoContabilidad {
  url: string;
  secreto: string;
  ambiente: string;
  /** El contrato lo exige fuera de producción, y acá siempre es fuera. */
  sintetico: boolean;
}

export class ContabilidadEnProduccionError extends Error {
  constructor(ambiente: string) {
    super(
      `La publicación a Contabilidad no puede encenderse en un ambiente de producción ` +
        `(CONTABILIDAD_AMBIENTE="${ambiente}"). La integración está en homologación: ` +
        'los asientos quedan en borrador y el contrato exige marcar los eventos como sintéticos.',
    );
    this.name = 'ContabilidadEnProduccionError';
  }
}

/** Ambientes donde esto puede correr. Cualquier otro valor se rechaza. */
const AMBIENTES_PERMITIDOS = ['desarrollo', 'pruebas', 'homologacion'] as const;

/**
 * Lee la configuración, o devuelve `null` si está apagado.
 *
 * Falla fuerte en dos casos, en vez de apagarse en silencio: ambiente de
 * producción, y URL configurada sin secreto. El segundo importa porque un
 * publicador sin secreto firmaría con una cadena vacía y el receptor
 * contestaría 401 a todo, lo que se vería como «Contabilidad rechaza» cuando en
 * realidad falta una variable.
 */
export function destinoDeContabilidad(sistema: 'COMPRAS' | 'STOCK'): DestinoContabilidad | null {
  const url = process.env.CONTABILIDAD_EVENTOS_URL?.trim();
  if (!url) return null;

  const ambiente = (process.env.CONTABILIDAD_AMBIENTE ?? '').trim().toLowerCase();
  if (!(AMBIENTES_PERMITIDOS as readonly string[]).includes(ambiente)) {
    throw new ContabilidadEnProduccionError(ambiente || '(sin definir)');
  }

  const secreto = (
    sistema === 'COMPRAS'
      ? process.env.CONTABILIDAD_SECRETO_COMPRAS
      : process.env.CONTABILIDAD_SECRETO_STOCK
  )?.trim();
  if (!secreto) {
    throw new Error(
      `Falta el secreto de integración de ${sistema} ` +
        `(CONTABILIDAD_SECRETO_${sistema}). Sin él la firma saldría vacía y Contabilidad ` +
        'rechazaría todo con 401, que parece un problema del receptor y no lo es.',
    );
  }
  if (secreto.length < 32) {
    throw new Error(
      `El secreto de integración de ${sistema} tiene ${secreto.length} caracteres y el ` +
        'contrato pide al menos 32.',
    );
  }

  return { url, secreto, ambiente, sintetico: true };
}

/**
 * El CUIT con el que Don Ginés compra, si se sabe.
 *
 * Nulo mientras no esté resuelto, y entonces el evento viaja sin él. **No es un
 * campo que haga falta para que el circuito funcione**: Contabilidad resuelve la
 * entidad con sus propias reglas, por sucursal y fecha, y el CUIT que informa el
 * origen le sirve de contraste —si no coincide con lo que dice su regla, lo deja
 * anotado como observación en el asiento—.
 *
 * Por eso vale la pena informarlo cuando se sepa: es lo que hace que una
 * sucursal mal asignada del otro lado se note, en vez de quedar un asiento
 * atribuido a una entidad que nadie eligió.
 *
 * Es **uno solo para toda la aplicación** a propósito. Si los tres locales
 * facturaran bajo CUIT distintos, esto tiene que pasar a ser un dato por
 * sucursal, y hasta saberlo un único valor configurado es más honesto que tres
 * columnas vacías.
 */
export function cuitDelComprador(): string | null {
  const v = process.env.CONTABILIDAD_CUIT_COMPRADOR?.trim();
  return v ? v : null;
}

/** ¿Hay que encolar? Se consulta dentro de la transacción del hecho. */
export function sePublicaAContabilidad(): boolean {
  return Boolean(process.env.CONTABILIDAD_EVENTOS_URL?.trim());
}

/** Parámetros de reintento. Del ambiente, con valores razonables por omisión. */
export function parametrosDePublicacion() {
  const numero = (nombre: string, omision: number) => {
    const v = Number(process.env[nombre]);
    return Number.isFinite(v) && v > 0 ? v : omision;
  };
  return {
    intentosMax: numero('CONTABILIDAD_INTENTOS_MAX', 6),
    esperaBaseMs: numero('CONTABILIDAD_ESPERA_BASE_MS', 30_000),
    esperaMaxMs: numero('CONTABILIDAD_ESPERA_MAX_MS', 900_000),
    /*
     * Un minuto y medio de paciencia por intento.
     *
     * El servicio de Contabilidad está en el plan gratuito de Render y tarda
     * cerca de un minuto en despertar. Un tiempo máximo más corto convertiría
     * cada primer envío del día en un reintento.
     */
    tiempoMaxMs: numero('CONTABILIDAD_TIEMPO_MAX_MS', 90_000),
    lote: numero('CONTABILIDAD_LOTE', 25),
  };
}


/**
 * ¿Se intenta enviar apenas se confirma, sin esperar al disparo de la ruta?
 *
 * Apagado por omisión, y el motivo no es timidez: un envío en segundo plano
 * hace **no determinista** todo lo que mire la bandeja inmediatamente después
 * de confirmar. Las pruebas del publicador —las mismas con las que Contabilidad
 * valida el contrato de los dos lados— confirman una factura y después llaman
 * al envío para comprobar qué pasó; con el envío automático siempre encendido,
 * a veces ya no queda nada que enviar y la prueba mide otra cosa cada vez.
 *
 * Así que es un interruptor explícito: encendido en el servicio desplegado,
 * donde lo que importa es que la factura llegue sin que nadie la empuje;
 * apagado donde lo que importa es poder observar la bandeja paso a paso.
 *
 * No reemplaza a la ruta de envío ni a su tarea programada: ésa es la que
 * reintenta lo que falló y manda lo que quedó pendiente mientras el servicio
 * dormía. Esto sólo acelera el caso normal.
 */
export function enviaAlConfirmar(): boolean {
  const v = (process.env.CONTABILIDAD_ENVIO_INMEDIATO ?? '').trim().toLowerCase();
  return v === '1' || v === 'true' || v === 'si' || v === 'sí';
}
