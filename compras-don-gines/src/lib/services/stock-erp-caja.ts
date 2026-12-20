import 'server-only';
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { Prisma, type StockMovementType, type StockUnit } from '@prisma/client';
import { Decimal } from '@/lib/money';
import { prisma } from '@/lib/db';
import { ahora } from '@/lib/datetime';
import { ForbiddenError, NotFoundError, ValidationError } from '@/lib/errors';
import type { AuthUser } from '@/lib/auth/session';
import { hasPermission } from '@/lib/auth/session';
import { PERMISSIONS } from '@/lib/auth/permissions';
import { AUDIT_ACTIONS, recordAudit } from '@/lib/services/audit';
import { esUnaBaseDePruebas } from '@/lib/base-de-pruebas';
import { canonico } from '@/lib/services/ventas/contrato';

/**
 * **Los movimientos de Ventas y Caja en el libro** (20/12/2026).
 *
 * La Caja ya arma cada salida y entrada en su bandeja (`stock.movimientos` v1):
 * la venta de cada renglón, la devolución con su destino, la revisión que se
 * resuelve después, la elaboración y su anulación. Hasta hoy las recibía un
 * simulador. Esta es la puerta del libro real, y sus reglas son las mismas que
 * las de una recepción:
 *
 *  1. **Una sola vez.** La clave de la Caja es la clave acá. Un reenvío con el
 *     mismo contenido devuelve lo que ya pasó; con otro contenido es un
 *     conflicto y no se escribe nada.
 *  2. **El corte manda.** Lo vendido antes del conteo de ese artículo en esa
 *     sucursal ya está contado: se registra como «incluido en la apertura» y no
 *     mueve el saldo. Un artículo sin apertura no se mueve: lo cubre su conteo.
 *  3. **Correspondencia validada.** El PLU de la Caja tiene que estar vinculado
 *     a un artículo de Compras, y la unidad tiene que ser la aprobada para el
 *     libro. Si falta el vínculo la Caja reintenta; si la unidad no coincide,
 *     lo revisa una persona. No se convierte nada solo.
 *  4. **Trazabilidad.** Cada movimiento guarda la venta, el renglón, la
 *     devolución o la elaboración de la que salió.
 *  5. **Ninguna venta se bloquea ni se pierde.** El libro no admite saldos
 *     negativos. Si lo registrado no alcanza, el movimiento se acepta y queda
 *     **pendiente de conciliación**: no se escribe en el libro, se muestra el
 *     déficit teórico y lo decide una persona (asentarlo cuando haya saldo o
 *     darlo por absorbido en un recuento). Nada se ajusta solo.
 *  6. **La elaboración es una operación.** Los insumos salen y los productos
 *     entran juntos, o no se mueve nada.
 */

export const CONTRATO_STOCK = { nombre: 'stock.movimientos', version: 1 } as const;
export const VERSION_DE_LA_HUELLA_DE_CAJA = 1;

export type EstadoDeMovimientoCaja =
  | 'ASENTADO'
  | 'INCLUIDO_EN_APERTURA'
  | 'SIN_APERTURA'
  | 'SIN_EFECTO'
  | 'PENDIENTE_SALDO'
  | 'RESUELTO';

export interface SobreDeCaja {
  contrato: string;
  version: number;
  ambiente: string;
  sintetico: boolean;
  clave: string;
  tipo: string;
  emitidoEn: string;
  metadatos?: unknown;
  contenido: unknown;
}

export type RespuestaACaja =
  | {
      status: 200;
      cuerpo: {
        resultado: 'APLICADO' | 'YA_APLICADO';
        referencia: string;
        aplicadoEn: string;
        estado: EstadoDeMovimientoCaja;
        pendienteDeSaldo?: boolean;
        deficit?: { plu: string; unidad: string; faltante: string }[];
      };
    }
  | {
      status: 400 | 401 | 409 | 422 | 503;
      cuerpo: { resultado: 'RECHAZO_TEMPORAL' | 'RECHAZO_DEFINITIVO'; codigo: string; mensaje: string };
    };

const rechazo = (
  status: 400 | 401 | 409 | 422 | 503,
  temporal: boolean,
  codigo: string,
  mensaje: string,
): RespuestaACaja => ({
  status,
  cuerpo: { resultado: temporal ? 'RECHAZO_TEMPORAL' : 'RECHAZO_DEFINITIVO', codigo, mensaje },
});

/* ========================================================================== *
 * Firma
 * ========================================================================== */

/** Verifica el HMAC del sobre con el secreto compartido con Ventas (el de los costos). */
export function firmaValida(sobre: SobreDeCaja, firma: unknown, secreto: string): boolean {
  if (!secreto || typeof firma !== 'string') return false;
  const esperada = Buffer.from(createHmac('sha256', secreto).update(canonico(sobre)).digest('hex'), 'hex');
  const recibida = Buffer.from(firma, 'hex');
  return esperada.length === recibida.length && timingSafeEqual(esperada, recibida);
}

/* ========================================================================== *
 * Lectura del contrato
 * ========================================================================== */

