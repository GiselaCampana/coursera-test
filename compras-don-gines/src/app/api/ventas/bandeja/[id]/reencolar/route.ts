import { NextResponse } from 'next/server';
import { requireUser } from '@/lib/auth/session';
import { handle, readJson } from '@/lib/api';
import { volverALaCola } from '@/lib/services/ventas/despacho';

/**
 * Devuelve a la cola un costo que había quedado en revisión.
 *
 * Es para después de arreglar lo que lo frenó —un secreto mal cargado, un
 * vínculo que faltaba—: el mismo sobre, con la misma clave, vuelve a la
 * bandeja y sale en la pasada siguiente. No manda nada acá ni rearma nada.
 *
 * Pide permiso y **motivo**, y queda auditado con el estado anterior: una fila
 * que vuelve a la cola sin que nadie sepa por qué no se puede revisar después.
 */
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  return handle(async () => {
    const user = await requireUser();
    const { id } = await params;
    const cuerpo = await readJson<{ motivo?: unknown }>(request);
    const motivo = typeof cuerpo?.motivo === 'string' ? cuerpo.motivo : '';
    return NextResponse.json(await volverALaCola(user, { id, motivo }));
  });
}
