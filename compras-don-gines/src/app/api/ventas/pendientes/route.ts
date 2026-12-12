import { NextResponse } from 'next/server';
import { requireUser, hasPermission } from '@/lib/auth/session';
import { ForbiddenError } from '@/lib/errors';
import { handle } from '@/lib/api';
import { PERMISSIONS } from '@/lib/auth/permissions';
import { pendientesDeVinculacion } from '@/lib/services/ventas/maestro';

/** Los artículos que todavía no se pueden publicar, a la vista. */
export async function GET() {
  return handle(async () => {
    const user = await requireUser();
    if (!hasPermission(user, PERMISSIONS.PRODUCTOS_GESTIONAR)) {
      throw new ForbiddenError('No tenés permiso para ver los artículos pendientes.');
    }
    return NextResponse.json({ pendientes: await pendientesDeVinculacion() });
  });
}