const CANTIDAD = /^\d+(\.\d{1,3})?$/;
const UNIDADES = ['KG', 'UNIT'] as const;

interface LineaPedida {
  plu: string;
  unidad: 'KG' | 'UNIT';
  cantidad: Decimal;
  direccion: 'IN' | 'OUT';
}

interface Lectura {
  sucursal: string;
  occurredAt: Date;
  motivo: string;
  saleId: string | null;
  saleLineId: string | null;
  renglonId: string | null;
  returnId: string | null;
  productionId: string | null;
  productionNumber: string | null;
  destino: string | null;
  /** STOCK_DESTINO: la línea de la devolución que se resolvió (renglón:componente). */
  lineaDevolucion: string | null;
  lineas: LineaPedida[];
}

const texto = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : null);

function leerLinea(d: Record<string, unknown>, direccionPorOmision?: string): LineaPedida | string {
  const plu = texto(d.product_plu);
  const unidad = texto(d.unit);
  const cantidad = texto(d.quantity);
  const direccion = texto(d.direction) ?? direccionPorOmision ?? null;
  if (!plu || !/^\d{1,6}$/.test(plu)) return 'Falta el PLU del artículo.';
  if (!unidad || !(UNIDADES as readonly string[]).includes(unidad)) return 'La unidad no es KG ni UNIT.';
  if (!cantidad || !CANTIDAD.test(cantidad) || new Decimal(cantidad).lte(0)) {
    return 'La cantidad no es válida.';
  }
  if (direccion !== 'IN' && direccion !== 'OUT') return 'Falta la dirección del movimiento.';
  return { plu, unidad: unidad as 'KG' | 'UNIT', cantidad: new Decimal(cantidad), direccion };
}

/** Lee el contenido según el tipo del sobre. Devuelve el motivo si no cumple el contrato. */
export function leerContenido(sobre: SobreDeCaja): Lectura | string {
  const c = (sobre.contenido ?? {}) as Record<string, unknown>;
  if (texto(c.idempotency_key) !== sobre.clave) {
    return 'La clave del contenido no coincide con la del sobre.';
  }
  const sucursal = texto(c.branch_code);
  const ocurrido = texto(c.occurred_at);
  const occurredAt = ocurrido ? new Date(ocurrido) : null;
  if (!sucursal) return 'Falta la sucursal.';
  if (!occurredAt || Number.isNaN(occurredAt.getTime())) return 'Falta la fecha del hecho.';
  const base = {
    sucursal,
    occurredAt,
    saleId: texto(c.sale_id),
    saleLineId: texto(c.sale_line_id),
    renglonId: texto(c.renglon_id),
    returnId: texto(c.return_id),
    productionId: texto(c.production_id),
    productionNumber: texto(c.production_number),
    lineaDevolucion: null as string | null,
  };
  if (sobre.tipo === 'STOCK_DESTINO') {
    const to = texto(c.to);
    if (!base.returnId || !texto(c.line) || (to !== 'VENDIBLE' && to !== 'MERMA')) {
      return 'El cambio de destino no cumple el contrato.';
    }
    return { ...base, motivo: 'RETURN', destino: to, lineaDevolucion: texto(c.line), lineas: [] };
  }
  const motivo = texto(c.reason);
  if (!motivo) return 'Falta el motivo del movimiento.';
  if (sobre.tipo === 'STOCK_TRANSFORMACION') {
    const insumos = Array.isArray(c.inputs) ? c.inputs : [];
    const productos = Array.isArray(c.outputs) ? c.outputs : [];
    if (!base.productionId) return 'Una elaboración lleva su identificador.';
    if (insumos.length + productos.length === 0) return 'La elaboración no tiene líneas.';
    const cancelacion = motivo === 'PRODUCTION_CANCEL';
    const lineas: LineaPedida[] = [];
    for (const [lista, dir] of [
      [insumos, cancelacion ? 'IN' : 'OUT'],
      [productos, cancelacion ? 'OUT' : 'IN'],
    ] as const) {
      for (const x of lista) {
        const l = leerLinea({ ...(x as Record<string, unknown>), direction: dir });
        if (typeof l === 'string') return l;
        lineas.push(l);
      }
    }
    return { ...base, motivo, destino: null, lineas };
  }
  if (sobre.tipo !== 'STOCK_OUT' && sobre.tipo !== 'STOCK_IN') return `Tipo desconocido: ${sobre.tipo}.`;
  const l = leerLinea(c);
  if (typeof l === 'string') return l;
  if ((l.direccion === 'OUT') !== (sobre.tipo === 'STOCK_OUT')) {
    return 'La dirección no coincide con el tipo.';
  }
  return { ...base, motivo, destino: texto(c.destination), lineas: [l] };
}

