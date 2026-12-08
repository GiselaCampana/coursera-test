import 'server-only';
import { prisma } from '@/lib/db';
import { ahora } from '@/lib/datetime';
import { ForbiddenError, NotFoundError, ValidationError } from '@/lib/errors';
import { PERMISSIONS } from '@/lib/auth/permissions';
import { hasPermission, type AuthUser } from '@/lib/auth/session';
import { AUDIT_ACTIONS, recordAudit } from '@/lib/services/audit';
import {
  destinoDeContabilidad,
  parametrosDePublicacion,
  type DestinoContabilidad,
} from './configuracion';
import { firmar, type Sobre } from './sobre';

/**
 * El envío. Corre aparte de la operación que generó el evento.
 *
 * Portado del publicador de referencia del contrato (`kit-integracion/publicador.ts`,
 * commit 6b37257), que define las reglas que el receptor espera:
 *
 *  - 200 → ENVIADO, con el estado que informó Contabilidad.
 *  - Red caída, tiempo agotado, 503 u otro 5xx → reintento con espera creciente.
 *  - 400, 401, 422 → REVISION. Definitivo: no se reintenta solo.
 *  - Al agotar los intentos → AGOTADO, y se reencola a mano.
 *  - Nada se borra, nunca.
 *
 * Un evento que falla **no frena a los siguientes**: el bucle sigue. Es la
 * diferencia entre «una factura quedó en revisión» y «la cola se paró y no sale
 * nada», que es lo que pasa cuando el primer error corta el lote.
 */

const RUTA = '/api/v1/integraciones/eventos';

type Resultado =
  | { tipo: 'OK'; estado: string }
  | { tipo: 'REINTENTAR'; motivo: string }
  | { tipo: 'DEFINITIVO'; motivo: string };

/** Espera creciente: 30s, 1m, 2m, 4m… con techo. */
export function espera(intentos: number, p: { esperaBaseMs: number; esperaMaxMs: number }): number {
  return Math.min(p.esperaMaxMs, p.esperaBaseMs * 2 ** Math.max(0, intentos - 1));
}

