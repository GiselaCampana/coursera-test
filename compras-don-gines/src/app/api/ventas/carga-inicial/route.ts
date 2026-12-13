import { NextResponse } from 'next/server';
import { requireUser, hasPermission } from '@/lib/auth/session';
import { ForbiddenError } from '@/lib/errors';
import { handle } from '@/lib/api';
import { PERMISSIONS } from '@/lib/auth/permissions';
import { vistaPreviaDeCargaInicial } from '@/lib/services/ventas/costos';

/**
 * **Qué se mandaría en la carga inicial, antes de mandar nada.**
 *
 * El último costo vigente de cada artículo, con su fecha, el comprobante del
 * que salió y —cuando no se puede publicar— el motivo. Es de **sólo lectura**:
 * no escribe nada, no encola nada y no manda nada. Mirarla mil veces no
 * publica un solo costo.
 *
 * Existe para esto: la carga histórica se decide mirándola. Una lista que se
 * arma recién al momento de cargar no se puede revisar antes.
 */
export async function GET() {
  return handle(async () => {
    const user = await requireUser();
    if (!hasPermission(user, PERMISSIONS.PRODUCTOS_GESTIONAR)) {
      throw new ForbiddenError('No tenés permiso para ver la carga inicial de costos a Ventas.');
    }
    return NextResponse.json(await vistaPreviaDeCargaInicial());
  });
}