/** El tipo del libro según la dirección y el motivo de la Caja. Null: no se asienta acá. */
export function tipoDelLibro(direccion: 'IN' | 'OUT', motivo: string): StockMovementType | null {
  if (direccion === 'OUT') {
    if (motivo === 'SALE' || motivo === 'REPLACEMENT') return 'SALE_OUT';
    if (motivo === 'WASTE') return 'WASTE_OUT';
    if (motivo === 'PRODUCTION' || motivo === 'PRODUCTION_CANCEL') return 'PRODUCTION_OUT';
    return null;
  }
  if (motivo === 'RETURN' || motivo === 'REPLACEMENT' || motivo === 'SALE') return 'CUSTOMER_RETURN_IN';
  if (motivo === 'PRODUCTION' || motivo === 'PRODUCTION_CANCEL') return 'PRODUCTION_IN';
  return null;
}

export function huellaDeSobre(sobre: SobreDeCaja): string {
  return createHash('sha256')
    .update(canonico({ v: VERSION_DE_LA_HUELLA_DE_CAJA, tipo: sobre.tipo, contenido: sobre.contenido }))
    .digest('hex');
}

/* ========================================================================== *
 * Interruptor
 * ========================================================================== */

export async function interruptorDeMovimientosDeCaja(): Promise<{
  encendido: boolean;
  cambiadoPor: string | null;
  cambiadoEl: Date | null;
  motivo: string | null;
}> {
  const fila = await prisma.stockModuleSetting.findFirst();
  let nombre: string | null = null;
  if (fila?.cajaChangedById) {
    nombre =
      (await prisma.user.findUnique({ where: { id: fila.cajaChangedById }, select: { name: true } }))
        ?.name ?? null;
  }
  return {
    encendido: fila?.realCajaMovementsEnabled ?? false,
    cambiadoPor: nombre,
    cambiadoEl: fila?.cajaChangedAt ?? null,
    motivo: fila?.cajaReason ?? null,
  };
}

export async function cambiarInterruptorDeMovimientosDeCaja(
  user: AuthUser,
  input: { encender: boolean; motivo: string },
): Promise<{ encendido: boolean }> {
  if (!hasPermission(user, PERMISSIONS.STOCKERP_MODULO_CONFIGURAR)) {
    throw new ForbiddenError(
      `Tu usuario no tiene el permiso «${PERMISSIONS.STOCKERP_MODULO_CONFIGURAR}».`,
    );
  }
  const motivo = input.motivo?.trim();
  if (!motivo) {
    throw new ValidationError(
      'Cambiar el interruptor de los movimientos de la Caja exige escribir por qué. Queda auditado con tu nombre.',
    );
  }
  const fila = await prisma.stockModuleSetting.findFirst();
  if (!fila) throw new NotFoundError('No existe la fila de configuración de Stock ERP.');
  const antes = fila.realCajaMovementsEnabled;
  await prisma.stockModuleSetting.update({
    where: { id: fila.id },
    data: {
      realCajaMovementsEnabled: input.encender,
      cajaChangedById: user.id,
      cajaChangedAt: ahora(),
      cajaReason: motivo,
    },
  });
  await recordAudit({
    userId: user.id,
    action: AUDIT_ACTIONS.STOCKERP_CAJA_INTERRUPTOR,
    entity: 'StockModuleSetting',
    entityId: fila.id,
    before: { realCajaMovementsEnabled: antes },
    after: { realCajaMovementsEnabled: input.encender, motivo },
    reason: motivo,
  });
  return { encendido: input.encender };
}

/* ========================================================================== *
 * Recepción del sobre
 * ========================================================================== */

interface LineaResuelta {
  productId: string | null;
  plu: string;
  unidad: 'KG' | 'UNIT';
  cantidad: string;
  direccion: 'IN' | 'OUT';
  tipo: StockMovementType | null;
  estado: 'A_ASENTAR' | 'ASENTADA' | 'INCLUIDA_EN_APERTURA' | 'SIN_APERTURA' | 'SIN_EFECTO';
  ledgerId?: string | null;
}

type Tx = Prisma.TransactionClient;

/**
 * Recibe un sobre firmado de la Caja. Es lo que llama la ruta: devuelve el código
 * HTTP y el cuerpo que la Caja interpreta (aplicado, ya aplicado, rechazo
 * temporal o definitivo).
 */
