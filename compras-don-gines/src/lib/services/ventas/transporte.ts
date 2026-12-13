import 'server-only';
import type { SobreDeVentas } from './contrato';

/**
 * **El transporte real hacia Ventas y Caja.**
 *
 * Un POST con el sobre firmado a la ruta de eventos de Ventas, que no pide
 * sesión de nadie: la credencial es la firma del sobre. Las reglas son las
 * mismas que ya gobiernan el transporte hacia Control de Stock, y por las
 * mismas razones:
 *
 * - **Sin configuración no abre un socket.** Falta la URL o el secreto y
 *   contesta que falta configurar, nombrando la variable —el nombre, nunca el
 *   valor—. Un pedido a medias contra un destino adivinado es peor que ninguno.
 * - **Sólo https**, salvo contra la máquina local, que es lo que hace falta
 *   para las pruebas y la homologación. Un destino en http es mandar la firma
 *   en claro sin que nada lo advierta.
 * - **El secreto no sale de acá.** No se registra, no entra en el motivo de un
 *   rechazo y no vuelve en una respuesta. Los motivos nombran el código de
 *   estado y nada más.
 * - **Lo que no se sabe no se da por enviado.** Un corte o un tiempo agotado es
 *   recuperable, no fallido: puede haber llegado, y por eso el reintento va con
 *   la misma clave, que es la identidad del evento para el receptor.
 */

const NOMBRE_URL = 'VENTAS_EVENTOS_URL';

/** Cuánto se espera antes de darse por vencido. */
const TIEMPO_LIMITE_MS = 15_000;
/** Cuánto se acepta leer de la respuesta. Un acuse no llega ni cerca. */
const RESPUESTA_LIMITE_BYTES = 100_000;

export type ClaseDeRespuesta =
  /** Ventas contestó con su resultado. Lo que diga se interpreta después. */
  | 'RESPONDIO'
  /**
   * No se sabe si llegó, o llegó y pidió esperar: corte, tiempo agotado, un
   * 5xx o un 429 del límite de pedidos. Se reintenta con la misma clave.
   */
  | 'RECUPERABLE'
  /** Falta configuración nuestra. No se intentó nada. */
  | 'SIN_CONFIGURAR'
  /** El destino contestó algo que no es su contrato. Lo mira una persona. */
  | 'INESPERADO';

export interface RespuestaDeVentas {
  clase: ClaseDeRespuesta;
  /** `APLICADA`, `YA_RECIBIDA`, `EN_REVISION`, … cuando contestó. */
  resultado?: string;
  /** El código del rechazo, cuando lo hay. */
  codigo?: string | null;
  /** Para el registro. Nunca lleva el sobre, la firma ni el secreto. */
  motivo: string;
  /**
   * Cuánto pidió esperar el otro lado, en milisegundos.
   *
   * Sale de `Retry-After` cuando el límite de pedidos lo manda. La bandeja lo
   * respeta si es más largo que su propia espera: insistir antes de lo que el
   * receptor pidió es gastar intentos para que los rechace de nuevo.
   */
  esperaSugeridaMs?: number;
}

export interface TransporteDeVentas {
  enviar(sobre: SobreDeVentas, firma: string): Promise<RespuestaDeVentas>;
}

/**
 * Lee `Retry-After`, en segundos o como fecha, y lo acota.
 *
 * Es un encabezado que escribe el otro lado, así que se trata como todo lo que
 * viene de afuera: si no se entiende, no se usa; y si pide esperar un día, se
 * recorta a una hora, porque una espera sin techo es una fila que nadie mira.
 */
export function esperaPedida(
  crudo: string | null,
  ahoraMs: number = Date.now(),
): number | null {
  if (!crudo) return null;
  const texto = crudo.trim();
  const segundos = Number(texto);
  const ms = Number.isFinite(segundos)
    ? segundos * 1000
    : Number.isNaN(Date.parse(texto))
      ? null
      : Date.parse(texto) - ahoraMs;
  if (ms === null || !Number.isFinite(ms) || ms <= 0) return null;
  return Math.min(ms, 60 * 60_000);
}

