import 'server-only';
import type { AuthUser } from '@/lib/auth/session';
import { hasPermission } from '@/lib/auth/session';
import { PERMISSIONS } from '@/lib/auth/permissions';
import { ForbiddenError, ValidationError } from '@/lib/errors';
import {
  interruptorDeAperturasReales,
  cambiarInterruptor as cambiarElDeAperturas,
} from '@/lib/services/stock-erp-apertura';
import {
  interruptorDeRecepcionesReales,
  cambiarInterruptorDeRecepciones,
} from '@/lib/services/stock-erp-recepcion';
import {
  interruptorDeTrasladosReales,
  cambiarInterruptorDeTraslados,
} from '@/lib/services/stock-erp-traslados';
import {
  interruptorDeCorreccionesReales,
  cambiarInterruptorDeCorrecciones,
} from '@/lib/services/stock-erp-correcciones';
import {
  interruptorDeMovimientosDeCaja,
  cambiarInterruptorDeMovimientosDeCaja,
} from '@/lib/services/stock-erp-caja';

/**
 * **Los cuatro interruptores del módulo, en un solo lugar.**
 *
 * Cada uno existía desde su fase, con su servicio, su motivo obligatorio y su
 * auditoría. Lo que no existía era **dónde tocarlos**: las pantallas mostraban
 * si estaban encendidos y ninguna los encendía. En la práctica eso quería decir
 * que el módulo no se podía poner en marcha desde la aplicación, por más
 * permisos que tuviera una persona.
 *
 * Este archivo no inventa ninguna regla nueva: reparte el pedido al servicio de
 * cada fase, que sigue exigiendo el permiso, el motivo escrito y dejando su
 * propia entrada de auditoría. Existe para que la pantalla tenga una sola
 * puerta y para que la lista de cuáles son —y qué significa cada uno— esté
 * escrita una vez.
 *
 * **Qué enciende cada uno, dicho sin vueltas:** el día que alguien toque uno de
 * estos, el sistema empieza a escribir un libro de existencias que antes no
 * escribía. Esa frase es la que tiene que leer antes de confirmar, y por eso
 * viaja con cada interruptor en vez de vivir en la pantalla.
 */
export type NombreDeInterruptor =
  | 'APERTURAS'
  | 'RECEPCIONES'
  | 'TRASLADOS'
  | 'CORRECCIONES'
  | 'MOVIMIENTOS_CAJA';

export interface EstadoDeInterruptor {
  nombre: NombreDeInterruptor;
  titulo: string;
  /** Qué pasa cuando está encendido. En presente, no en condicional. */
  queHabilita: string;
  /** La advertencia que corresponde a ESE interruptor, si tiene una. */
  advertencia: string | null;
  /**
   * Un ejemplo de motivo, propio de ese interruptor.
   *
   * Los cuatro compartían el mismo —«las tres sucursales están contadas»— y
   * leído debajo de «Traslados» no ayudaba: sugería el motivo equivocado, que
   * es peor que no sugerir ninguno.
   */
  ejemploDeMotivo: string;
  encendido: boolean;
  cambiadoPor: string | null;
  cambiadoEl: Date | null;
  motivo: string | null;
}

const TITULOS: Record<
  NombreDeInterruptor,
  { titulo: string; queHabilita: string; advertencia: string | null; ejemploDeMotivo: string }
> = {
  APERTURAS: {
    titulo: 'Aperturas con datos reales',
    queHabilita:
      'Permite confirmar la apertura de una sucursal con el inventario de verdad. Es el punto cero de esa sucursal: a partir de ahí, todo movimiento se suma o se resta de lo que se contó.',
    advertencia:
      'Una apertura confirmada no se deshace. Conviene encenderlo el día que las sucursales estén contadas, y apagarlo después.',
    ejemploDeMotivo: 'Las tres sucursales están contadas',
  },
  RECEPCIONES: {
    titulo: 'Recepciones con datos reales',
    queHabilita: 'Permite que recibir una compra asiente la mercadería en el libro de existencias.',
    advertencia:
      'Los saldos todavía no bajan con las ventas. Con esto encendido, el inventario sólo crece, y un inventario que sólo crece es peor que no tener inventario porque parece un dato.',
    ejemploDeMotivo: 'Las ventas ya descuentan y las aperturas están confirmadas',
  },
  TRASLADOS: {
    titulo: 'Traslados con datos reales',
    queHabilita:
      'Permite despachar mercadería de una sucursal y recibirla en otra, con la mercadería en tránsito entre las dos.',
    advertencia: null,
    ejemploDeMotivo: 'Empezamos a repartir desde Devoto',
  },
  CORRECCIONES: {
    titulo: 'Correcciones con datos reales',
    queHabilita:
      'Permite registrar mermas, confirmar recuentos correctivos y reversar operaciones.',
    advertencia:
      'Son las operaciones que bajan existencias sin un comprobante detrás. Cada una exige motivo y queda con autor y fecha, pero ninguna se deshace sola.',
    ejemploDeMotivo: 'Arranca el control de mermas',
  },
  MOVIMIENTOS_CAJA: {
    titulo: 'Ventas y elaboraciones de la Caja con datos reales',
    queHabilita:
      'Las ventas, devoluciones y elaboraciones que informa Ventas y Caja escriben el libro: cada venta descuenta lo vendido, cada devolución vendible vuelve al saldo y cada elaboración saca los insumos y suma los productos. Lo anterior al corte de cada artículo ya está contado y no se descuenta de nuevo.',
    advertencia:
      'Una venta sin saldo registrado no se bloquea: queda pendiente con su déficit para que la resuelvan los propietarios. Ningún pendiente se ajusta solo.',
    ejemploDeMotivo: 'Las aperturas están confirmadas y las ventas empiezan a descontar',
  },
};

