import 'server-only';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { canonico } from '@/lib/services/ventas/contrato';

/**
 * **`stock.movimientos` v1, el contrato por el que las ventas descuentan.**
 *
 * Es el único contrato de los tres que viaja **hacia** esta aplicación: Ventas y
 * Caja emiten, Compras recibe y asienta. Está leído de su código, no inventado
 * acá —`apps/server/src/integraciones/contratos.ts` y
 * `apps/server/src/servicios/cobros.ts` del repositorio de Ventas y Caja—, y lo
 * que ese código impone es lo que se valida.
 *
 * El sobre es el mismo de siempre: ocho campos y una firma HMAC-SHA256 sobre el
 * JSON canónico, en `{ sobre, firma }`. El algoritmo canónico es el mismo que ya
 * usa Compras para publicar costos; se reutiliza a propósito, porque si no
 * fueran idénticos carácter por carácter el rechazo diría «firma inválida» y
 * parecería un problema de secreto.
 *
 * **El secreto es uno solo entre las dos aplicaciones.** Del lado de Ventas vive
 * en `INTEGRACIONES_SECRETO_FIRMA` y firma los tres contratos; de este lado vive
 * en `VENTAS_SECRETO_COMPRAS`. Son dos nombres del mismo valor: si no lo fueran,
 * los costos que Compras publica hoy no verificarían del otro lado.
 *
 * Qué NO se valida acá, y es deliberado:
 *
 *  - **El código de sucursal.** El contrato de Ventas lo declara como un enum de
 *    tres valores. Repetir esa lista acá la congelaría: el día que abra una
 *    sucursal habría que tocar las dos aplicaciones para que sus ventas no se
 *    rechacen. Se acepta cualquier código y se resuelve contra `Branch.stockKey`,
 *    que es el campo que existe justamente para eso. Un código desconocido no se
 *    adivina por parecido de nombre: el movimiento queda esperando.
 *
 *  - **Que el PLU exista.** Es resolución, no forma del mensaje, y tiene su
 *    propio lugar en el servicio.
 */

/** El contrato, tal como lo nombra el sobre. */
export const CONTRATO_MOVIMIENTOS = { nombre: 'stock.movimientos', version: 1 } as const;

/** Los tipos de evento que este extremo sabe asentar. */
export const TIPOS_DE_MOVIMIENTO = ['STOCK_OUT', 'STOCK_IN'] as const;
export type TipoDeMovimiento = (typeof TIPOS_DE_MOVIMIENTO)[number];

export interface SobreRecibido {
  contrato: string;
  version: number;
  ambiente: string;
  sintetico: boolean;
  clave: string;
  tipo: string;
  emitidoEn: string;
  contenido: unknown;
}

/** `MovimientoStockV1`, con los campos que viajan de verdad. */
export interface MovimientoDeVenta {
  product_plu: string;
  branch_code: string;
  direction: 'OUT' | 'IN';
  unit: 'KG' | 'UNIT';
  /** Siempre con tres decimales: el contrato lo exige escrito así. */
  quantity: string;
  occurred_at: string;
  sale_id: string;
  sale_line_id?: string;
  /**
   * 22/12/2026, libro único: `WASTE` (merma habitual) e `INTERNAL_USE` (consumo
   * interno) vienen de Salidas de mercadería de la Caja; sus anulaciones
   * (`*_CANCEL`) son entradas que nombran al original en `reverses_key`.
   */
  reason:
    | 'SALE'
    | 'RETURN'
    | 'REPLACEMENT'
    | 'IMPLEMENTATION_ADJUSTMENT'
    | 'WASTE'
    | 'INTERNAL_USE'
    | 'WASTE_CANCEL'
    | 'INTERNAL_USE_CANCEL';
  /** La clave de idempotencia del movimiento que esta anulación deshace. */
  reverses_key?: string;
  idempotency_key: string;
  renglon_id?: string;
  return_id?: string;
  /** Sólo en las entradas: adónde va la mercadería devuelta. */
  destination?: 'VENDIBLE' | 'MERMA' | 'REVISION';
  condition?: string;
  contingency_batch?: string;
  /**
   * El identificador estable del artículo en el maestro de Ventas.
   *
   * **Todavía no viaja**: el contrato v1 no lo tiene. Se declara acá, opcional,
   * porque el esquema del otro lado es `.loose()` y porque la lección ya está
   * aprendida y escrita en el contrato de costos: el PLU es un número de
   * catálogo, se le cambia a un artículo y se le reasigna a otro, así que un
   * movimiento que viaje sólo con él puede descontar del artículo equivocado sin
   * que se note. Cuando Ventas lo mande, este extremo ya lo prefiere.
   */
  articulo_id?: string;
}