export async function recibirDeCaja(
  cuerpo: unknown,
  entorno: { secreto: string | undefined; ambiente: string | undefined; baseUrl?: string | undefined },
): Promise<RespuestaACaja> {
  const m = (cuerpo ?? {}) as { sobre?: SobreDeCaja; firma?: unknown };
  const sobre = m.sobre;
  if (!sobre || typeof sobre !== 'object') {
    return rechazo(400, false, 'CONTENIDO_INVALIDO', 'Falta el sobre.');
  }
  if (!entorno.secreto || !entorno.ambiente) {
    return rechazo(503, true, 'SIN_CONFIGURAR', 'Compras no tiene configurada la conexión con Ventas.');
  }
  if (!firmaValida(sobre, m.firma, entorno.secreto)) {
    return rechazo(401, false, 'FIRMA_INVALIDA', 'La firma del sobre no verifica.');
  }
  if (sobre.ambiente !== entorno.ambiente) {
    return rechazo(422, false, 'AMBIENTE_DISTINTO', `El sobre es de ${sobre.ambiente} y Compras es ${entorno.ambiente}.`);
  }
  if (sobre.contrato !== CONTRATO_STOCK.nombre || sobre.version !== CONTRATO_STOCK.version) {
    return rechazo(422, false, 'CONTRATO_DESCONOCIDO', 'Contrato o versión desconocidos.');
  }
  // Datos reales sólo con el interruptor encendido. Lo sintético, sólo contra una base de pruebas.
  if (sobre.sintetico) {
    if (!esUnaBaseDePruebas(entorno.baseUrl ?? process.env.DATABASE_URL)) {
      return rechazo(422, false, 'SINTETICO_EN_BASE_REAL', 'Un movimiento sintético no entra en una base real.');
    }
  } else if (!(await interruptorDeMovimientosDeCaja()).encendido) {
    return rechazo(503, true, 'MODULO_APAGADO', 'Los movimientos de la Caja todavía no escriben el libro.');
  }

  const huella = huellaDeSobre(sobre);
  const previo = await prisma.stockCajaMovimiento.findUnique({ where: { clave: sobre.clave } });
  if (previo) return releer(previo, huella);

  const leido = leerContenido(sobre);
  if (typeof leido === 'string') return rechazo(422, false, 'CONTENIDO_INVALIDO', leido);

  const sucursal = await prisma.branch.findFirst({ where: { stockKey: leido.sucursal } });
  if (!sucursal) {
    return rechazo(503, true, 'SUCURSAL_SIN_CORRESPONDENCIA', `La sucursal ${leido.sucursal} no tiene correspondencia en Compras.`);
  }

  // STOCK_DESTINO: la revisión de una devolución se resolvió; se toman las líneas originales.
  let lineasPedidas = leido.lineas;
  let motivo = leido.motivo;
  let destino = leido.destino;
  if (sobre.tipo === 'STOCK_DESTINO') {
    const renglon = (leido.lineaDevolucion ?? '').split(':')[0] ?? '';
    const originales = await prisma.stockCajaMovimiento.findMany({
      where: { returnId: leido.returnId, saleLineId: renglon, destino: 'REVISION' },
    });
    if (originales.length === 0) {
      return rechazo(503, true, 'DEVOLUCION_DESCONOCIDA', 'Todavía no llegó la devolución en revisión.');
    }
    lineasPedidas =
      destino === 'VENDIBLE'
        ? originales.flatMap((o) =>
            (o.lineas as unknown as LineaResuelta[]).map((l) => ({
              plu: l.plu,
              unidad: l.unidad,
              cantidad: new Decimal(l.cantidad),
              direccion: 'IN' as const,
            })),
          )
        : [];
    motivo = 'RETURN';
    destino = destino === 'VENDIBLE' ? 'VENDIBLE' : 'MERMA';
  }

  // Correspondencia de artículo y unidad.
  const plus = [...new Set(lineasPedidas.map((l) => Number(l.plu)))];
  const productos = await prisma.product.findMany({
    where: { ventasPlu: { in: plus }, ventasVinculo: 'VINCULADO' },
    select: { id: true, ventasPlu: true, internalCode: true, stockConfig: { select: { status: true, stockUnit: true } } },
  });
  const porPlu = new Map(productos.map((p) => [String(p.ventasPlu), p]));
  for (const l of lineasPedidas) {
    const p = porPlu.get(l.plu);
    if (!p) {
      return rechazo(503, true, 'SIN_CORRESPONDENCIA', `El PLU ${l.plu} no está vinculado a un artículo de Compras.`);
    }
    if (p.stockConfig?.status !== 'APROBADA' || !p.stockConfig.stockUnit) {
      return rechazo(503, true, 'UNIDAD_SIN_APROBAR', `El PLU ${l.plu} no tiene aprobada su unidad de existencia.`);
    }
    if (p.stockConfig.stockUnit !== l.unidad) {
      return rechazo(
        422,
        false,
        'UNIDAD_DISTINTA',
        `El PLU ${l.plu} llega en ${l.unidad} y el libro lo lleva en ${p.stockConfig.stockUnit}. No se convierte solo.`,
      );
    }
  }

  // Qué hace cada línea: se asienta, ya estaba contada o el artículo no tiene apertura.
  const resueltas: LineaResuelta[] = [];
  for (const l of lineasPedidas) {
    const p = porPlu.get(l.plu)!;
    const tipo = tipoDelLibro(l.direccion, motivo);
    if (tipo === null) {
      return rechazo(422, false, 'MOTIVO_NO_ADMITIDO', `El motivo ${motivo} no se asienta en el libro real.`);
    }
    const base = {
      productId: p.id,
      plu: l.plu,
      unidad: l.unidad,
      cantidad: l.cantidad.toFixed(3),
      direccion: l.direccion,
      tipo,
    };
    // Una devolución que no vuelve a la venta (merma o revisión) no mueve existencias.
    if (l.direccion === 'IN' && motivo === 'RETURN' && destino && destino !== 'VENDIBLE') {
      resueltas.push({ ...base, estado: 'SIN_EFECTO' });
      continue;
    }
    resueltas.push({ ...base, estado: await estadoPorCorte(p.id, sucursal.id, leido.occurredAt) });
  }
  if (sobre.tipo === 'STOCK_DESTINO' && destino !== 'VENDIBLE') {
    // A merma: la devolución ya no vuelve al stock.
  }

  try {
    return await prisma.$transaction(
      (tx) => asentar(tx, { sobre, huella, leido: { ...leido, motivo, destino }, branchId: sucursal.id, lineas: resueltas }),
      { timeout: 20_000 },
    );
  } catch (e) {
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') {
      const otro = await prisma.stockCajaMovimiento.findUnique({ where: { clave: sobre.clave } });
      if (otro) return releer(otro, huella);
    }
    throw e;
  }
}