/**
 * El estado de los cuatro. Exige el permiso para MIRAR, no sólo para tocar.
 *
 * Es deliberado y no es simetría por simetría: esta pantalla dice en una sola
 * vista qué partes del módulo escriben el libro. Para quien no puede cambiar
 * nada, eso no es información útil, es un mapa de dónde apretar.
 */
export async function panelDeInterruptores(user: AuthUser): Promise<EstadoDeInterruptor[]> {
  exigirConfigurarElModulo(user);

  const [aperturas, recepciones, traslados, correcciones, caja] = await Promise.all([
    interruptorDeAperturasReales(),
    interruptorDeRecepcionesReales(),
    interruptorDeTrasladosReales(),
    interruptorDeCorreccionesReales(),
    interruptorDeMovimientosDeCaja(),
  ]);

  /** Lo que cada servicio contesta: estado, autor, fecha y motivo. El resto es texto fijo. */
  const crudo: Record<
    NombreDeInterruptor,
    Pick<EstadoDeInterruptor, 'encendido' | 'cambiadoPor' | 'cambiadoEl' | 'motivo'>
  > =
    {
      APERTURAS: aperturas,
      RECEPCIONES: recepciones,
      TRASLADOS: traslados,
      CORRECCIONES: correcciones,
      MOVIMIENTOS_CAJA: caja,
    };

  return (Object.keys(TITULOS) as NombreDeInterruptor[]).map((nombre) => ({
    nombre,
    ...TITULOS[nombre],
    ...crudo[nombre],
  }));
}

export function exigirConfigurarElModulo(user: AuthUser): void {
  if (!hasPermission(user, PERMISSIONS.STOCKERP_MODULO_CONFIGURAR)) {
    throw new ForbiddenError(
      'No tenés permiso para encender ni apagar las partes de Stock ERP. El permiso «stockerp.modulo.configurar» se pide desde Configuración → Roles.',
    );
  }
}

/**
 * Cambiar uno. El servicio de cada fase es el que decide y el que audita.
 *
 * No se centraliza la escritura acá a propósito: cada interruptor vive en su
 * fase, con su columna, su acción de auditoría y su texto. Un cambio de reglas
 * en una fase tiene que poder hacerse en su archivo sin que esta pantalla
 * quede diciendo otra cosa.
 */
export async function cambiarUnInterruptor(
  user: AuthUser,
  input: { cual: string; encender: boolean; motivo: string },
): Promise<{ nombre: NombreDeInterruptor; encendido: boolean }> {
  exigirConfigurarElModulo(user);

  const cual = input.cual as NombreDeInterruptor;
  if (!(cual in TITULOS)) {
    throw new ValidationError('Ese interruptor no existe.');
  }
  if (!input.motivo?.trim()) {
    throw new ValidationError(
      'Encender o apagar una parte del módulo exige escribir por qué. Queda auditado con tu nombre.',
    );
  }

  const datos = { encender: input.encender, motivo: input.motivo };
  switch (cual) {
    case 'APERTURAS':
      await cambiarElDeAperturas(user, datos);
      break;
    case 'RECEPCIONES':
      await cambiarInterruptorDeRecepciones(user, datos);
      break;
    case 'TRASLADOS':
      await cambiarInterruptorDeTraslados(user, datos);
      break;
    case 'CORRECCIONES':
      await cambiarInterruptorDeCorrecciones(user, datos);
      break;
    case 'MOVIMIENTOS_CAJA':
      await cambiarInterruptorDeMovimientosDeCaja(user, datos);
      break;
  }

  return { nombre: cual, encendido: input.encender };
}
