import 'server-only';
import type { PrismaClient } from '@prisma/client';
import { prisma } from '@/lib/db';
import { ahora } from '@/lib/datetime';
import {
  decisionPorResultado,
  firmar,
  sobreParaEnviar,
  type SobreDeVentas,
} from './contrato';
import { seEnviaAVentas } from './costos';
import { TRANSPORTE_HTTP, type RespuestaDeVentas, type TransporteDeVentas } from './transporte';

/**
 * **La bandeja de salida: lo anotado sale solo.**
 *
 * Confirmar una factura **anota** el costo; mandarlo es otro acto, y pasa acá.
 * Están separados por una razón: una transacción abierta esperando a otro
 * sistema es cómo se bloquea una base, y un envío que falla no puede deshacer
 * una factura que el operador ya dio por buena.
 *
 * Esta función recorre lo pendiente y lo manda. La llama sola la tarea
 * periódica de la aplicación (mirá `src/instrumentation.ts`), y la puede llamar
 * una persona desde la bandeja. Las dos entran por la misma puerta, así que no
 * hay un camino «de prueba» que haga algo distinto del de todos los días.
 *
 * **Lo que no hace, y es deliberado:**
 *
 * - **No arma el sobre de nuevo.** El sobre se guardó al anotar y se manda tal
 *   cual, con su clave. Rearmarlo sería mandar otro contenido con la misma
 *   clave, que es justo lo que la idempotencia del receptor no puede resolver.
 *   Lo único que se vuelve a sellar es `emitidoEn`, porque Ventas rechaza lo
 *   emitido antes del punto de corte de la conexión y ese punto no se mueve.
 * - **No reintenta lo que no se arregla reintentando.** Firma inválida,
 *   contrato no soportado, ambiente distinto, artículo inexistente: eso queda
 *   en revisión con lo que contestó Ventas. Reintentar seis veces para volver
 *   al mismo lugar no es insistir, es ruido.
 * - **No se da por enviado lo que no sabe.** Un corte o un tiempo agotado
 *   vuelve a la cola con espera creciente, y con la misma clave: si la primera
 *   sí había llegado, Ventas contesta `YA_RECIBIDA` y se cierra igual.
 * - **No deja secretos en la base.** Lo que se guarda es el resultado de
 *   Ventas y el motivo del fallo; nunca el pedido, la firma ni el secreto.
 */

/** Cuántas veces se insiste antes de dejarlo a la vista de una persona. */
export const INTENTOS_MAXIMOS = 8;

/** La espera base entre reintentos. Se duplica y tiene techo. */
function esperaBaseMs(): number {
  const crudo = Number(process.env.VENTAS_REINTENTO_BASE_MS ?? '');
  return Number.isFinite(crudo) && crudo >= 100 ? crudo : 30_000;
}

/** Espera creciente: base, el doble, el cuádruple… con techo de media hora. */
export function esperaDeReintento(intentos: number, base = esperaBaseMs()): number {
  const factor = 2 ** Math.max(0, Math.min(intentos - 1, 10));
  return Math.min(base * factor, 30 * 60_000);
}

export interface ResumenDelDespacho {
  /** Cuántas filas se miraron. */
  candidatas: number;
  enviados: number;
  enRevision: number;
  reintentos: number;
  /** Por qué no se intentó nada, cuando no se intentó. */
  motivo?: string;
}

interface Opciones {
  cliente?: PrismaClient;
  transporte?: TransporteDeVentas;
  /** Cuántas filas como mucho en una pasada. */
  limite?: number;
  /** Para las pruebas: el instante que se toma por ahora. */
  instante?: Date;
}

/**
 * Manda lo que está pendiente y vencido. Devuelve qué pasó con cada cosa.
 *
 * Nunca lanza por un envío: un fallo de red es parte del trabajo de esta
 * función, no un error del proceso que la llamó.
 */