/**
 * ¿La línea mueve el saldo? Sólo si el artículo tiene apertura en la sucursal y
 * el hecho es posterior a su corte. Sin apertura no se mueve: lo cubre su conteo.
 */
async function estadoPorCorte(
  productId: string,
  branchId: string,
  occurredAt: Date,
): Promise<LineaResuelta['estado']> {
  const act = await prisma.productStockActivation.findUnique({
    where: { productId_branchId: { productId, branchId } },
    select: { state: true, cutoffAt: true },
  });
  if (act?.state === 'ACTIVO' && act.cutoffAt) {
    return occurredAt.getTime() <= act.cutoffAt.getTime() ? 'INCLUIDA_EN_APERTURA' : 'A_ASENTAR';
  }
  // Un saldo que nació después del corte (artículo incorporado más tarde): mismo corte de la sucursal.
  const saldo = await prisma.stockBalance.findUnique({
    where: { productId_branchId: { productId, branchId } },
    select: { id: true },
  });
  if (saldo) {
    const ap = await prisma.stockCountSession.findFirst({
      where: { branchId, kind: 'APERTURA', status: 'CONFIRMADA' },
      select: { cutoffAt: true },
    });
    if (ap?.cutoffAt) {
      return occurredAt.getTime() <= ap.cutoffAt.getTime() ? 'INCLUIDA_EN_APERTURA' : 'A_ASENTAR';
    }
  }
  return 'SIN_APERTURA';
}

function estadoGeneral(lineas: readonly LineaResuelta[]): EstadoDeMovimientoCaja {
  if (lineas.some((l) => l.estado === 'ASENTADA')) return 'ASENTADO';
  if (lineas.some((l) => l.estado === 'INCLUIDA_EN_APERTURA')) return 'INCLUIDO_EN_APERTURA';
  if (lineas.some((l) => l.estado === 'SIN_APERTURA')) return 'SIN_APERTURA';
  return 'SIN_EFECTO';
}

/**
 * Escribe el sobre en una transacción: la fila de la bandeja y, si hay algo que
 * asentar y el saldo alcanza, la operación con sus movimientos. Si algún saldo
 * no alcanza, nada va al libro: queda pendiente de conciliación con su déficit.
 */
