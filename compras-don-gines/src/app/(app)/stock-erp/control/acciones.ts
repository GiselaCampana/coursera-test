'use server';

import { revalidatePath } from 'next/cache';
import { requireUser } from '@/lib/auth/session';
import {
  confirmarAltaDeControl,
  descartarPeso,
  pesarArticulo,
} from '@/lib/services/stock-erp-control';
import { AppError } from '@/lib/errors';

export interface Resultado {
  ok: boolean;
  mensaje: string;
}

function traducir(e: unknown): Resultado {
  if (e instanceof AppError) return { ok: false, mensaje: e.message };
  return { ok: false, mensaje: 'No se pudo completar la operación.' };
}

export async function pesar(
  branchId: string,
  productId: string,
  cantidad: string,
): Promise<Resultado> {
  try {
    const user = await requireUser();
    const r = await pesarArticulo(user, { branchId, productId, cantidad });
    revalidatePath('/stock-erp/control');
    return {
      ok: true,
      mensaje: `Cargado: ${r.cantidad} ${r.unidad === 'KG' ? 'kg' : 'unidades'}. Desde ahora lo de este artículo espera a que confirmes el alta.`,
    };
  } catch (e) {
    return traducir(e);
  }
}

export async function descartar(branchId: string, productId: string): Promise<Resultado> {
  try {
    const user = await requireUser();
    await descartarPeso(user, { branchId, productId });
    revalidatePath('/stock-erp/control');
    return { ok: true, mensaje: 'Peso descartado: el artículo vuelve a quedar sin control.' };
  } catch (e) {
    return traducir(e);
  }
}

export async function confirmar(
  branchId: string,
  productIds: string[],
  confirmado: boolean,
): Promise<Resultado> {
  try {
    const user = await requireUser();
    const r = await confirmarAltaDeControl(user, { branchId, productIds, confirmado });
    revalidatePath('/stock-erp/control');
    return {
      ok: true,
      mensaje: r.yaEstabaAplicada
        ? 'Esa alta ya estaba confirmada.'
        : `Alta confirmada: ${r.articulos} artículo(s) con control desde su pesaje${r.inicioDelControl ? '. Es el inicio del control de la sucursal' : ''}.`,
    };
  } catch (e) {
    return traducir(e);
  }
}
