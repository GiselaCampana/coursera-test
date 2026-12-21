import 'server-only';
import { Prisma } from '@prisma/client';
import { Decimal } from '@/lib/money';
import { prisma } from '@/lib/db';
import { AUDIT_ACTIONS, recordAudit } from '@/lib/services/audit';
import {
  verificarSobre,
  type MovimientoDeVenta,
  type SobreRecibido,
} from '@/lib/services/ventas/contrato-stock';
import { controlDelArticulo } from './stock-erp-control';
import { asentarMovimientoDeVenta, type RespuestaDeStock } from '@/lib/services/stock-erp-ventas';

/**
 * **Los otros dos hechos de la Caja: la elaboración y la resolución de una devolución en revisión.**
 *
 * La puerta de las ventas (`stock-erp-ventas.ts`) asienta lo que mueve un solo artículo. La Caja
 * manda además:
 *
 *  - `STOCK_TRANSFORMACION`: una orden de elaboración, con lo que se usó de cada insumo y lo que se
 *    obtuvo de cada producto (cada uno con su peso real). Es **una** operación: resta los insumos y
 *    suma los productos juntos, o no asienta nada. Su anulación (`PRODUCTION_CANCEL`) la invierte.
 *  - `STOCK_DESTINO`: una devolución que volvió «a revisar» y después se declaró vendible (entra al
 *    saldo como una devolución) o merma (no entra). No trae el PLU: se lo toma de la devolución
 *    original, que ya está en `stock_sale_event`.
 *
 * Mismas reglas que una venta: el PLU es el de Caja y sólo con vínculo confirmado; el artículo
 * tiene que estar activo en la sucursal; la unidad, la de existencia; lo anterior al corte ya está
 * en el conteo inicial (sin efecto); con apertura real hace falta el interruptor; y nada sale sin
 * saldo: **espera**, visible en la bandeja, y la Caja lo reintenta hasta que entra.
 */

export const TIPOS_DE_CAJA = ['STOCK_TRANSFORMACION', 'STOCK_DESTINO'] as const;

export interface LineaDeTransformacion {
  product_plu: string;
  unit: 'KG' | 'UNIT';
  quantity: string;
}

export interface TransformacionDeCaja {
  branch_code: string;
  occurred_at: string;
  production_id: string;
  production_number?: string;
  reason: 'PRODUCTION' | 'PRODUCTION_CANCEL';
  inputs: LineaDeTransformacion[];
  outputs: LineaDeTransformacion[];
  idempotency_key: string;
}

export interface CambioDeDestinoDeCaja {
  branch_code: string;
  return_id: string;
  line: string;
  from: 'REVISION';
  to: 'VENDIBLE' | 'MERMA';
  quantity: string;
  occurred_at: string;
  idempotency_key: string;
}

export type VerificacionDeCaja =
  | ({ ok: true; clase: 'MOVIMIENTO' } & Extract<ReturnType<typeof verificarSobre>, { ok: true }>)
  | {
      ok: true;
      clase: 'TRANSFORMACION';
      sobre: SobreRecibido;
      transformacion: TransformacionDeCaja;
    }
  | {
      ok: true;
      clase: 'DESTINO';
      sobre: SobreRecibido;
      destino: CambioDeDestinoDeCaja;
    }
  | Extract<ReturnType<typeof verificarSobre>, { ok: false }>;

const CANTIDAD = /^\d+\.\d{3}$/;
const PLU = /^\d{1,5}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function fechaValida(x: unknown): x is string {
  return typeof x === 'string' && !Number.isNaN(Date.parse(x));
}

function lineaValida(x: unknown): x is LineaDeTransformacion {
  if (typeof x !== 'object' || x === null) return false;
  const l = x as Record<string, unknown>;
  return (
    typeof l.product_plu === 'string' &&
    PLU.test(l.product_plu) &&
    (l.unit === 'KG' || l.unit === 'UNIT') &&
    typeof l.quantity === 'string' &&
    CANTIDAD.test(l.quantity) &&
    new Decimal(l.quantity).gt(0)
  );
}

