'use server';

import { revalidatePath } from 'next/cache';
import { requireUser } from '@/lib/auth/session';
import {
  guardarPrograma,
  cambiarEstadoDelPrograma,
} from '@/lib/services/stock-erp-auditoria-programas';
import { darPorVisto } from '@/lib/services/stock-erp-auditoria-gerencia';
import { AppError, ConflictError } from '@/lib/errors';
import type {
  StockAuditFrequency,
  StockAuditScope,
  StockAuditSelection,
} from '@prisma/client';

/**
 * Acciones de las pantallas de programación. Cáscaras finas.
 *
 * Ninguna regla vive acá —ni el ancho mínimo de la franja, ni el tope de
 * artículos, ni qué día le toca—, porque una regla que vive en la acción no
 * protege a nada que no pase por el formulario.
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

export async function guardarElPrograma(
  _previo: Resultado | null,
  f: FormData,
): Promise<Resultado> {
  try {
    const user = await requireUser();
    const scheduleId = (f.get('scheduleId') as string | null) || undefined;
    const cuantos = (f.get('articulosPorAuditoria') as string | null)?.trim();

    const r = await guardarPrograma(
      user,
      {
        nombre: String(f.get('nombre') ?? ''),
        branchId: (f.get('branchId') as string | null) || null,
        alcance: String(f.get('alcance') ?? 'INVENTARIO_COMPLETO') as StockAuditScope,
        familyId: (f.get('familyId') as string | null) || null,
        category: (f.get('category') as string | null) || null,
        /* Casillas: `getAll` y no `get`, o se pierde todo menos el primero. */
        productIds: f.getAll('productIds').map(String).filter(Boolean),
        seleccion: String(f.get('seleccion') ?? 'ALEATORIA') as StockAuditSelection,
        articulosPorAuditoria: cuantos ? Number(cuantos) : null,
        frecuencia: String(f.get('frecuencia') ?? 'SEMANAL') as StockAuditFrequency,
        diasDeLaSemana: f.getAll('diasDeLaSemana').map((d) => Number(d)),
        desde: String(f.get('desde') ?? '09:00'),
        hasta: String(f.get('hasta') ?? '18:00'),
        plazoHoras: (f.get('plazoHoras') as string | null)?.trim()
          ? Number(f.get('plazoHoras'))
          : null,
        assignedToId: (f.get('assignedToId') as string | null) || null,
        nota: (f.get('nota') as string | null) || null,
      },
      scheduleId,
    );

    revalidatePath('/stock-erp/programas');
    return { ok: true, mensaje: r.creado ? 'Programa creado.' : 'Programa actualizado.' };
  } catch (e) {
    return traducir(e);
  }
}

export async function cambiarElEstado(
  _previo: Resultado | null,
  f: FormData,
): Promise<Resultado> {
  try {
    const user = await requireUser();
    const activo = String(f.get('activo') ?? '') === '1';
    await cambiarEstadoDelPrograma(user, String(f.get('scheduleId') ?? ''), activo);
    revalidatePath('/stock-erp/programas');
    return { ok: true, mensaje: activo ? 'Programa encendido.' : 'Programa apagado.' };
  } catch (e) {
    return traducir(e);
  }
}

export async function darPorVistoElIncidente(
  _previo: Resultado | null,
  f: FormData,
): Promise<Resultado> {
  try {
    const user = await requireUser();
    await darPorVisto(user, String(f.get('incidentId') ?? ''));
    revalidatePath('/stock-erp/cumplimiento');
    return { ok: true, mensaje: 'Dado por visto.' };
  } catch (e) {
    return traducir(e);
  }
}
