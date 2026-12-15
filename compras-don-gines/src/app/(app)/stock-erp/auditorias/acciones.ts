'use server';

import { revalidatePath } from 'next/cache';
import { requireUser } from '@/lib/auth/session';
import {
  solicitarAuditoria,
  guardarConteo,
  enviarAuditoria,
} from '@/lib/services/stock-erp-auditoria';
import { AppError, ConflictError } from '@/lib/errors';
import type { StockAuditScope } from '@prisma/client';

/**
 * Las acciones de las pantallas de auditoría.
 *
 * Cáscaras finas: leen el formulario, llaman al servicio y traducen el error.
 * **Ninguna regla vive acá**, y en esta entrega eso importa más que en ninguna:
 * la diferencia contra el libro la calcula el servicio y este archivo no la
 * recibe, no la lee y no la manda. Si alguna vez apareciera un número esperado
 * en un `Resultado` de acá, el recuento habría dejado de ser ciego sin que
 * ninguna pantalla cambie.
 */

export interface Resultado {
  ok: boolean;
  mensaje: string;
  conflicto?: boolean;
  requestId?: string;
  contados?: number;
  total?: number;
}

function traducir(e: unknown): Resultado {
  if (e instanceof ConflictError) return { ok: false, mensaje: e.message, conflicto: true };
  if (e instanceof AppError) return { ok: false, mensaje: e.message };
  return { ok: false, mensaje: 'No se pudo completar la operación.' };
}

/** Lee una fecha y hora del formulario en hora local, como la escribió la persona. */
function instante(valor: string | null): Date | null {
  if (!valor) return null;
  const fecha = new Date(valor);
  return Number.isNaN(fecha.getTime()) ? null : fecha;
}

/* ========================================================================== *
 * Propietarios: pedir
 * ========================================================================== */

export async function pedirLaAuditoria(_previo: Resultado | null, f: FormData): Promise<Resultado> {
  try {
    const user = await requireUser();
    const alcance = String(f.get('alcance') ?? 'ARTICULOS') as StockAuditScope;
    const programadaPara = instante(f.get('programadaPara') as string | null);
    if (!programadaPara) {
      return { ok: false, mensaje: 'Elegí cuándo hay que hacer el recuento.' };
    }

    const r = await solicitarAuditoria(user, {
      branchId: String(f.get('branchId') ?? ''),
      alcance,
      /*
       * Los artículos vienen como casillas de selección múltiple, que es lo que
       * pidió Gisela: `getAll` y no `get`, porque con `get` se perdería todo
       * menos el primero y nadie se enteraría hasta contar de menos.
       */
      productIds: f.getAll('productIds').map(String).filter(Boolean),
      familyId: (f.get('familyId') as string | null) || null,
      category: (f.get('category') as string | null) || null,
      assignedToId: (f.get('assignedToId') as string | null) || null,
      programadaPara,
      venceEl: instante(f.get('venceEl') as string | null),
      nota: (f.get('nota') as string | null) || null,
    });

    revalidatePath('/stock-erp/auditorias');
    return {
      ok: true,
      mensaje: `Auditoría pedida: ${r.articulos} ${r.articulos === 1 ? 'artículo' : 'artículos'} para contar.`,
      requestId: r.id,
    };
  } catch (e) {
    return traducir(e);
  }
}

/* ========================================================================== *
 * Perfil operativo: contar y enviar
 * ========================================================================== */

export async function guardarLoContado(
  _previo: Resultado | null,
  f: FormData,
): Promise<Resultado> {
  try {
    const user = await requireUser();
    const requestId = String(f.get('requestId') ?? '');
    const r = await guardarConteo(user, {
      requestId,
      productId: String(f.get('productId') ?? ''),
      cantidad: String(f.get('cantidad') ?? ''),
      observaciones: (f.get('observaciones') as string | null) || null,
    });

    revalidatePath(`/stock-erp/auditorias/${requestId}`);
    return {
      ok: true,
      /*
       * Lo que se contesta es que quedó anotado y cuánto falta. NO si coincidió:
       * eso es justo lo que el que cuenta no tiene que saber.
       */
      mensaje: 'Anotado.',
      contados: r.contados,
      total: r.total,
    };
  } catch (e) {
    return traducir(e);
  }
}

export async function enviarLaAuditoria(
  _previo: Resultado | null,
  f: FormData,
): Promise<Resultado> {
  try {
    const user = await requireUser();
    const requestId = String(f.get('requestId') ?? '');
    const r = await enviarAuditoria(user, requestId);

    revalidatePath('/stock-erp/auditorias');
    revalidatePath(`/stock-erp/auditorias/${requestId}`);
    return {
      ok: true,
      mensaje: `Enviada. Quedaron registrados ${r.contados} de ${r.total}.`,
      contados: r.contados,
      total: r.total,
    };
  } catch (e) {
    return traducir(e);
  }
}