/** Qué falta configurar. **Devuelve nombres, nunca valores.** */
export function faltaConfigurarElEnvio(): string[] {
  const nombres = [
    NOMBRE_URL,
    'VENTAS_SECRETO_COMPRAS',
    'VENTAS_AMBIENTE',
    'VENTAS_CONTRATO_VERIFICADO',
  ];
  return nombres.filter((n) => !process.env[n]?.trim());
}

export const TRANSPORTE_HTTP: TransporteDeVentas = {
  async enviar(sobre: SobreDeVentas, firma: string): Promise<RespuestaDeVentas> {
    const url = process.env[NOMBRE_URL]?.trim();
    if (!url) {
      return {
        clase: 'SIN_CONFIGURAR',
        motivo: `El envío a Ventas no está configurado: falta ${NOMBRE_URL}.`,
      };
    }

    let destino: URL;
    try {
      destino = new URL(url);
    } catch {
      return { clase: 'SIN_CONFIGURAR', motivo: `${NOMBRE_URL} no es una dirección válida.` };
    }
    const esLocal = ['localhost', '127.0.0.1', '::1'].includes(destino.hostname);
    if (destino.protocol !== 'https:' && !(destino.protocol === 'http:' && esLocal)) {
      return {
        clase: 'SIN_CONFIGURAR',
        motivo: `${NOMBRE_URL} tiene que ser https (o http contra la máquina local).`,
      };
    }

    const control = new AbortController();
    const reloj = setTimeout(() => control.abort(), TIEMPO_LIMITE_MS);

    let respuesta: Response;
    try {
      respuesta = await fetch(destino, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sobre, firma }),
        signal: control.signal,
        cache: 'no-store',
      });
    } catch {
      return {
        clase: 'RECUPERABLE',
        motivo: 'Ventas no respondió a tiempo. Se reintenta con la misma clave.',
      };
    } finally {
      clearTimeout(reloj);
    }

    /*
     * El límite de pedidos no es un rechazo del costo: es «ahora no».
     *
     * Tiene que volver a la cola, no a revisión. Si no se tratara así, una
     * ráfaga de la bandeja contra un receptor con límite mandaría costos
     * buenos a revisión por estar apurados.
     */
    if (respuesta.status === 429 || respuesta.status >= 500) {
      const espera = esperaPedida(respuesta.headers.get('retry-after'));
      return {
        clase: 'RECUPERABLE',
        motivo:
          respuesta.status === 429
            ? `Ventas pidió esperar (${respuesta.status}). Se reintenta con la misma clave.`
            : `Ventas contestó ${respuesta.status}. Se reintenta con la misma clave.`,
        ...(espera === null ? {} : { esperaSugeridaMs: espera }),
      };
    }

    let texto: string;
    try {
      texto = (await respuesta.text()).slice(0, RESPUESTA_LIMITE_BYTES);
    } catch {
      return { clase: 'RECUPERABLE', motivo: 'No se pudo leer la respuesta de Ventas.' };
    }

    let cuerpo: { resultado?: unknown; codigo?: unknown; motivo?: unknown };
    try {
      cuerpo = JSON.parse(texto) as typeof cuerpo;
    } catch {
      return {
        clase: 'INESPERADO',
        motivo: `Ventas contestó ${respuesta.status} con algo que no es su contrato.`,
      };
    }

    if (typeof cuerpo.resultado !== 'string') {
      return {
        clase: 'INESPERADO',
        motivo: `Ventas contestó ${respuesta.status} sin un resultado reconocible.`,
      };
    }

    return {
      clase: 'RESPONDIO',
      resultado: cuerpo.resultado,
      codigo: typeof cuerpo.codigo === 'string' ? cuerpo.codigo : null,
      /* El motivo que devuelve Ventas describe su decisión; no lleva secretos. */
      motivo: typeof cuerpo.motivo === 'string' ? cuerpo.motivo : cuerpo.resultado,
    };
  },
};