async function asentar(
  tx: Tx,
  o: {
    sobre: SobreDeCaja;
    huella: string;
    leido: Lectura;
    branchId: string;
    lineas: LineaResuelta[];
    /** Al resolver un pendiente: quién lo asienta. */
    usuarioId?: string | null;
    existenteId?: string;
  },
): Promise<RespuestaACaja> {
  const momento = ahora();
  const aAsentar = o.lineas.filter((l) => l.estado === 'A_ASENTAR');
  const llaves = [...new Set(aAsentar.map((l) => l.productId!))].sort();
  for (const pid of llaves) {
    await tx.$executeRaw`SELECT id FROM "stock_balance" WHERE "productId" = ${pid} AND "branchId" = ${o.branchId} FOR UPDATE`;
  }
  // ¿Alcanzan los saldos? Se encadena por artículo: una elaboración puede tocar dos veces el mismo.
  const vivo = new Map<string, Decimal>();
  const saldos = new Map<string, Prisma.StockBalanceGetPayload<object> | null>();
  const deficit: { plu: string; unidad: string; faltante: string }[] = [];
  for (const l of aAsentar) {
    const pid = l.productId!;
    if (!saldos.has(pid)) {
      saldos.set(
        pid,
        await tx.stockBalance.findUnique({ where: { productId_branchId: { productId: pid, branchId: o.branchId } } }),
      );
    }
    const actual = vivo.get(pid) ?? new Decimal(saldos.get(pid)?.quantity?.toString() ?? '0');
    const cantidad = new Decimal(l.cantidad);
    const posterior = l.direccion === 'OUT' ? actual.minus(cantidad) : actual.plus(cantidad);
    if (posterior.isNegative()) {
      deficit.push({ plu: l.plu, unidad: l.unidad, faltante: posterior.negated().toFixed(3) });
    }
    vivo.set(pid, posterior);
  }

  const datosFila = {
    clave: o.sobre.clave,
    huella: o.huella,
    tipo: o.sobre.tipo,
    ambiente: o.sobre.ambiente,
    branchId: o.branchId,
    occurredAt: o.leido.occurredAt,
    motivo: o.leido.motivo,
    saleId: o.leido.saleId,
    saleLineId: o.leido.saleLineId,
    renglonId: o.leido.renglonId,
    returnId: o.leido.returnId,
    productionId: o.leido.productionId,
    productionNumber: o.leido.productionNumber,
    destino: o.leido.destino,
  };

  if (deficit.length > 0) {
    // Ninguna venta se bloquea: se acepta, queda pendiente y se muestra el déficit.
    const fila = o.existenteId
      ? await tx.stockCajaMovimiento.findUniqueOrThrow({ where: { id: o.existenteId } })
      : await tx.stockCajaMovimiento.create({
          data: {
            ...datosFila,
            lineas: o.lineas as unknown as Prisma.InputJsonValue,
            estado: 'PENDIENTE_SALDO',
            detalle: `Saldo registrado insuficiente: ${deficit.map((d) => `PLU ${d.plu} faltan ${d.faltante} ${d.unidad}`).join('; ')}.`,
          },
        });
    if (o.existenteId) {
      throw new ValidationError(
        `Todavía no alcanza el saldo: ${deficit.map((d) => `PLU ${d.plu} faltan ${d.faltante} ${d.unidad}`).join('; ')}. No se escribió nada.`,
      );
    }
    await recordAudit(
      {
        userId: null,
        action: AUDIT_ACTIONS.STOCKERP_CAJA_PENDIENTE,
        entity: 'StockCajaMovimiento',
        entityId: fila.id,
        after: { clave: o.sobre.clave, venta: o.leido.saleId, deficit },
      },
      tx,
    );
    return {
      status: 200,
      cuerpo: {
        resultado: 'APLICADO',
        referencia: fila.id,
        aplicadoEn: fila.recibidoEn.toISOString(),
        estado: 'PENDIENTE_SALDO',
        pendienteDeSaldo: true,
        deficit,
      },
    };
  }

  let operationId: string | null = null;
  if (aAsentar.length > 0) {
    const elaboracion = o.sobre.tipo === 'STOCK_TRANSFORMACION';
    const operacion = await tx.stockOperation.create({
      data: {
        operationKey: `caja:${o.sobre.clave}`,
        kind: elaboracion ? 'ELABORACION' : 'MOVIMIENTO_CAJA',
        hashVersion: VERSION_DE_LA_HUELLA_DE_CAJA,
        contentHash: o.huella,
        branchId: o.branchId,
        requestedById: o.usuarioId ?? null,
        receivedAt: o.leido.occurredAt,
        movementCount: aAsentar.length,
      },
    });
    operationId = operacion.id;
    const traza = {
      venta: o.leido.saleId,
      renglon: o.leido.renglonId ?? o.leido.saleLineId,
      linea: o.leido.saleLineId,
      devolucion: o.leido.returnId,
      elaboracion: o.leido.productionNumber ?? o.leido.productionId,
      clave: o.sobre.clave,
    };
    const razon = elaboracion
      ? `Elaboración ${o.leido.productionNumber ?? ''}`.trim()
      : o.leido.motivo === 'RETURN'
        ? 'Devolución de la Caja'
        : o.leido.motivo === 'PRODUCTION' || o.leido.motivo === 'PRODUCTION_CANCEL'
          ? 'Elaboración informada por la Caja'
          : 'Venta de la Caja';
    const saldoVivo = new Map<string, Decimal>();
    let n = 0;
    for (const l of o.lineas) {
      if (l.estado !== 'A_ASENTAR') continue;
      n += 1;
      const pid = l.productId!;
      const s = saldos.get(pid) ?? null;
      const anterior = saldoVivo.get(pid) ?? new Decimal(s?.quantity?.toString() ?? '0');
      const cantidad = new Decimal(l.cantidad);
      const posterior = l.direccion === 'OUT' ? anterior.minus(cantidad) : anterior.plus(cantidad);
      saldoVivo.set(pid, posterior);
      const movId = `${operacion.id}-${n}`;
      await tx.$executeRaw`
        INSERT INTO "stock_ledger"
          ("id","txId","productId","pluHistorico","branchId","type","direction",
           "quantity","unit","effectiveAt","operationId","userId","idempotencyKey",
           "balanceAfterSeq","reason","notes","sourceSystem","createdAt")
        VALUES (${movId}, txid_current(), ${pid}, ${l.plu}, ${o.branchId},
                ${l.tipo}::"StockMovementType", ${l.direccion}::"StockDirection",
                ${l.cantidad}::numeric, ${l.unidad}::"StockUnit",
                ${o.leido.occurredAt}, ${operacion.id}, ${o.usuarioId ?? null}, ${`caja:${o.sobre.clave}:${n}`},
                ${posterior.toFixed(3)}::numeric, ${razon}, ${JSON.stringify(traza)}, 'ventas-y-caja', now())`;
      if (s) {
        await tx.stockBalance.update({
          where: { id: s.id },
          data: {
            quantity: posterior.toFixed(3),
            lastLedgerId: movId,
            lastOperationId: operacion.id,
            version: { increment: 1 },
          },
        });
        saldos.set(pid, { ...s, id: s.id });
      } else {
        const creado = await tx.stockBalance.create({
          data: {
            productId: pid,
            branchId: o.branchId,
            quantity: posterior.toFixed(3),
            unit: l.unidad as StockUnit,
            lastLedgerId: movId,
            lastOperationId: operacion.id,
            openingSource: 'POSTERIOR_AL_CORTE',
          },
        });
        saldos.set(pid, creado);
      }
      l.estado = 'ASENTADA';
      l.ledgerId = movId;
    }
    await tx.stockOperation.update({
      where: { id: operacion.id },
      data: { result: { clave: o.sobre.clave, traza, lineas: o.lineas } as unknown as Prisma.InputJsonValue },
    });
  }

  const estado = estadoGeneral(o.lineas);
  const fila = o.existenteId
    ? await tx.stockCajaMovimiento.update({
        where: { id: o.existenteId },
        data: {
          lineas: o.lineas as unknown as Prisma.InputJsonValue,
          estado: 'RESUELTO',
          resolucion: 'ASENTADO',
          operationId,
        },
      })
    : await tx.stockCajaMovimiento.create({
        data: {
          ...datosFila,
          lineas: o.lineas as unknown as Prisma.InputJsonValue,
          estado,
          operationId,
          detalle:
            estado === 'INCLUIDO_EN_APERTURA'
              ? 'Ocurrió antes del corte: ya está contado en la apertura.'
              : estado === 'SIN_APERTURA'
                ? 'El artículo no tiene apertura en la sucursal: lo cubre su conteo.'
                : null,
        },
      });
  return {
    status: 200,
    cuerpo: {
      resultado: 'APLICADO',
      referencia: fila.id,
      aplicadoEn: fila.recibidoEn.toISOString(),
      estado: o.existenteId ? 'RESUELTO' : estado,
    },
  };
}

