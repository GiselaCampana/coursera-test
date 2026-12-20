'use server';

import { revalidatePath } from 'next/cache';
import { requireUser } from '@/lib/auth/session';
import { resolverPendienteDeCaja } from '@/lib/services/stock-erp-caja';
import { AppError } from '@/lib/errors';

/** Resolver un pendiente de la Caja: cáscara fina, la regla vive en el servicio. */
export async function resolverPendiente(
  _previo: { ok: boolean; mensaje: string } | null,
  formulario: FormData,
): Promise<{ ok: boolean; mensaje: string }> {
  const user = await requireUser();
  try {
    const accion = formulario.get('accion') === 'ASENTAR' ? 'ASENTAR' : 'ABSORBIDO_EN_RECUENTO';
    await resolverPendienteDeCaja(user, {
      id: String(formulario.get('id') ?? ''),
      accion,
      motivo: String(formulario.get('motivo') ?? ''),
    });
    revalidatePath('/stock-erp/caja');
    return {
      ok: true,
      mensaje:
        accion === 'ASENTAR'
          ? 'Asentado en el libro con la fecha del hecho.'
          : 'Dado por absorbido en el recuento. El libro no cambió.',
    };
  } catch (e) {
    return {
      ok: false,
      mensaje: e instanceof AppError ? e.message : 'No se pudo completar la operación.',
    };
  }
}
