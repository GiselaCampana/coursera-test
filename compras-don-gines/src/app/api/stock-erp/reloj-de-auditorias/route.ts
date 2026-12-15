import { NextResponse } from 'next/server';
import { timingSafeEqual } from 'node:crypto';
import { correrElRelojDeAuditorias } from '@/lib/services/stock-erp-auditoria-programas';
import { detectarIncumplimientos } from '@/lib/services/stock-erp-auditoria-gerencia';

export const dynamic = 'force-dynamic';
export const maxDuration = 300;

/**
 * Despierta las auditorías programadas y busca lo que no se cumplió.
 *
 * Acá no hay un proceso de fondo —Render corre una aplicación web—, así que
 * esto lo despierta un pedido, desde una tarea programada o a mano. Es el mismo
 * patrón que el envío a Contabilidad, y por el mismo motivo.
 *
 * **Se puede llamar cien veces por día sin consecuencias.** Cada programa
 * planifica una sola ocurrencia por día —`(programa, fecha)` es único— y cada
 * ocurrencia genera una sola auditoría. Los incumplimientos llevan su propia
 * clave, así que una auditoría vencida no genera veinticuatro avisos.
 *
 * **Si nadie lo llama, no pasa nada malo.** Los programas no corren y las
 * auditorías pedidas a mano siguen funcionando igual. Lo que se pierde es la
 * automatización, no el módulo.
 *
 * Con clave propia, distinta de la sesión: lo llama una tarea, no una persona.
 * Y con GET además del POST porque los programadores de tareas más simples sólo
 * saben hacer GET.
 */
const NOMBRE_CLAVE = 'STOCKERP_CLAVE_DEL_RELOJ';

function claveValida(recibida: string, esperada: string): boolean {
  const a = Buffer.from(recibida, 'utf8');
  const b = Buffer.from(esperada, 'utf8');
  /*
   * Longitudes distintas: se compara contra sí misma para no filtrar el largo
   * por el tiempo de respuesta, y se devuelve falso igual.
   */
  if (a.length !== b.length) return !timingSafeEqual(a, a) && false;
  return timingSafeEqual(a, b);
}

function autorizado(request: Request): boolean {
  const esperada = process.env[NOMBRE_CLAVE]?.trim();
  if (!esperada) return false;
  const encabezado = request.headers.get('authorization');
  const partes = encabezado ? /^Bearer (\S.*)$/.exec(encabezado) : null;
  if (!partes) return false;
  return claveValida(partes[1]!, esperada);
}

async function manejar(request: Request) {
  if (!autorizado(request)) {
    return NextResponse.json({ error: 'No autorizado.' }, { status: 401 });
  }
  try {
    /*
     * Primero generar, después detectar. En ese orden porque una auditoría que
     * se genera ahora todavía no puede estar incumplida, y porque así el
     * detector ve el estado de después de generar: si el orden fuera al revés,
     * un incumplimiento tardaría un disparo más en aparecer.
     */
    const reloj = await correrElRelojDeAuditorias();
    const incumplimientos = await detectarIncumplimientos();
    return NextResponse.json(
      { ...reloj, incumplimientos },
      { headers: { 'Cache-Control': 'no-store' } },
    );
  } catch (error) {
    /*
     * Un fallo acá no tumba nada: los programas siguen configurados y el
     * próximo disparo lo vuelve a intentar. Se informa el motivo sin el detalle
     * técnico.
     */
    return NextResponse.json(
      { error: error instanceof Error ? error.message : 'No se pudo correr el reloj.' },
      { status: 500 },
    );
  }
}

export const GET = manejar;
export const POST = manejar;
