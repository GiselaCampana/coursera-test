'use server';

import { revalidatePath } from 'next/cache';
import { requireUser } from '@/lib/auth/session';
import { fijarTolerancia, darDeBajaTolerancia } from '@/lib/services/stock-erp-tolerancias';
import { AppError, ConflictError } from '@/lib/errors';
import type { StockToleranceScope } from '@prisma/client';

/**
 * Acciones de la pantalla de tolerancias. Cáscaras finas: leen el formulario,
 * llaman al servicio y traducen el error. Ninguna regla vive acá —ni el mínimo,
 * ni el máximo, ni cuál gana— porque una regla que vive en la acción no protege
 * a la API.
 */

export interface Resultado {
  ok: boolean;
  mensaje: string;
  conflicto?: boolean;
}

function traducir(e: unknown): Resultado {
  if (e instanceof ConflictError) return { ok: false, mensaje: e.message, conflicto: true };
  if (e instanceof AppError) return { ok: false, mensaje: e.message };
  return { ok: false, mensaje: 'No se pudo completar la operación.' };
}

export async function fijarLaTolerancia(
  _previo: Resultado | null,
  f: FormData,
): Promise<Resultado> {
  try {
    const user = await requireUser();
    const alcance = String(f.get('alcance') ?? 'ARTICULO') as StockToleranceScope;
    const r = await fijarTolerancia(user, {
      alcance,
      productId: (f.get('productId') as string | null) || null,
      familyId: (f.get('familyId') as string | null) || null,
      category: (f.get('category') as string | null) || null,
      porcentaje: (f.get('porcentaje') as string | null) || null,
      absoluta: (f.get('absoluta') as string | null) || null,
      nota: (f.get('nota') as string | null) || null,
    });

    revalidatePath('/stock-erp/tolerancias');
    return {
      ok: true,
      mensaje: r.creada ? 'Tolerancia fijada.' : 'Tolerancia actualizada.',
    };
  } catch (e) {
    return traducir(e);
  }
}

export async function darDeBajaLaTolerancia(
  _previo: Resultado | null,
  f: FormData,
): Promise<Resultado> {
  try {
    const user = await requireUser();
    await darDeBajaTolerancia(user, String(f.get('toleranceId') ?? ''));
    revalidatePath('/stock-erp/tolerancias');
    return { ok: true, mensaje: 'Dada de baja.' };
  } catch (e) {
    return traducir(e);
  }
}
