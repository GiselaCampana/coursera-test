import { NextResponse } from 'next/server';
import { requireUser } from '@/lib/auth/session';
import { ValidationError } from '@/lib/errors';
import { handle } from '@/lib/api';
import { decidirRevisionDePrecio } from '@/lib/services/revisiones-de-precio';

/**
 * La decisión del propietario ante una suba de costo.
 *
 * `referenciaEsperada` es el precio anterior que la pantalla le mostró: si
 * cambió mientras decidía, el servicio lo rechaza en vez de aplicar una
 * decisión tomada sobre un comparativo que ya no es el vigente.
 *
 * Esto **no** publica ni modifica ningún precio de venta. Pedir la revisión
 * deja un pedido para Ventas, que es su maestro.
 */
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  return handle(async () => {
    const user = await requireUser();
    const { id } = await params;
    const cuerpo = (await request.json().catch(() => null)) as {
      decision?: unknown;
      referenciaEsperada?: unknown;
    } | null;

    const decision = cuerpo?.decision;
    if (decision !== 'REVISAR_VENTA' && decision !== 'MANTENER_PRECIO') {
      throw new ValidationError('Elegí revisar el precio de venta o mantenerlo.');
    }

    const referencia = cuerpo?.referenciaEsperada;
    return NextResponse.json(
      await decidirRevisionDePrecio(user, {
        id,
        decision,
        ...(referencia === undefined
          ? {}
          : { referenciaEsperada: referencia === null ? null : String(referencia) }),
      }),
    );
  });
}