/**
 * Verifica un sobre de la Caja de cualquiera de los cuatro tipos. La firma, el contrato y el
 * ambiente los verifica siempre `verificarSobre` (y en ese orden): sólo cuando lo único que no
 * reconoció es el tipo, y el tipo es uno de los dos de acá, se lee el contenido.
 */
export function verificarSobreDeCaja(
  cuerpo: unknown,
  opciones: { secreto: string; ambiente: string },
): VerificacionDeCaja {
  const v = verificarSobre(cuerpo, opciones);
  if (v.ok) return { ...v, clase: 'MOVIMIENTO' };
  if (v.codigo !== 'TIPO_NO_SOPORTADO') return v;
  const sobre = (cuerpo as { sobre: SobreRecibido }).sobre;
  const c = sobre.contenido as Record<string, unknown> | null;
  const invalido = (mensaje: string) => ({
    ok: false as const,
    codigo: 'CONTENIDO_INVALIDO' as const,
    mensaje,
  });
  if (typeof c !== 'object' || c === null) return invalido('El sobre no trae contenido.');

  if (sobre.tipo === 'STOCK_TRANSFORMACION') {
    const entradas = c.inputs;
    const salidas = c.outputs;
    if (
      typeof c.branch_code !== 'string' ||
      !fechaValida(c.occurred_at) ||
      typeof c.production_id !== 'string' ||
      !UUID.test(c.production_id) ||
      (c.reason !== 'PRODUCTION' && c.reason !== 'PRODUCTION_CANCEL') ||
      !Array.isArray(entradas) ||
      !Array.isArray(salidas) ||
      typeof c.idempotency_key !== 'string' ||
      c.idempotency_key !== sobre.clave
    ) {
      return invalido('La elaboración no tiene la forma del contrato.');
    }
    if (entradas.length + salidas.length === 0) return invalido('La elaboración no tiene líneas.');
    if (![...entradas, ...salidas].every(lineaValida)) {
      return invalido('Alguna línea de la elaboración no tiene PLU, unidad o cantidad válidos.');
    }
    return {
      ok: true,
      clase: 'TRANSFORMACION',
      sobre,
      transformacion: c as unknown as TransformacionDeCaja,
    };
  }
  if (sobre.tipo === 'STOCK_DESTINO') {
    if (
      typeof c.branch_code !== 'string' ||
      typeof c.return_id !== 'string' ||
      typeof c.line !== 'string' ||
      c.from !== 'REVISION' ||
      (c.to !== 'VENDIBLE' && c.to !== 'MERMA') ||
      typeof c.quantity !== 'string' ||
      !CANTIDAD.test(c.quantity) ||
      !fechaValida(c.occurred_at) ||
      typeof c.idempotency_key !== 'string' ||
      c.idempotency_key !== sobre.clave
    ) {
      return invalido('El cambio de destino no tiene la forma del contrato.');
    }
    return {
      ok: true,
      clase: 'DESTINO',
      sobre,
      destino: c as unknown as CambioDeDestinoDeCaja,
    };
  }
  return v;
}

/* ========================================================================== *
 * La resolución de una devolución que quedó en revisión
 * ========================================================================== */

/**
 * Una devolución que volvió a revisar no sumó (quedó SIN_EFECTO). Si después se declara vendible,
 * entra ahora, por el mismo camino que una devolución; si se declara merma, queda registrada sin
 * efecto. El artículo, la unidad **y la cantidad** son los de cada movimiento original: en un combo,
 * la cantidad de la línea son combos y la del movimiento es la del componente.
 *
 * `line` es `renglón:componente`, donde el componente es el identificador del artículo del combo
 * (vacío si no es un combo o si el combo se devolvió entero). La entrada original de la Caja tiene
 * la clave `devolución:renglón:artículo`. Un combo devuelto entero resuelve todos sus componentes
 * a la vez, cada uno con su propia clave derivada (idempotente si se reintenta a mitad de camino).
 */