async function enviarUno(
  sobre: Sobre,
  destino: DestinoContabilidad,
  p: ReturnType<typeof parametrosDePublicacion>,
  hacerFetch: typeof fetch,
): Promise<Resultado> {
  try {
    const r = await hacerFetch(`${destino.url.replace(/\/$/, '')}${RUTA}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sobre, firma: firmar(sobre, destino.secreto) }),
      signal: AbortSignal.timeout(p.tiempoMaxMs),
    });
    const cuerpo = (await r.json().catch(() => ({}))) as {
      estado?: string;
      error?: string;
      motivo?: string;
    };
    if (r.status === 200) return { tipo: 'OK', estado: cuerpo.estado ?? 'RECIBIDO' };
    /*
     * 400, 401 y 422 son nuestros, no del receptor.
     *
     * 400 es un sobre mal armado, 401 una firma que no valida, 422 la misma
     * clave con otro contenido. Reintentarlos daría el mismo resultado para
     * siempre y taparía el problema detrás de una cola que nunca avanza.
     */
    if (r.status === 400 || r.status === 401 || r.status === 422) {
      return { tipo: 'DEFINITIVO', motivo: `${r.status}: ${cuerpo.error ?? cuerpo.motivo ?? 'rechazado'}` };
    }
    return { tipo: 'REINTENTAR', motivo: `${r.status}: ${cuerpo.error ?? 'no disponible'}` };
  } catch (err) {
    /*
     * Red caída, servicio dormido o tiempo agotado: se reintenta.
     *
     * El servicio de Contabilidad está en un plan que lo suspende por
     * inactividad y tarda cerca de un minuto en despertar. El primer envío
     * después de un rato de silencio falla por eso y no por un problema real.
     */
    return { tipo: 'REINTENTAR', motivo: err instanceof Error ? err.message : String(err) };
  }
}

export interface ResumenDeEnvio {
  enviados: number;
  reintentar: number;
  revision: number;
  agotados: number;
  /** Apagado, o sin nada pendiente: las dos cosas se informan distinto. */
  apagado: boolean;
}

/**
 * Envía lo pendiente que ya venció. Lo llama una tarea, no un pedido del usuario.
 *
 * Devuelve el resumen sin lanzar: si el publicador está apagado contesta
 * `apagado: true` y no hace nada. Que no lance importa porque esto se va a
 * llamar desde un lugar que no tiene a quién avisarle.
 */
export async function enviarPendientes(
  opciones: { hacerFetch?: typeof fetch; now?: Date } = {},
): Promise<ResumenDeEnvio> {
  /*
   * Los dos destinos, porque la bandeja es una sola y los sistemas son dos.
   *
   * Cada sobre se firma con el secreto del sistema que lo originó: Compras con
   * `CONTABILIDAD_SECRETO_COMPRAS`, Stock con `CONTABILIDAD_SECRETO_STOCK`.
   * Acá había uno solo, el de Compras, para todas las filas. Con un único
   * publicador eso no se notaba; con el de Stock, cada evento suyo habría
   * salido firmado con la clave de Compras y Contabilidad lo habría rechazado
   * con «Firma inválida para STOCK» —un 401, que el publicador trata como
   * definitivo y no reintenta—. El síntoma habría sido «Stock no publica nada»
   * y la causa habría estado acá, a dos archivos de distancia.
   *
   * Se resuelven los dos acá, una vez, y no dentro del bucle.
   *
   * El de Stock, **sin dejar que su ausencia frene a Compras**. Falta el
   * secreto de Stock en cuanto alguien enciende la integración de Compras sola,
   * que es el orden natural de la puesta en marcha y el de la mayoría de las
   * pruebas. Resolverlo sin atajar el error dejaba a Compras sin publicar nada
   * por un secreto que Compras no usa: lo intenté así y rompió siete pruebas de
   * una sola vez, lo que fue una manera rápida de que el error se viera.
   *
   * Si una fila de Stock aparece sin su secreto, esa fila —y sólo ésa— va a
   * REVISION con el motivo dicho.
   */
  const destinoDeCompras = destinoDeContabilidad('COMPRAS');
  if (!destinoDeCompras) {
    return { enviados: 0, reintentar: 0, revision: 0, agotados: 0, apagado: true };
  }
  let destinoDeStock: DestinoContabilidad | null = null;
  let motivoSinStock = 'la publicación de Stock está apagada';
  try {
    destinoDeStock = destinoDeContabilidad('STOCK');
  } catch (err) {
    motivoSinStock = err instanceof Error ? err.message : String(err);
  }
  const destinos = { COMPRAS: destinoDeCompras, STOCK: destinoDeStock };

  const p = parametrosDePublicacion();
  const hacerFetch = opciones.hacerFetch ?? fetch;
  const now = opciones.now ?? ahora();
  const resumen: ResumenDeEnvio = {
    enviados: 0,
    reintentar: 0,
    revision: 0,
    agotados: 0,
    apagado: false,
  };

  const pendientes = await prisma.integrationOutbox.findMany({
    where: {
      destino: 'CONTABILIDAD',
      estado: 'PENDIENTE',
      OR: [{ proximoIntentoEn: null }, { proximoIntentoEn: { lte: now } }],
    },
    orderBy: { createdAt: 'asc' },
    take: p.lote,
  });

  for (const fila of pendientes) {
    const sobre = fila.sobre as unknown as Sobre;

    /*
     * El destino sale del sobre, no de un valor fijo.
     *
     * `sistemaOrigen` es parte del sobre firmado, así que no se puede cambiar
     * sin invalidar la firma: es la fuente correcta para elegir con qué secreto
     * firmarlo. Un sistema que no sea COMPRAS ni STOCK no tiene secreto, y eso
     * no es un error para reintentar: va a REVISION con el motivo dicho.
     */
    const sistema = sobre.metadatos?.sistemaOrigen;
    const destino = sistema === 'STOCK' ? destinos.STOCK : destinos.COMPRAS;
    if (!destino || (sistema !== 'COMPRAS' && sistema !== 'STOCK')) {
      await prisma.integrationOutbox.update({
        where: { id: fila.id },
        data: {
          estado: 'REVISION',
          intentos: fila.intentos + 1,
          ultimoError:
            `No hay destino configurado para sistemaOrigen=${String(sistema)}: ` +
            `${sistema === 'STOCK' ? motivoSinStock : 'sistema desconocido'}. ` +
            'Sin secreto la firma saldría vacía y el receptor contestaría 401.',
          lastTriedAt: now,
        },
      });
      resumen.revision++;
      continue;
    }

    const r = await enviarUno(sobre, destino, p, hacerFetch);
    const intentos = fila.intentos + 1;

    if (r.tipo === 'OK') {
      await prisma.integrationOutbox.update({
        where: { id: fila.id },
        data: {
          estado: 'ENVIADO',
          intentos,
          respuesta: r.estado,
          ultimoError: null,
          lastTriedAt: now,
          enviadoEn: now,
          proximoIntentoEn: null,
        },
      });
      resumen.enviados++;
    } else if (r.tipo === 'DEFINITIVO') {
      await prisma.integrationOutbox.update({
        where: { id: fila.id },
        data: { estado: 'REVISION', intentos, ultimoError: r.motivo, lastTriedAt: now },
      });
      resumen.revision++;
    } else if (intentos >= p.intentosMax) {
      await prisma.integrationOutbox.update({
        where: { id: fila.id },
        data: { estado: 'AGOTADO', intentos, ultimoError: r.motivo, lastTriedAt: now },
      });
      resumen.agotados++;
    } else {
      await prisma.integrationOutbox.update({
        where: { id: fila.id },
        data: {
          intentos,
          ultimoError: r.motivo,
          lastTriedAt: now,
          proximoIntentoEn: new Date(now.getTime() + espera(intentos, p)),
        },
      });
      resumen.reintentar++;
    }
  }

  return resumen;
}

/**
 * Vuelve a poner en cola un evento AGOTADO o en REVISION. Lo pide una persona.
 *
 * Es manual a propósito. Un evento agotado llegó ahí porque algo falló seis
 * veces, y uno en revisión porque el receptor lo rechazó por su contenido:
 * reintentarlos solos sería repetir el mismo error en bucle. Que lo pida
 * alguien, con permiso y con constancia, es lo que hace que entre el reintento
 * y el arreglo haya una persona mirando.
 *
 * Reenvía **el mismo sobre con la misma clave**. Si Contabilidad ya lo tenía,
 * contesta DUPLICADO y no registra nada nuevo: por eso reencolar no puede
 * duplicar un asiento.
 */
export async function reencolar(user: AuthUser, id: string, motivo: string) {
  if (!hasPermission(user, PERMISSIONS.STOCK_SINCRONIZAR)) {
    throw new ForbiddenError('Tu usuario no puede reenviar eventos de integración.');
  }
  const limpio = motivo?.trim() ?? '';
  if (limpio.length < 5) {
    throw new ValidationError('Explicá por qué se reenvía: queda en la auditoría.');
  }

  const fila = await prisma.integrationOutbox.findUnique({ where: { id } });
  if (!fila) throw new NotFoundError('No encontramos ese evento en la bandeja.');
  if (fila.estado !== 'AGOTADO' && fila.estado !== 'REVISION') {
    throw new ValidationError(
      `Sólo se reenvía un evento AGOTADO o en REVISION (está ${fila.estado}).`,
    );
  }

  const actualizado = await prisma.integrationOutbox.update({
    where: { id },
    data: { estado: 'PENDIENTE', intentos: 0, proximoIntentoEn: null },
  });

  await recordAudit({
    userId: user.id,
    action: AUDIT_ACTIONS.INTEGRATION_EVENT_REQUEUED,
    entity: 'IntegrationOutbox',
    entityId: id,
    reason: limpio,
    before: { estado: fila.estado, intentos: fila.intentos, ultimoError: fila.ultimoError },
    after: { estado: 'PENDIENTE', clave: fila.eventKey, tipo: fila.tipo },
  });

  return actualizado;
}

/** Lo que hay en la bandeja, para poder mirarla sin entrar a la base. */
export async function estadoDeLaBandeja() {
  const porEstado = await prisma.integrationOutbox.groupBy({
    by: ['destino', 'estado'],
    _count: { _all: true },
  });
  return {
    encendido: Boolean(process.env.CONTABILIDAD_EVENTOS_URL?.trim()),
    porEstado: porEstado.map((g) => ({
      destino: g.destino,
      estado: g.estado,
      cantidad: g._count._all,
    })),
  };
}