/** Por qué un sobre no se puede ni mirar. Son todos definitivos. */
export type MotivoDeRechazo =
  | 'FIRMA_INVALIDA'
  | 'CONTRATO_NO_SOPORTADO'
  | 'AMBIENTE_DISTINTO'
  | 'TIPO_NO_SOPORTADO'
  | 'CONTENIDO_INVALIDO';

export type Verificacion =
  | { ok: true; sobre: SobreRecibido; tipo: TipoDeMovimiento; movimiento: MovimientoDeVenta }
  | { ok: false; codigo: MotivoDeRechazo; mensaje: string };

/**
 * ¿La firma es la de este secreto?
 *
 * Comparación en tiempo constante, igual que del otro lado: una comparación
 * normal filtra, por lo que tarda, cuántos caracteres del principio acertó quien
 * la mandó.
 */
export function firmaValida(sobre: SobreRecibido, firma: unknown, secreto: string): boolean {
  if (typeof firma !== 'string') return false;
  const esperada = Buffer.from(
    createHmac('sha256', secreto).update(canonico(sobre)).digest('hex'),
    'hex',
  );
  let recibida: Buffer;
  try {
    recibida = Buffer.from(firma, 'hex');
  } catch {
    return false;
  }
  return esperada.length === recibida.length && timingSafeEqual(esperada, recibida);
}

const DECIMAL_DE_TRES = /^\d+\.\d{3}$/;
const PLU = /^\d{1,5}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const RAZONES = [
  'SALE',
  'RETURN',
  'REPLACEMENT',
  'IMPLEMENTATION_ADJUSTMENT',
  'WASTE',
  'INTERNAL_USE',
  'WASTE_CANCEL',
  'INTERNAL_USE_CANCEL',
];
/** Las salidas de mercadería de la Caja: salen siempre; sus anulaciones entran. */
const SALIDAS_DE_CAJA = ['WASTE', 'INTERNAL_USE'];
const ANULACIONES_DE_SALIDAS = ['WASTE_CANCEL', 'INTERNAL_USE_CANCEL'];
const DESTINOS = ['VENDIBLE', 'MERMA', 'REVISION'];

/**
 * Verifica un sobre entero: firma, contrato, ambiente, tipo y contenido.
 *
 * El orden no es casual. La firma va primero porque sin ella nada de lo que
 * viene adentro es confiable, ni siquiera para decidir qué mensaje de error
 * devolver. Después el contrato y el ambiente, que son del sobre. El contenido
 * al final.
 *
 * `ambiente` separa entornos de manera estricta, igual que del otro lado: un
 * movimiento de homologación no entra nunca a producción, aunque la firma sea
 * correcta y el contenido impecable. Es la garantía de que una prueba no mueve
 * un saldo real.
 */
export function verificarSobre(
  cuerpo: unknown,
  opciones: { secreto: string; ambiente: string },
): Verificacion {
  if (typeof cuerpo !== 'object' || cuerpo === null) {
    return { ok: false, codigo: 'CONTENIDO_INVALIDO', mensaje: 'El cuerpo no es un sobre.' };
  }
  const { sobre, firma } = cuerpo as { sobre?: unknown; firma?: unknown };
  if (typeof sobre !== 'object' || sobre === null) {
    return { ok: false, codigo: 'CONTENIDO_INVALIDO', mensaje: 'Falta el sobre.' };
  }

  const s = sobre as Record<string, unknown>;
  const camposDelSobre =
    typeof s.contrato === 'string' &&
    typeof s.version === 'number' &&
    typeof s.ambiente === 'string' &&
    typeof s.sintetico === 'boolean' &&
    typeof s.clave === 'string' &&
    typeof s.tipo === 'string' &&
    typeof s.emitidoEn === 'string';
  if (!camposDelSobre) {
    return {
      ok: false,
      codigo: 'CONTENIDO_INVALIDO',
      mensaje: 'Al sobre le faltan campos o tienen otro tipo.',
    };
  }
  const recibido = sobre as unknown as SobreRecibido;

  if (!firmaValida(recibido, firma, opciones.secreto)) {
    return { ok: false, codigo: 'FIRMA_INVALIDA', mensaje: 'Firma inválida.' };
  }

  if (
    recibido.contrato !== CONTRATO_MOVIMIENTOS.nombre ||
    recibido.version !== CONTRATO_MOVIMIENTOS.version
  ) {
    return {
      ok: false,
      codigo: 'CONTRATO_NO_SOPORTADO',
      mensaje: `Contrato ${recibido.contrato} v${recibido.version} no soportado.`,
    };
  }

  if (recibido.ambiente !== opciones.ambiente) {
    return {
      ok: false,
      codigo: 'AMBIENTE_DISTINTO',
      mensaje: `El mensaje es de ${recibido.ambiente} y acá corre ${opciones.ambiente}.`,
    };
  }

  if (!(TIPOS_DE_MOVIMIENTO as readonly string[]).includes(recibido.tipo)) {
    return {
      ok: false,
      codigo: 'TIPO_NO_SOPORTADO',
      mensaje:
        `Este extremo asiente ${TIPOS_DE_MOVIMIENTO.join(' y ')}. ` +
        `«${recibido.tipo}» no dice de qué artículo se trata, así que no se puede asentar: ` +
        'hace falta extender el contrato para que lo diga.',
    };
  }

  const problema = problemaDelContenido(recibido.contenido, recibido.tipo as TipoDeMovimiento);
  if (problema) return { ok: false, codigo: 'CONTENIDO_INVALIDO', mensaje: problema };

  return {
    ok: true,
    sobre: recibido,
    tipo: recibido.tipo as TipoDeMovimiento,
    movimiento: recibido.contenido as MovimientoDeVenta,
  };
}