export async function asentarCambioDeDestino(
  sobre: SobreRecibido,
  d: CambioDeDestinoDeCaja,
): Promise<RespuestaDeStock> {
  const [renglon = '', componente = ''] = d.line.split(':');
  /*
   * El propio cambio de destino, una vez asentado, también queda en `stock_sale_event` (con el
   * tipo del sobre STOCK_DESTINO): se excluye, para que un reenvío no lo cuente como original.
   */
  const originales = await prisma.stockSaleEvent.findMany({
    where: {
      returnId: d.return_id,
      saleLineId: renglon,
      eventType: 'STOCK_IN',
      ...(componente ? { idempotencyKey: `${d.return_id}:${renglon}:${componente}` } : {}),
      NOT: { sobre: { path: ['tipo'], equals: 'STOCK_DESTINO' } },
    },
    orderBy: { idempotencyKey: 'asc' },
  });
  if (originales.length === 0) {
    /* La devolución original todavía no llegó (el orden de llegada no está garantizado). */
    return {
      resultado: 'RECHAZO_TEMPORAL',
      codigo: 'DEVOLUCION_NO_RECIBIDA',
      mensaje:
        'Todavía no llegó la devolución original de esta línea. Cuando llegue, el reintento la ' +
        'resuelve solo.',
    };
  }
  let primera: RespuestaDeStock | null = null;
  for (const o of originales) {
    const clave =
      originales.length === 1 ? d.idempotency_key : `${d.idempotency_key}:${o.pluRecibido}`;
    const movimiento: MovimientoDeVenta = {
      product_plu: o.pluRecibido,
      ...(o.ventasArticuloId ? { articulo_id: o.ventasArticuloId } : {}),
      branch_code: d.branch_code,
      direction: 'IN',
      unit: o.unit,
      quantity: new Decimal(o.quantity.toString()).toFixed(3),
      occurred_at: d.occurred_at,
      sale_id: o.saleId,
      ...(o.saleLineId ? { sale_line_id: o.saleLineId } : {}),
      reason: 'RETURN',
      idempotency_key: clave,
      return_id: d.return_id,
      destination: d.to,
      condition: 'REVISADO',
    };
    const r = await asentarMovimientoDeVenta({
      sobre: { ...sobre, clave },
      tipo: 'STOCK_IN',
      movimiento,
    });
    // Si un componente espera, se contesta la espera: el reintento completa lo que falta.
    if (r.resultado === 'RECHAZO_TEMPORAL' || r.resultado === 'RECHAZO_DEFINITIVO') return r;
    primera ??= r;
  }
  return primera!;
}

/* ========================================================================== *
 * La elaboración
 * ========================================================================== */

type Espera =
  | 'CONTEO_EN_CURSO'
  | 'SUCURSAL_DESCONOCIDA'
  | 'ARTICULO_SIN_VINCULAR'
  | 'ARTICULO_SIN_ACTIVAR'
  | 'UNIDAD_DISTINTA'
  | 'VENTAS_NO_HABILITADAS'
  | 'SALDO_INSUFICIENTE';

/**
 * Asienta una elaboración entera o la deja esperando con su motivo. Todo adentro de una
 * transacción: la fila, la operación, los asientos y los saldos se escriben juntos o nada.
 */