function releer(
  previo: { id: string; huella: string; estado: string; recibidoEn: Date; lineas: unknown },
  huella: string,
): RespuestaACaja {
  if (previo.huella !== huella) {
    return rechazo(
      409,
      false,
      'CONFLICTO_DE_CLAVE',
      'Esa clave ya llegó con otro contenido. No se escribió nada.',
    );
  }
  return {
    status: 200,
    cuerpo: {
      resultado: 'YA_APLICADO',
      referencia: previo.id,
      aplicadoEn: previo.recibidoEn.toISOString(),
      estado: previo.estado as EstadoDeMovimientoCaja,
      ...(previo.estado === 'PENDIENTE_SALDO' ? { pendienteDeSaldo: true } : {}),
    },
  };
}

/* ========================================================================== *
 * Pendientes de conciliación (sin saldo registrado): los decide una persona
 * ========================================================================== */

function exigirAjuste(user: AuthUser) {
  if (!hasPermission(user, PERMISSIONS.STOCKERP_AJUSTE)) {
    throw new ForbiddenError(
      `Tu usuario no tiene el permiso «${PERMISSIONS.STOCKERP_AJUSTE}». Resolver un pendiente cambia el libro o lo da por absorbido.`,
    );
  }
}

export interface PendienteDeCaja {
  id: string;
  clave: string;
  sucursal: string;
  ocurrido: string;
  motivo: string;
  venta: string | null;
  renglon: string | null;
  elaboracion: string | null;
  detalle: string | null;
  lineas: { plu: string; unidad: string; cantidad: string; direccion: string }[];
}

/** Los movimientos de la Caja pendientes por saldo insuficiente (las alertas de los propietarios). */
export async function pendientesDeCaja(user: AuthUser, branchId?: string): Promise<PendienteDeCaja[]> {
  if (!hasPermission(user, PERMISSIONS.STOCKERP_VER)) {
    throw new ForbiddenError(`Tu usuario no tiene el permiso «${PERMISSIONS.STOCKERP_VER}».`);
  }
  const filas = await prisma.stockCajaMovimiento.findMany({
    where: { estado: 'PENDIENTE_SALDO', ...(branchId ? { branchId } : {}) },
    orderBy: { occurredAt: 'asc' },
    take: 500,
  });
  const sucursales = new Map(
    (await prisma.branch.findMany({ select: { id: true, name: true } })).map((b) => [b.id, b.name]),
  );
  return filas.map((f) => ({
    id: f.id,
    clave: f.clave,
    sucursal: sucursales.get(f.branchId) ?? f.branchId,
    ocurrido: f.occurredAt.toISOString(),
    motivo: f.motivo,
    venta: f.saleId,
    renglon: f.renglonId ?? f.saleLineId,
    elaboracion: f.productionNumber,
    detalle: f.detalle,
    lineas: (f.lineas as unknown as LineaResuelta[]).map((l) => ({
      plu: l.plu,
      unidad: l.unidad,
      cantidad: l.cantidad,
      direccion: l.direccion,
    })),
  }));
}

/**
 * Déficit teórico por artículo en una sucursal: el saldo del libro menos lo que
 * la Caja vendió o consumió y todavía no se pudo asentar (más lo que devolvió).
 */
