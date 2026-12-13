import { NextResponse } from 'next/server';
import { requireUser, hasPermission } from '@/lib/auth/session';
import { ForbiddenError } from '@/lib/errors';
import { handle } from '@/lib/api';
import { PERMISSIONS } from '@/lib/auth/permissions';
import { bandejaDeCostos } from '@/lib/services/ventas/costos';
import { despacharCostosPendientes } from '@/lib/services/ventas/despacho';

/**
 * La bandeja de salida hacia Ventas: qué se anotó y cómo terminó cada envío.
 *
 * Es de sólo lectura y no manda nada: mirar la bandeja no puede disparar una
 * conexión con otro sistema.
 */
export async function GET() {
  return handle(async () => {
    const user = await requireUser();
    if (!hasPermission(user, PERMISSIONS.PRODUCTOS_GESTIONAR)) {
      throw new ForbiddenError('No tenés permiso para ver la bandeja de salida a Ventas.');
    }
    return NextResponse.json(await bandejaDeCostos());
  });
}

/**
 * Una pasada de la bandeja, pedida a mano.
 *
 * La misma que corre sola cada tanto: no hay un camino distinto para el botón.
 * Existe para no tener que esperar al reloj cuando alguien arregló lo que
 * faltaba —la conexión del otro lado, un vínculo en revisión— y quiere ver si
 * ya sale.
 */
export async function POST() {
  return handle(async () => {
    const user = await requireUser();
    if (!hasPermission(user, PERMISSIONS.PRODUCTOS_GESTIONAR)) {
      throw new ForbiddenError('No tenés permiso para despachar la bandeja hacia Ventas.');
    }
    return NextResponse.json(await despacharCostosPendientes());
  });
}