export async function asentarTransformacion(
  sobre: SobreRecibido,
  t: TransformacionDeCaja,
): Promise<RespuestaDeStock> {
  const cancela = t.reason === 'PRODUCTION_CANCEL';
  // En una anulación lo que había entrado sale y lo que había salido vuelve.
  let salen = cancela ? t.outputs : t.inputs;
  let entran = cancela ? t.inputs : t.outputs;
  const plus = [...new Set([...salen, ...entran].map((l) => l.product_plu))].sort();

  return prisma.$transaction(async (tx) => {
    // Los mismos cerrojos que una venta (por artículo y sucursal), en orden, para no trabarse.
    for (const plu of plus) {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`venta:${t.branch_code}:${plu}`}, 0))`;
    }
    const previo = await tx.stockProductionEvent.findUnique({
      where: { idempotencyKey: t.idempotency_key },
    });
    if (previo && (previo.estado === 'APLICADO' || previo.estado === 'SIN_EFECTO')) {
      await tx.stockProductionEvent.update({
        where: { id: previo.id },
        data: { intentos: { increment: 1 } },
      });
      return {
        resultado: 'YA_APLICADO' as const,
        acuse: {
          referencia: previo.id,
          aplicadoEn: previo.updatedAt.toISOString(),
        },
      };
    }
    const base = {
      idempotencyKey: t.idempotency_key,
      contract: sobre.contrato,
      contractVersion: sobre.version,
      ambiente: sobre.ambiente,
      sintetico: sobre.sintetico,
      productionId: t.production_id,
      productionNumber: t.production_number ?? null,
      reason: t.reason,
      branchCode: t.branch_code,
      occurredAt: new Date(t.occurred_at),
      inputs: t.inputs as unknown as Prisma.InputJsonValue,
      outputs: t.outputs as unknown as Prisma.InputJsonValue,
      sobre: sobre as unknown as Prisma.InputJsonValue,
    };
    const guardar = async (datos: Partial<Prisma.StockProductionEventUncheckedCreateInput>) =>
      previo
        ? tx.stockProductionEvent.update({
            where: { id: previo.id },
            data: { ...datos, intentos: { increment: 1 } },
          })
        : tx.stockProductionEvent.create({
            data: {
              ...base,
              ...datos,
            } as Prisma.StockProductionEventUncheckedCreateInput,
          });
    const esperar = async (motivo: Espera, detalle: string, branchId?: string) => {
      await guardar({
        estado: 'EN_ESPERA',
        motivo: `${motivo}: ${detalle}`,
        branchId: branchId ?? null,
      });
      return {
        resultado: 'RECHAZO_TEMPORAL' as const,
        codigo: motivo,
        mensaje: detalle,
      };
    };

    /*
     * Una anulación deshace lo que la elaboración asentó. Si la elaboración original todavía no
     * llegó, la anulación espera; si llegó pero quedó esperando (nunca movió el libro), las dos
     * quedan sin efecto: no hay nada que deshacer y la original ya no debe asentarse.
     */
    let movidosPorLaOriginal: Set<string> | null = null;
    if (cancela) {
      const original = await tx.stockProductionEvent.findFirst({
        where: { productionId: t.production_id, reason: 'PRODUCTION' },
      });
      if (!original) {
        return {
          resultado: 'RECHAZO_TEMPORAL' as const,
          codigo: 'ELABORACION_NO_RECIBIDA',
          mensaje:
            'Todavía no llegó la elaboración que se anula. Cuando llegue, el reintento la resuelve.',
        };
      }
      if (original.estado !== 'APLICADO') {
        /*
         * 22/12/2026: una anulación PARCIAL (unidades no vendidas de una
         * elaboración anticipada) no deja sin efecto la elaboración entera: espera
         * a que la original se asiente y después devuelve sólo su parte.
         */
        const total =
          mismasLineas(original.inputs, t.inputs) && mismasLineas(original.outputs, t.outputs);
        if (original.estado === 'EN_ESPERA' && !total) {
          return {
            resultado: 'RECHAZO_TEMPORAL' as const,
            codigo: 'ELABORACION_NO_RECIBIDA',
            mensaje:
              'La elaboración que se anula en parte todavía no se asentó. Cuando se asiente, el reintento la resuelve.',
          };
        }
        if (original.estado === 'EN_ESPERA') {
          await tx.stockProductionEvent.update({
            where: { id: original.id },
            data: {
              estado: 'SIN_EFECTO',
              motivo: 'ANULADA_ANTES_DE_ASENTAR: se anuló en Caja antes de que entrara al libro.',
            },
          });
        }
        const fila = await guardar({
          estado: 'SIN_EFECTO',
          motivo: 'ANULADA_ANTES_DE_ASENTAR: la elaboración anulada nunca movió el libro.',
          branchId: original.branchId,
        });
        return {
          resultado: 'APLICADO' as const,
          acuse: {
            referencia: fila.id,
            aplicadoEn: fila.updatedAt.toISOString(),
          },
        };
      }
      /* Sólo vuelve lo que la original movió de verdad (stock progresivo). */
      const asientos = original.operationId
        ? await tx.stockLedger.findMany({
            where: { operationId: original.operationId },
            select: { productId: true },
          })
        : [];
      movidosPorLaOriginal = new Set(asientos.map((a) => a.productId));
    }

    const sucursal = await tx.branch.findFirst({
      where: { stockKey: t.branch_code },
    });
    if (!sucursal)
      return esperar('SUCURSAL_DESCONOCIDA', `Sucursal «${t.branch_code}» sin correspondencia.`);

    // Cada artículo: vínculo confirmado con el PLU de Caja, activo en la sucursal y misma unidad.
    const articulos = new Map<string, { id: string; internalCode: string; unidad: string }>();
    for (const plu of plus) {
      const a = await tx.product.findFirst({
        where: { ventasPlu: Number(plu), ventasVinculo: 'VINCULADO' },
        include: { stockConfig: true },
      });
      if (!a)
        return esperar('ARTICULO_SIN_VINCULAR', `PLU ${plu} sin vínculo confirmado.`, sucursal.id);
      const unidad = a.stockConfig?.stockUnit ?? null;
      const lineas = [...salen, ...entran].filter((l) => l.product_plu === plu);
      if (!unidad || lineas.some((l) => l.unit !== unidad)) {
        return esperar(
          'UNIDAD_DISTINTA',
          `PLU ${plu}: la caja informó ${lineas[0]?.unit} y la unidad de existencia es ${unidad ?? 'ninguna'}.`,
          sucursal.id,
        );
      }
      articulos.set(plu, { id: a.id, internalCode: a.internalCode, unidad });
    }

    /*
     * El control de cada artículo en la sucursal (22/12/2026: stock progresivo).
     * Sólo mueve el libro lo de los artículos controlados y posterior a su pesaje.
     * Lo de un artículo sin control, o anterior a su pesaje, queda registrado en
     * la fila del evento y no se cuenta dos veces. Si alguno está pesado y sin
     * confirmar, la elaboración entera espera.
     */
    const ocurrio = new Date(t.occurred_at);
    const noMueven: string[] = [];
    let algunaReal = false;
    for (const [plu, a] of [...articulos]) {
      if (movidosPorLaOriginal) {
        /*
         * Una anulación sigue a la original artículo por artículo: lo que la
         * original no movió (sin control, anterior al pesaje) tampoco vuelve,
         * aunque hoy el artículo ya esté controlado.
         */
        if (!movidosPorLaOriginal.has(a.id)) {
          noMueven.push(`PLU ${plu} no lo movió la elaboración original`);
          articulos.delete(plu);
          continue;
        }
        const c = await controlDelArticulo(tx, a.id, sucursal.id);
        if (c.estado === 'CONTROLADO' && !c.ficticia) algunaReal = true;
        continue;
      }
      const c = await controlDelArticulo(tx, a.id, sucursal.id);
      if (c.estado === 'EN_CONTEO') {
        return esperar(
          'CONTEO_EN_CURSO',
          `PLU ${plu} está pesado y su alta sin confirmar.`,
          sucursal.id,
        );
      }
      if (c.estado === 'SIN_CONTROL') {
        noMueven.push(`PLU ${plu} sin control`);
        articulos.delete(plu);
      } else if (ocurrio <= c.cutoffAt) {
        noMueven.push(`PLU ${plu} anterior a su pesaje`);
        articulos.delete(plu);
      } else if (!c.ficticia) {
        algunaReal = true;
      }
    }
    salen = salen.filter((l) => articulos.has(l.product_plu));
    entran = entran.filter((l) => articulos.has(l.product_plu));
    if (salen.length + entran.length === 0) {
      const fila = await guardar({
        estado: 'SIN_EFECTO',
        motivo: `SIN_CONTROL: ninguna línea mueve el libro (${noMueven.join('; ')}).`,
        branchId: sucursal.id,
      });
      return {
        resultado: 'APLICADO' as const,
        acuse: {
          referencia: fila.id,
          aplicadoEn: fila.updatedAt.toISOString(),
        },
      };
    }
    if (algunaReal) {
      const s = await tx.stockModuleSetting.findFirst();
      if (s?.realSalesEnabled !== true) {
        return esperar(
          'VENTAS_NO_HABILITADAS',
          'El interruptor de ventas reales está apagado.',
          sucursal.id,
        );
      }
    }

    // Saldos: lo que sale primero no puede dejar ninguno en negativo.
    const saldos = new Map<string, { id: string | null; antes: Decimal; ahora: Decimal }>();
    for (const [plu, a] of articulos) {
      const s = await tx.stockBalance.findUnique({
        where: {
          productId_branchId: { productId: a.id, branchId: sucursal.id },
        },
      });
      const antes = new Decimal(s?.quantity?.toString() ?? '0');
      saldos.set(plu, { id: s?.id ?? null, antes, ahora: antes });
    }
    for (const l of salen) {
      const s = saldos.get(l.product_plu)!;
      s.ahora = s.ahora.minus(l.quantity);
    }
    const faltan = [...saldos.entries()].filter(([, s]) => s.ahora.lt(0));
    if (faltan.length > 0) {
      return esperar(
        'SALDO_INSUFICIENTE',
        faltan
          .map(
            ([plu, s]) =>
              `PLU ${plu}: saldo ${s.antes.toString()}, faltan ${s.ahora.negated().toString()}`,
          )
          .join('; '),
        sucursal.id,
      );
    }
    for (const l of entran) {
      const s = saldos.get(l.product_plu)!;
      s.ahora = s.ahora.plus(l.quantity);
    }

    const operacion = await tx.stockOperation.create({
      data: {
        operationKey: `elaboracion:${t.idempotency_key}`,
        kind: 'ELABORACION',
        hashVersion: 1,
        contentHash: t.idempotency_key,
        branchId: sucursal.id,
        receivedAt: ocurrio,
        movementCount: salen.length + entran.length,
      },
    });
    // Asientos en orden (salidas y después entradas), con el saldo corrido de cada artículo.
    const corrido = new Map([...saldos.entries()].map(([plu, s]) => [plu, s.antes]));
    let n = 0;
    const ultimo = new Map<string, string>();
    const asentar = async (l: LineaDeTransformacion, direccion: 'OUT' | 'IN') => {
      const a = articulos.get(l.product_plu)!;
      const despues =
        direccion === 'OUT'
          ? corrido.get(l.product_plu)!.minus(l.quantity)
          : corrido.get(l.product_plu)!.plus(l.quantity);
      corrido.set(l.product_plu, despues);
      n += 1;
      const id = `${operacion.id}-${n}`;
      await tx.$executeRaw`
        INSERT INTO "stock_ledger"
          ("id","txId","productId","pluHistorico","branchId","type","direction",
           "quantity","unit","effectiveAt","operationId","userId","idempotencyKey",
           "balanceAfterSeq","reason","sourceSystem","createdAt")
        VALUES (${id}, txid_current(), ${a.id}, ${a.internalCode}, ${sucursal.id},
                ${direccion === 'OUT' ? 'PRODUCTION_OUT' : 'PRODUCTION_IN'}::"StockMovementType",
                ${direccion}::"StockDirection", ${l.quantity}::numeric, ${l.unit}::"StockUnit",
                ${ocurrio}, ${operacion.id}, NULL, ${`elaboracion:${t.idempotency_key}:${n}`},
                ${despues.toString()}::numeric,
                ${`${cancela ? 'Anulación de la elaboración' : 'Elaboración'} ${t.production_number ?? t.production_id} (Ventas y Caja)`},
                'ventas-y-caja', now())`;
      ultimo.set(l.product_plu, id);
    };
    for (const l of salen) await asentar(l, 'OUT');
    for (const l of entran) await asentar(l, 'IN');
    for (const [plu, s] of saldos) {
      const a = articulos.get(plu)!;
      if (s.id) {
        await tx.stockBalance.update({
          where: { id: s.id },
          data: {
            quantity: s.ahora.toString(),
            lastLedgerId: ultimo.get(plu)!,
            lastOperationId: operacion.id,
            version: { increment: 1 },
          },
        });
      } else {
        await tx.stockBalance.create({
          data: {
            productId: a.id,
            branchId: sucursal.id,
            quantity: s.ahora.toString(),
            unit: a.unidad as 'KG' | 'UNIT',
            lastLedgerId: ultimo.get(plu)!,
            lastOperationId: operacion.id,
            openingSource: 'POSTERIOR_AL_CORTE',
          },
        });
      }
    }
    const fila = await guardar({
      estado: 'APLICADO',
      motivo: null,
      operationId: operacion.id,
      branchId: sucursal.id,
    });
    await tx.stockOperation.update({
      where: { id: operacion.id },
      data: {
        result: {
          eventoId: fila.id,
          elaboracion: t.production_id,
          numero: t.production_number ?? null,
          anulacion: cancela,
          saldos: Object.fromEntries(
            [...saldos.entries()].map(([plu, s]) => [
              plu,
              { antes: s.antes.toString(), despues: s.ahora.toString() },
            ]),
          ),
        },
      },
    });
    await recordAudit(
      {
        userId: null,
        action: AUDIT_ACTIONS.STOCKERP_ELABORACION_ASENTADA,
        entity: 'StockProductionEvent',
        entityId: fila.id,
        after: {
          elaboracion: t.production_id,
          numero: t.production_number ?? null,
          anulacion: cancela,
          sucursal: sucursal.code,
          salen: salen.map((l) => `${l.product_plu} ${l.quantity} ${l.unit}`),
          entran: entran.map((l) => `${l.product_plu} ${l.quantity} ${l.unit}`),
        },
      },
      tx,
    );
    return {
      resultado: 'APLICADO' as const,
      acuse: { referencia: fila.id, aplicadoEn: fila.updatedAt.toISOString() },
    };
  });
}

/** Si dos listas de líneas dicen lo mismo (artículo, unidad y cantidad), sin importar el orden. */
function mismasLineas(a: unknown, b: LineaDeTransformacion[]): boolean {
  const clave = (l: { product_plu: string; unit: string; quantity: string }) =>
    `${l.product_plu}|${l.unit}|${new Decimal(l.quantity).toString()}`;
  const izquierda = (Array.isArray(a) ? (a as LineaDeTransformacion[]) : []).map(clave).sort();
  const derecha = b.map(clave).sort();
  return izquierda.length === derecha.length && izquierda.every((x, i) => x === derecha[i]);
}

/** Elaboraciones esperando, para la bandeja de Stock ERP. */
export async function elaboracionesEnEspera() {
  return prisma.stockProductionEvent.findMany({
    where: { estado: 'EN_ESPERA' },
    orderBy: { occurredAt: 'asc' },
    select: {
      id: true,
      productionNumber: true,
      branchCode: true,
      reason: true,
      motivo: true,
      intentos: true,
      occurredAt: true,
    },
  });
}