export async function deficitTeorico(
  branchId: string,
): Promise<Map<string, { pendienteSalida: Decimal; pendienteEntrada: Decimal }>> {
  const filas = await prisma.stockCajaMovimiento.findMany({
    where: { estado: 'PENDIENTE_SALDO', branchId },
    select: { lineas: true },
  });
  const r = new Map<string, { pendienteSalida: Decimal; pendienteEntrada: Decimal }>();
  for (const f of filas) {
    for (const l of f.lineas as unknown as LineaResuelta[]) {
      if (!l.productId || l.estado !== 'A_ASENTAR') continue;
      const x = r.get(l.productId) ?? { pendienteSalida: new Decimal(0), pendienteEntrada: new Decimal(0) };
      if (l.direccion === 'OUT') x.pendienteSalida = x.pendienteSalida.plus(l.cantidad);
      else x.pendienteEntrada = x.pendienteEntrada.plus(l.cantidad);
      r.set(l.productId, x);
    }
  }
  return r;
}

/**
 * Resolver un pendiente, siempre a mano y con motivo:
 *  - ASENTAR: ya hay saldo (entró mercadería o se corrigió); se escribe ahora, con
 *    la fecha original del hecho.
 *  - ABSORBIDO_EN_RECUENTO: un recuento ya reflejó esa salida; no se mueve el libro.
 */
export async function resolverPendienteDeCaja(
  user: AuthUser,
  input: { id: string; accion: 'ASENTAR' | 'ABSORBIDO_EN_RECUENTO'; motivo: string },
): Promise<{ estado: string }> {
  exigirAjuste(user);
  const motivo = input.motivo?.trim();
  if (!motivo || motivo.length < 5) throw new ValidationError('Escribí el motivo (al menos 5 caracteres).');
  const fila = await prisma.stockCajaMovimiento.findUnique({ where: { id: input.id } });
  if (!fila) throw new NotFoundError('No existe ese movimiento de la Caja.');
  if (fila.estado !== 'PENDIENTE_SALDO') throw new ValidationError('Ese movimiento ya no está pendiente.');

  if (input.accion === 'ABSORBIDO_EN_RECUENTO') {
    await prisma.$transaction(async (tx) => {
      await tx.stockCajaMovimiento.update({
        where: { id: fila.id },
        data: {
          estado: 'RESUELTO',
          resolucion: 'ABSORBIDO_EN_RECUENTO',
          motivoResolucion: motivo,
          resueltoPorId: user.id,
          resueltoEn: ahora(),
        },
      });
      await recordAudit(
        {
          userId: user.id,
          action: AUDIT_ACTIONS.STOCKERP_CAJA_RESUELTO,
          entity: 'StockCajaMovimiento',
          entityId: fila.id,
          before: { estado: fila.estado },
          after: { resolucion: 'ABSORBIDO_EN_RECUENTO' },
          reason: motivo,
        },
        tx,
      );
    });
    return { estado: 'RESUELTO' };
  }

  const leido: Lectura = {
    sucursal: '',
    occurredAt: fila.occurredAt,
    motivo: fila.motivo,
    saleId: fila.saleId,
    saleLineId: fila.saleLineId,
    renglonId: fila.renglonId,
    returnId: fila.returnId,
    productionId: fila.productionId,
    productionNumber: fila.productionNumber,
    destino: fila.destino,
    lineaDevolucion: null,
    lineas: [],
  };
  await prisma.$transaction(async (tx) => {
    await asentar(tx, {
      sobre: {
        contrato: CONTRATO_STOCK.nombre,
        version: CONTRATO_STOCK.version,
        ambiente: fila.ambiente,
        sintetico: false,
        clave: fila.clave,
        tipo: fila.tipo,
        emitidoEn: fila.recibidoEn.toISOString(),
        contenido: null,
      },
      huella: fila.huella,
      leido,
      branchId: fila.branchId,
      lineas: fila.lineas as unknown as LineaResuelta[],
      usuarioId: user.id,
      existenteId: fila.id,
    });
    await tx.stockCajaMovimiento.update({
      where: { id: fila.id },
      data: { motivoResolucion: motivo, resueltoPorId: user.id, resueltoEn: ahora() },
    });
    await recordAudit(
      {
        userId: user.id,
        action: AUDIT_ACTIONS.STOCKERP_CAJA_RESUELTO,
        entity: 'StockCajaMovimiento',
        entityId: fila.id,
        before: { estado: fila.estado },
        after: { resolucion: 'ASENTADO' },
        reason: motivo,
      },
      tx,
    );
  });
  return { estado: 'RESUELTO' };
}

/** Trazabilidad: los movimientos de la Caja de una venta (y lo que se hizo con cada uno). */
export async function movimientosDeUnaVenta(user: AuthUser, saleId: string) {
  if (!hasPermission(user, PERMISSIONS.STOCKERP_MOVIMIENTOS_VER)) {
    throw new ForbiddenError(`Tu usuario no tiene el permiso «${PERMISSIONS.STOCKERP_MOVIMIENTOS_VER}».`);
  }
  return prisma.stockCajaMovimiento.findMany({ where: { saleId }, orderBy: { recibidoEn: 'asc' } });
}
