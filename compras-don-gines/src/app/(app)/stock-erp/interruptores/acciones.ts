'use server';

import { revalidatePath } from 'next/cache';
import { requireUser } from '@/lib/auth/session';
import { cambiarUnInterruptor } from '@/lib/services/stock-erp-interruptores';
import { AppError } from '@/lib/errors';

/**
 * La acción de la pantalla de interruptores: cáscara fina, como las demás.
 *
 * **Ninguna regla vive acá.** El permiso, el motivo obligatorio y la auditoría
 * los decide el servicio, que es lo que corre aunque el pedido llegue sin pasar
 * por esta pantalla.
 */
export interface Resultado {
  ok: boolean;
  mensaje: string;
}

export async function cambiarElInterruptorDelModulo(
  _p: Resultado | null,
  f: FormData,
): Promise<Resultado> {
  try {
    const user = await requireUser();
    const r = await cambiarUnInterruptor(user, {
      cual: String(f.get('cual') ?? ''),
      encender: f.get('encender') === 'si',
      motivo: String(f.get('motivo') ?? ''),
    });

    /*
     * Se refrescan las pantallas que MUESTRAN el estado, no sólo ésta: cada
     * una lo dice arriba de todo, y si quedaran con el valor viejo alguien
     * confirmaría una operación creyendo que está apagada.
     */
    for (const ruta of [
      '/stock-erp/interruptores',
      '/stock-erp/aperturas',
      '/stock-erp/recepciones',
      '/stock-erp/traslados',
      '/stock-erp/correcciones',
    ]) {
      revalidatePath(ruta);
    }

    return {
      ok: true,
      mensaje: r.encendido
        ? 'Encendido. A partir de ahora esa parte del módulo escribe el libro de existencias.'
        : 'Apagado. Lo que ya se escribió queda: apagarlo no borra nada.',
    };
  } catch (e) {
    if (e instanceof AppError) return { ok: false, mensaje: e.message };
    return { ok: false, mensaje: 'No se pudo cambiar el interruptor.' };
  }
}