/** Qué tiene de malo el contenido, o null si está bien. */
function problemaDelContenido(contenido: unknown, tipo: TipoDeMovimiento): string | null {
  if (typeof contenido !== 'object' || contenido === null) return 'El contenido no es un objeto.';
  const c = contenido as Record<string, unknown>;

  if (typeof c.product_plu !== 'string' || !PLU.test(c.product_plu)) {
    return 'El PLU tiene que ser de una a cinco cifras.';
  }
  if (typeof c.branch_code !== 'string' || c.branch_code.trim() === '') {
    return 'Falta el código de sucursal.';
  }
  if (c.direction !== 'OUT' && c.direction !== 'IN') return 'La dirección tiene que ser OUT o IN.';
  /*
   * El tipo del sobre y la dirección del contenido tienen que decir lo mismo.
   *
   * Es la misma comprobación que hace el receptor de pruebas de Ventas, y vale
   * la pena: un STOCK_OUT con dirección IN sumaría donde tenía que restar, y el
   * saldo quedaría equivocado al doble de la venta.
   */
  if ((tipo === 'STOCK_OUT') !== (c.direction === 'OUT')) {
    return `El sobre dice ${tipo} y el contenido dice ${String(c.direction)}.`;
  }
  if (c.unit !== 'KG' && c.unit !== 'UNIT') return 'La unidad tiene que ser KG o UNIT.';
  if (typeof c.quantity !== 'string' || !DECIMAL_DE_TRES.test(c.quantity)) {
    return 'La cantidad tiene que venir con tres decimales, como la escribe el contrato.';
  }
  if (typeof c.occurred_at !== 'string' || Number.isNaN(Date.parse(c.occurred_at))) {
    return 'La fecha del hecho no se entiende.';
  }
  if (typeof c.sale_id !== 'string' || !UUID.test(c.sale_id)) {
    return 'El identificador de la venta tiene que ser un UUID.';
  }
  if (typeof c.reason !== 'string' || !RAZONES.includes(c.reason)) {
    return 'El motivo no es uno de los del contrato.';
  }
  if (typeof c.idempotency_key !== 'string' || c.idempotency_key.trim() === '') {
    return 'Falta la clave de idempotencia, que es la identidad del hecho.';
  }
  if (SALIDAS_DE_CAJA.includes(c.reason) && c.direction !== 'OUT') {
    return 'Una merma o un consumo interno es siempre una salida.';
  }
  if (ANULACIONES_DE_SALIDAS.includes(c.reason)) {
    if (c.direction !== 'IN') return 'La anulación de una salida es siempre una entrada.';
    if (typeof c.reverses_key !== 'string' || c.reverses_key.trim() === '') {
      return 'La anulación tiene que decir qué movimiento deshace (reverses_key).';
    }
    if (c.reverses_key === c.idempotency_key) {
      return 'Una anulación no puede deshacerse a sí misma.';
    }
  }
  if (c.destination !== undefined && !DESTINOS.includes(String(c.destination))) {
    return 'El destino no es uno de los del contrato.';
  }
  if (c.articulo_id !== undefined && (typeof c.articulo_id !== 'string' || !UUID.test(c.articulo_id))) {
    return 'El identificador del artículo tiene que ser un UUID.';
  }
  return null;
}

/** El sobre sin la firma, para guardarlo. La firma no se guarda ni se audita. */
export function sobreParaGuardar(sobre: SobreRecibido): Record<string, unknown> {
  return {
    contrato: sobre.contrato,
    version: sobre.version,
    ambiente: sobre.ambiente,
    sintetico: sobre.sintetico,
    clave: sobre.clave,
    tipo: sobre.tipo,
    emitidoEn: sobre.emitidoEn,
    contenido: sobre.contenido,
  };
}
