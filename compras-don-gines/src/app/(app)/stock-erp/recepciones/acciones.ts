'use server';

import { revalidatePath } from 'next/cache';
import { requireUser } from '@/lib/auth/session';
import {
  aplicarIngresoDeCompra,
  cambiarInterruptorDeRecepciones,
  guardarRepartoDeRecepcion,
  type ResultadoDeRecepcion,
} from '@/lib/services/stock-erp-recepcion';
import { trasladoDesdeRecepcion } from '@/lib/services/stock-erp-traslados';
import { AppError, ConflictError } from '@/lib/errors';

/**
 * Las acciones de las pantallas de recepción.
 *
 * Cáscaras finas, igual que en la apertura: leen el formulario, llaman al
 * servicio y traducen el error. **Ninguna regla vive acá.** El permiso, la
 * doble confirmación, el corte, el interruptor y la huella los decide el
 * servicio, que es lo que corre aunque el pedido llegue sin pasar por esta
 * pantalla.
 */

export interface Resultado {
  ok: boolean;
  mensaje: string;
  /** El borrador de traslado que se acaba de armar, para poder abrirlo. */
  trasladoId?: string;
  /**
   * Un conflicto de huella se marca aparte del resto de los errores.
   *
   * No es lo mismo «no se pudo» que «alguien ya decidió esto de otra manera»:
   * el segundo caso hay que poder verlo y entenderlo en la pantalla, no
   * enterarse por un cartel rojo genérico.
   */
  conflicto?: boolean;
  /** Presente cuando la operación devolvió su resultado guardado. */
  detalle?: ResultadoDeRecepcion;
}

function traducir(e: unknown): Resultado {
  if (e instanceof ConflictError) return { ok: false, mensaje: e.message, conflicto: true };
  if (e instanceof AppError) return { ok: false, mensaje: e.message };
  return { ok: false, mensaje: 'No se pudo completar la operación.' };
}

function refrescar(documentId?: string) {
  revalidatePath('/stock-erp/recepciones');
  if (documentId) revalidatePath(`/stock-erp/recepciones/${documentId}`);
}

export async function recibirLaCompra(_p: Resultado | null, f: FormData): Promise<Resultado> {
  const documentId = String(f.get('documentId') ?? '');
  try {
    const user = await requireUser();
    const r = await aplicarIngresoDeCompra(user, {
      documentId,
      /* Fecha y hora ARGENTINAS, cargadas por la persona. Nunca la del papel. */
      fecha: String(f.get('fecha') ?? ''),
      hora: String(f.get('hora') ?? ''),
      confirmado: f.get('confirmado') === 'si',
      motivo: (String(f.get('motivo') ?? '').trim() || null) as string | null,
      excepcionHistorica: f.get('excepcionHistorica') === 'si',
    });
    refrescar(documentId);
    return {
      ok: true,
      detalle: r,
      mensaje: r.yaEstabaAplicada
        ? `Esta recepción ya estaba registrada (${r.resolucion}, ${r.movimientos} movimientos). No se duplicó nada.`
        : r.resolucion === 'APLICADA'
          ? `Recepción aplicada: ${r.movimientos} movimientos de mercadería.`
          : r.resolucion === 'INCLUIDA_EN_APERTURA'
            ? 'Registrado: la mercadería ya estaba comprendida en la apertura. No se generó ningún movimiento.'
            : 'Registrado: el comprobante no tiene mercadería con impacto en existencias.',
    };
  } catch (e) {
    return traducir(e);
  }
}

/**
 * Declarar a qué sucursales entra la mercadería de un renglón.
 *
 * Un renglón por envío: el formulario de la pantalla es el de una tarjeta, y
 * mandar los cinco renglones juntos obligaría a que los cinco cierren para
 * poder guardar el primero. Quien reparte un camión lo hace de a un artículo.
 *
 * El campo `partes` viaja como pares «sucursal=cantidad» separados por punto y
 * coma, y no como JSON: es lo que un formulario puede mandar sin JavaScript, y
 * lo que se puede leer en un registro cuando algo sale mal. Vacío borra el
 * reparto y el renglón vuelve a entrar entero donde se cargó el papel.
 */
export async function guardarElReparto(_p: Resultado | null, f: FormData): Promise<Resultado> {
  const documentId = String(f.get('documentId') ?? '');
  const documentItemId = String(f.get('documentItemId') ?? '');
  try {
    const user = await requireUser();
    const partes = String(f.get('partes') ?? '')
      .split(';')
      .map((p) => p.trim())
      .filter((p) => p !== '')
      .map((p) => {
        const [branchId, cantidad] = p.split('=');
        return { branchId: (branchId ?? '').trim(), cantidad: (cantidad ?? '').trim() };
      });

    const r = await guardarRepartoDeRecepcion(user, {
      documentId,
      renglones: [{ documentItemId, partes }],
    });
    refrescar(documentId);
    return {
      ok: true,
      mensaje:
        r.renglonesConReparto > 0
          ? 'Reparto guardado. Todavía no entró nada: se escribe al recibir.'
          : 'Reparto borrado: el renglón vuelve a entrar entero en la sucursal del comprobante.',
    };
  } catch (e) {
    return traducir(e);
  }
}

/**
 * Armar el traslado de lo que entró con esta compra, hacia otra sucursal.
 *
 * No despacha nada: deja el borrador cargado con los artículos y las
 * cantidades, que era el trabajo aburrido. Despachar es otra decisión, con su
 * permiso y su doble confirmación, y vive en la pantalla de traslados.
 */
export async function armarElTraslado(_p: Resultado | null, f: FormData): Promise<Resultado> {
  const documentId = String(f.get('documentId') ?? '');
  try {
    const user = await requireUser();
    const r = await trasladoDesdeRecepcion(user, {
      documentId,
      destinoId: String(f.get('destinoId') ?? ''),
    });
    refrescar(documentId);
    revalidatePath('/stock-erp/traslados');

    const avisos = [
      r.recortados.length > 0
        ? `De ${r.recortados.join(', ')} se cargó lo que todavía hay en el origen, no lo que entró.`
        : '',
      r.omitidos.length > 0 ? `Quedaron afuera, sin saldo: ${r.omitidos.join(', ')}.` : '',
    ]
      .filter(Boolean)
      .join(' ');

    return {
      ok: true,
      trasladoId: r.id,
      mensaje: `${
        r.yaExistia
          ? 'Ya había un borrador para esa sucursal, así que no se armó otro'
          : `Borrador armado con ${r.renglones} renglón${r.renglones === 1 ? '' : 'es'}`
      }. Todavía no salió nada: ajustá las cantidades y despachalo desde Traslados. ${avisos}`.trim(),
    };
  } catch (e) {
    return traducir(e);
  }
}

export async function cambiarElInterruptor(_p: Resultado | null, f: FormData): Promise<Resultado> {
  try {
    const user = await requireUser();
    await cambiarInterruptorDeRecepciones(user, {
      encender: f.get('encender') === 'si',
      motivo: String(f.get('motivo') ?? ''),
    });
    refrescar();
    return { ok: true, mensaje: 'Interruptor de recepciones reales cambiado.' };
  } catch (e) {
    return traducir(e);
  }
}
