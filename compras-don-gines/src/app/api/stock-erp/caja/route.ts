import { NextResponse } from 'next/server';
import { recibirDeCaja } from '@/lib/services/stock-erp-caja';

export const dynamic = 'force-dynamic';

/**
 * **La puerta del libro para Ventas y Caja** (20/12/2026).
 *
 * La Caja manda cada movimiento de su bandeja (`stock.movimientos` v1) en un
 * sobre firmado con el mismo secreto que ya comparten para los costos
 * (`VENTAS_SECRETO_COMPRAS`). No hay sesión: la firma es la autenticación, y el
 * ambiente del sobre tiene que ser el de Compras (`VENTAS_AMBIENTE`).
 *
 * Contesta lo que la bandeja de la Caja sabe interpretar: 200 aplicado o ya
 * aplicado; 503 rechazo temporal (reintenta); 4xx rechazo definitivo (lo revisa
 * una persona). Una venta sin saldo registrado se acepta y queda pendiente: no
 * se bloquea ni se pierde.
 */
export async function POST(request: Request) {
  let cuerpo: unknown;
  try {
    cuerpo = await request.json();
  } catch {
    return NextResponse.json(
      { resultado: 'RECHAZO_DEFINITIVO', codigo: 'CONTENIDO_INVALIDO', mensaje: 'El cuerpo no es JSON.' },
      { status: 400 },
    );
  }
  const r = await recibirDeCaja(cuerpo, {
    secreto: process.env.VENTAS_SECRETO_COMPRAS?.trim(),
    ambiente: process.env.VENTAS_AMBIENTE?.trim(),
  });
  return NextResponse.json(r.cuerpo, { status: r.status });
}
