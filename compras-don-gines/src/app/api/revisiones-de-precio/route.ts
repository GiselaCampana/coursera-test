import { NextResponse } from 'next/server';
import { requireUser } from '@/lib/auth/session';
import { handle } from '@/lib/api';
import { revisionesDeCosto } from '@/lib/services/revisiones-de-precio';

/**
 * Las subas de costo agrupadas por factura, para los propietarios.
 *
 * El permiso se verifica en el servicio, y para cualquier otro usuario la
 * lista vuelve **vacía**: son precios pagados a proveedores, y restringir la
 * pantalla sin restringir la API no restringe nada.
 */
export async function GET(request: Request) {
  return handle(async () => {
    const user = await requireUser();
    const soloPendientes =
      new URL(request.url).searchParams.get('pendientes') !== '0';
    return NextResponse.json(await revisionesDeCosto(user, { soloPendientes }));
  });
}
