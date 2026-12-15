'use server';

import { revalidatePath } from 'next/cache';
import { requireUser } from '@/lib/auth/session';
import { resolverDiferencia } from '@/lib/services/stock-erp-auditoria-resolucion';
import { AppError, ConflictError } from '@/lib/errors';
import type { StockAuditDecision, StockWasteCategory } from '@prisma/client';

/**
 * La acción de resolver. Cáscara fina, como las demás.
 *
 * Lo que **no** hace, y es el punto de toda la entrega: no escribe ningún
 * movimiento. Cuando la decisión es aprobar el ajuste, el servicio delega en el
 * camino que ya existe para los recuentos correctivos, con su bloqueo de saldo y
 * su clave de idempotencia. Si el ajuste se armara acá, habría dos lugares desde
 * donde se puede cambiar una existencia, y uno de los dos sin esas protecciones.
 */

export interface Resultado {
  ok: boolean;
  mensaje: string;
  conflicto?: boolean;
  nuevaAuditoriaId?: string | null;
}

function traducir(e: unknown): Resultado {
  if (e instanceof ConflictError) return { ok: false, mensaje: e.message, conflicto: true };
  if (e instanceof AppError) return { ok: false, mensaje: e.message };
  return { ok: false, mensaje: 'No se pudo completar la operación.' };
}

const COMO_QUEDA: Record<StockAuditDecision, string> = {
  ACEPTADA: 'Aceptada. El saldo del libro queda como estaba.',
  AJUSTE_APROBADO: 'Ajuste aprobado: la cantidad contada pasa a ser la del libro.',
  RECUENTO_NUEVO: 'Se pidió contar de nuevo, a ciegas.',
  EN_INVESTIGACION: 'Queda en investigación.',
};

export async function resolverLaDiferencia(
  _previo: Resultado | null,
  f: FormData,
): Promise<Resultado> {
  try {
    const user = await requireUser();
    const requestId = String(f.get('requestId') ?? '');
    const decision = String(f.get('decision') ?? '') as StockAuditDecision;
    const causaCruda = (f.get('causa') as string | null) || null;

    const r = await resolverDiferencia(user, {
      lineaId: String(f.get('lineaId') ?? ''),
      decision,
      causa: causaCruda ? (causaCruda as StockWasteCategory) : null,
      nota: (f.get('nota') as string | null) || null,
    });

    revalidatePath('/stock-erp/diferencias');
    revalidatePath(`/stock-erp/diferencias/${requestId}`);
    return {
      ok: true,
      mensaje: COMO_QUEDA[r.decision] ?? 'Resuelta.',
      nuevaAuditoriaId: r.nuevaAuditoriaId,
    };
  } catch (e) {
    return traducir(e);
  }
}