export async function despacharCostosPendientes(
  opciones: Opciones = {},
): Promise<ResumenDelDespacho> {
  const vacio: ResumenDelDespacho = {
    candidatas: 0,
    enviados: 0,
    enRevision: 0,
    reintentos: 0,
  };
  if (!seEnviaAVentas()) {
    return { ...vacio, motivo: 'el envío real a Ventas está apagado' };
  }

  const db = opciones.cliente ?? prisma;
  const via = opciones.transporte ?? TRANSPORTE_HTTP;
  const instante = opciones.instante ?? ahora();
  const secreto = process.env.VENTAS_SECRETO_COMPRAS?.trim() ?? '';
  if (!secreto) return { ...vacio, motivo: 'falta VENTAS_SECRETO_COMPRAS' };

  const candidatas = await db.ventasCostPublication.findMany({
    where: {
      estado: 'PENDIENTE',
      intentos: { lt: INTENTOS_MAXIMOS },
      OR: [{ proximoIntentoEn: null }, { proximoIntentoEn: { lte: instante } }],
    },
    orderBy: [{ createdAt: 'asc' }],
    take: opciones.limite ?? 50,
  });

  const resumen: ResumenDelDespacho = { ...vacio, candidatas: candidatas.length };

  for (const fila of candidatas) {
    /*
     * Se reclama la fila antes de mandarla: el `updateMany` condicionado al
     * número de intentos que leímos falla si otra pasada ya la tomó, y entonces
     * esta la saltea. Dos despachos simultáneos no mandan lo mismo dos veces.
     */
    const reclamada = await db.ventasCostPublication.updateMany({
      where: { id: fila.id, estado: 'PENDIENTE', intentos: fila.intentos },
      data: { intentos: fila.intentos + 1, lastTriedAt: instante },
    });
    if (reclamada.count !== 1) continue;

    const intentos = fila.intentos + 1;
    const sobre = sobreParaEnviar(fila.sobre as unknown as SobreDeVentas, instante);

    let respuesta: RespuestaDeVentas;
    try {
      respuesta = await via.enviar(sobre, firmar(sobre, secreto));
    } catch {
      /* Una excepción del transporte es incierta, no fallida. */
      respuesta = { clase: 'RECUPERABLE', motivo: 'No hubo respuesta de Ventas.' };
    }

    const aReintentar = async (motivo: string, esperaSugeridaMs?: number) => {
      const agotado = intentos >= INTENTOS_MAXIMOS;
      /* Si el otro lado pidió esperar más, se espera más: insistir antes es
       * gastar un intento para que lo rechace de nuevo. */
      const espera = Math.max(esperaDeReintento(intentos), esperaSugeridaMs ?? 0);
      await db.ventasCostPublication.update({
        where: { id: fila.id },
        data: agotado
          ? {
              estado: 'REVISION',
              ultimoError: `${motivo} Se agotaron los ${INTENTOS_MAXIMOS} intentos.`,
              proximoIntentoEn: null,
            }
          : {
              ultimoError: motivo,
              proximoIntentoEn: new Date(instante.getTime() + espera),
            },
      });
      if (agotado) resumen.enRevision += 1;
      else resumen.reintentos += 1;
    };

    if (respuesta.clase === 'RECUPERABLE' || respuesta.clase === 'SIN_CONFIGURAR') {
      await aReintentar(respuesta.motivo, respuesta.esperaSugeridaMs);
      continue;
    }
    if (respuesta.clase !== 'RESPONDIO') {
      /* Contestó algo que no es su contrato: lo mira una persona. */
      await db.ventasCostPublication.update({
        where: { id: fila.id },
        data: { estado: 'REVISION', ultimoError: respuesta.motivo, proximoIntentoEn: null },
      });
      resumen.enRevision += 1;
      continue;
    }

    const decision = decisionPorResultado(respuesta.resultado ?? '', respuesta.codigo);
    const anotado = `${respuesta.resultado}${respuesta.codigo ? `: ${respuesta.codigo}` : ''}`;

    if (decision === 'ENVIADO') {
      await db.ventasCostPublication.update({
        where: { id: fila.id },
        data: {
          estado: 'ENVIADO',
          respuesta: anotado,
          enviadoEn: instante,
          proximoIntentoEn: null,
          ultimoError: null,
        },
      });
      resumen.enviados += 1;
      continue;
    }

    if (decision === 'REINTENTAR') {
      await db.ventasCostPublication.update({
        where: { id: fila.id },
        data: { respuesta: anotado },
      });
      await aReintentar(respuesta.motivo);
      continue;
    }

    await db.ventasCostPublication.update({
      where: { id: fila.id },
      data: {
        estado: 'REVISION',
        respuesta: anotado,
        ultimoError: respuesta.motivo,
        proximoIntentoEn: null,
      },
    });
    resumen.enRevision += 1;
  }

  return resumen;
}
