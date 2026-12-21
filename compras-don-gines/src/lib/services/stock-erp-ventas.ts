import 'server-only';
import { prisma } from '@/lib/db';
import { controlDelArticulo } from './stock-erp-control';
import { Prisma } from '@prisma/client';
import { Decimal } from '@/lib/money';
import type { AuthUser } from '@/lib/auth/session';
import { hasPermission } from '@/lib/auth/session';
import { PERMISSIONS } from '@/lib/auth/permissions';
import { ForbiddenError, ValidationError } from '@/lib/errors';
import { AUDIT_ACTIONS, recordAudit } from '@/lib/services/audit';
import {
  sobreParaGuardar,
  type MovimientoDeVenta,
  type SobreRecibido,
  type TipoDeMovimiento,
} from '@/lib/services/ventas/contrato-stock';

/**
 * **Stock ERP, fase 9: las ventas descuentan del libro.**
 *
 * El módulo entero venía diciendo lo mismo en los comentarios de sus cuatro
 * interruptores: «mientras las ventas no descuenten no hay con qué verificar
 * nada contra la góndola». Un saldo que sólo sube no es un inventario; es una
 * cuenta que crece sola. Esto es lo que lo cierra.
 *
 * La caja es la que sabe qué se vendió, y es la única que lo sabe: no hay
 * ninguna otra manera de enterarse. Cada renglón de cada venta confirmada llega
 * como un sobre firmado del contrato `stock.movimientos` v1 y de acá sale, o no,
 * un asiento en el libro.
 *
 * **Las tres decisiones que definen este módulo.**
 *
 * 1. *Nada se pierde en silencio.* Cada sobre que llega escribe su fila, se
 *    aplique o no. Si falta algo de este lado —el artículo sin vincular, la
 *    sucursal sin apertura, el interruptor apagado, el saldo que no alcanza— el
 *    evento queda `EN_ESPERA` y la respuesta es un rechazo **temporal**. Ventas
 *    lo conserva pendiente y lo reintenta; cuando se carga lo que faltaba, el
 *    reintento lo aplica solo. Contestar «aplicado» y archivarlo sería lo
 *    cómodo y lo peor: Ventas dejaría de reintentar, la mercadería estaría
 *    vendida y el saldo quieto, y nadie se enteraría hasta el próximo recuento.
 *
 * 2. *No se inventa stock.* El saldo no puede quedar negativo —la base lo
 *    impide, y tiene razón—, así que una venta que no tiene de dónde salir no se
 *    fuerza: espera. Un saldo negativo diría que se vendió algo que el libro
 *    nunca registró como ingresado, que es una afirmación sobre la realidad que
 *    este sistema no puede hacer. Lo que falta es una apertura o una recepción, y
 *    la bandeja lo dice con nombre y apellido.
 *
 * 3. *El mismo hecho se asienta una sola vez.* La clave de idempotencia que
 *    manda Caja es la identidad del hecho. Un corte de red en el medio hace que
 *    el mismo renglón llegue dos veces, y la segunda contesta lo mismo que la
 *    primera sin tocar el libro. Es lo único que impide que una venta descuente
 *    dos kilos donde salió uno.
 *
 * Lo que este extremo **no** hace: convertir unidades. Si la caja vendió en
 * kilos y el artículo se maneja por unidad, el movimiento espera. Inventar la
 * equivalencia sería exactamente lo que el módulo se prohíbe desde la fase 2.
 */

/* ========================================================================== *
 * El interruptor de ventas reales
 * ========================================================================== */

export async function interruptorDeVentasReales(): Promise<{
  encendido: boolean;
  cambiadoPor: string | null;
  cambiadoEl: Date | null;
  motivo: string | null;
}> {
  const fila = await prisma.stockModuleSetting.findFirst({
    include: { salesChangedBy: { select: { name: true } } },
  });
  return {
    encendido: fila?.realSalesEnabled ?? false,
    cambiadoPor: fila?.salesChangedBy?.name ?? null,
    cambiadoEl: fila?.salesChangedAt ?? null,
    motivo: fila?.salesReason ?? null,
  };
}

export async function cambiarInterruptorDeVentas(
  user: AuthUser,
  input: { encender: boolean; motivo: string },
): Promise<void> {
  if (!hasPermission(user, PERMISSIONS.STOCKERP_MODULO_CONFIGURAR)) {
    await recordAudit({
      userId: user.id,
      action: AUDIT_ACTIONS.STOCKERP_INTENTO_RECHAZADO,
      entity: 'StockModuleSetting',
      after: {
        permisoQueFaltaba: PERMISSIONS.STOCKERP_MODULO_CONFIGURAR,
        detalle: input.encender ? 'encender ventas reales' : 'apagar ventas reales',
      },
    });
    throw new ForbiddenError(
      `Tu usuario no tiene el permiso «${PERMISSIONS.STOCKERP_MODULO_CONFIGURAR}». Se pide a un administrador desde Configuración → Roles.`,
    );
  }
  if (!input.motivo?.trim()) {
    throw new ValidationError(
      'Cambiar el interruptor exige escribir por qué. Queda en la auditoría.',
    );
  }
  const antes = await prisma.stockModuleSetting.findFirst();
  const fila = await prisma.stockModuleSetting.upsert({
    where: { unica: true },
    create: {
      unica: true,
      realSalesEnabled: input.encender,
      salesChangedById: user.id,
      salesChangedAt: new Date(),
      salesReason: input.motivo.trim(),
    },
    update: {
      realSalesEnabled: input.encender,
      salesChangedById: user.id,
      salesChangedAt: new Date(),
      salesReason: input.motivo.trim(),
    },
  });
  await recordAudit({
    userId: user.id,
    action: AUDIT_ACTIONS.STOCKERP_VENTAS_INTERRUPTOR,
    entity: 'StockModuleSetting',
    entityId: fila.id,
    before: { realSalesEnabled: antes?.realSalesEnabled ?? false },
    after: { realSalesEnabled: input.encender, motivo: input.motivo.trim() },
  });
}

/* ========================================================================== *
 * Recibir un movimiento de venta
 * ========================================================================== */

/** La respuesta que espera Ventas, tal cual la define su `RespuestaReceptor`. */
export type RespuestaDeStock =
  | {
      resultado: 'APLICADO' | 'YA_APLICADO';
      acuse: { referencia: string; aplicadoEn: string; saldoNegativo?: boolean };
    }
  | { resultado: 'RECHAZO_TEMPORAL' | 'RECHAZO_DEFINITIVO'; codigo: string; mensaje: string };

/** Por qué un movimiento queda esperando. Todos se destraban cargando algo. */
export type MotivoDeEspera =
  | 'SUCURSAL_DESCONOCIDA'
  | 'ARTICULO_SIN_VINCULAR'
  | 'ARTICULO_SIN_ACTIVAR'
  | 'CONTEO_EN_CURSO'
  | 'MOVIMIENTO_ORIGINAL_NO_RECIBIDO'
  | 'UNIDAD_DISTINTA'
  | 'VENTAS_NO_HABILITADAS'
  | 'SALDO_INSUFICIENTE';

const MENSAJES: Record<MotivoDeEspera, string> = {
  SUCURSAL_DESCONOCIDA:
    'No hay ninguna sucursal de Compras con ese código de Control de Stock. No se adivina por ' +
    'parecido de nombre: cargá el código en la sucursal y el movimiento entra solo.',
  ARTICULO_SIN_VINCULAR:
    'El artículo no está vinculado al maestro de Ventas, o su vínculo todavía no se confirmó. ' +
    'Sin vínculo no se sabe de qué artículo de Compras se trata.',
  ARTICULO_SIN_ACTIVAR:
    'El artículo no está activo en esa sucursal: no se contó en la apertura. Un artículo sin ' +
    'contar no está en cero, está sin contar, y descontarle una venta inventaría el saldo.',
  MOVIMIENTO_ORIGINAL_NO_RECIBIDO:
    'Es la anulación de una salida de mercadería que todavía no llegó. Cuando llegue la ' +
    'salida, el reintento resuelve las dos juntas.',
  CONTEO_EN_CURSO:
    'El artículo se pesó en esa sucursal y el alta de control todavía no se confirmó. Lo que ' +
    'pasó después del pesaje espera y se aplica al confirmar; lo anterior ya está en el peso.',
  UNIDAD_DISTINTA:
    'La caja informó una unidad distinta de la unidad de existencia del artículo. No se ' +
    'convierte: la equivalencia la aprueba una persona, artículo por artículo.',
  VENTAS_NO_HABILITADAS:
    'El interruptor de ventas reales de Stock ERP está apagado. Se enciende en Stock ERP → ' +
    'Interruptores del módulo, y recién después se activa la conexión del lado de Ventas.',
  SALDO_INSUFICIENTE:
    'El saldo del artículo en esa sucursal no alcanza para descontar la venta. Falta cargar una ' +
    'recepción o revisar la apertura: el libro no puede quedar en negativo, porque eso diría que ' +
    'se vendió algo que nunca ingresó.',
};

/** Lo que el servicio necesita saber de un sobre ya verificado. */
export interface MovimientoVerificado {
  sobre: SobreRecibido;
  tipo: TipoDeMovimiento;
  movimiento: MovimientoDeVenta;
}

/**
 * Asienta un movimiento de venta, o lo deja esperando con su motivo.
 *
 * Todo adentro de una transacción: la fila del evento, la operación, el asiento
 * y el saldo se escriben juntos o no se escribe nada. Si se escribieran por
 * separado, un corte entre el asiento y la fila dejaría un descuento del que
 * nadie podría decir de qué venta salió.
 */
export async function asentarMovimientoDeVenta(
  entrada: MovimientoVerificado,
): Promise<RespuestaDeStock> {
  const { sobre, tipo, movimiento: m } = entrada;

  return prisma.$transaction(async (tx) => {
    /*
     * Un solo movimiento de este artículo y esta sucursal a la vez.
     *
     * Dos cajas de la misma sucursal venden el mismo artículo en el mismo
     * segundo, y las dos leen el saldo, le restan y lo escriben: el segundo pisa
     * al primero y el libro queda con una venta de menos. El cerrojo es por
     * artículo y sucursal —no por sucursal— para que dos cajas que venden cosas
     * distintas no se esperen entre sí.
     */
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`venta:${m.branch_code}:${m.product_plu}`}, 0))`;

    const previo = await tx.stockSaleEvent.findUnique({
      where: { idempotencyKey: m.idempotency_key },
    });

    /* Ya se resolvió: se contesta lo mismo y no se toca el libro. */
    if (previo && (previo.estado === 'APLICADO' || previo.estado === 'SIN_EFECTO')) {
      await tx.stockSaleEvent.update({
        where: { id: previo.id },
        data: { intentos: { increment: 1 } },
      });
      return {
        resultado: 'YA_APLICADO' as const,
        acuse: {
          referencia: previo.id,
          aplicadoEn: (previo.updatedAt ?? previo.receivedAt).toISOString(),
        },
      };
    }

    const base = {
      idempotencyKey: m.idempotency_key,
      contract: sobre.contrato,
      contractVersion: sobre.version,
      eventType: tipo,
      ambiente: sobre.ambiente,
      sintetico: sobre.sintetico,
      saleId: m.sale_id,
      saleLineId: m.sale_line_id ?? null,
      returnId: m.return_id ?? null,
      branchCode: m.branch_code,
      pluRecibido: m.product_plu,
      ventasArticuloId: m.articulo_id ?? null,
      direction: m.direction,
      unit: m.unit,
      quantity: m.quantity,
      reason: m.reason,
      occurredAt: new Date(m.occurred_at),
      sobre: sobreParaGuardar(sobre) as Prisma.InputJsonValue,
    };

    /** Deja la fila en su estado y devuelve la respuesta que corresponde. */
    const guardar = async (
      datos: Partial<Prisma.StockSaleEventUncheckedCreateInput>,
    ): Promise<{ id: string; updatedAt: Date }> => {
      if (previo) {
        return tx.stockSaleEvent.update({
          where: { id: previo.id },
          data: { ...datos, intentos: { increment: 1 } },
          select: { id: true, updatedAt: true },
        });
      }
      return tx.stockSaleEvent.create({
        data: { ...base, ...datos } as Prisma.StockSaleEventUncheckedCreateInput,
        select: { id: true, updatedAt: true },
      });
    };

    /**
     * Deja el evento esperando y contesta un rechazo **temporal**.
     *
     * `extra` lleva lo que se haya podido resolver hasta ese punto —la sucursal,
     * el artículo—. Vale la pena guardarlo aunque el evento no se aplique: una
     * fila que dice a qué artículo de qué sucursal quiso ir se puede agrupar y
     * accionar; una que sólo tiene el PLU crudo, no.
     */
    const esperar = async (
      motivo: MotivoDeEspera,
      extra: Partial<Prisma.StockSaleEventUncheckedCreateInput> = {},
      detalle?: string,
    ): Promise<RespuestaDeStock> => {
      const texto = detalle ? `${MENSAJES[motivo]} ${detalle}` : MENSAJES[motivo];
      await guardar({ ...extra, estado: 'EN_ESPERA', motivo: `${motivo}: ${texto}` });
      return { resultado: 'RECHAZO_TEMPORAL', codigo: motivo, mensaje: MENSAJES[motivo] };
    };

    /**
     * Deja el evento sin efecto y contesta «aplicado».
     *
     * No es una espera disfrazada: es una decisión definitiva, y contestarla
     * como tal es lo correcto. Ventas deja de reintentar porque no hay nada que
     * reintentar; la fila queda acá diciendo qué llegó y por qué no sumó.
     */
    const sinEfecto = async (
      codigo: string,
      motivo: string,
      extra: Partial<Prisma.StockSaleEventUncheckedCreateInput> = {},
    ): Promise<RespuestaDeStock> => {
      const fila = await guardar({ ...extra, estado: 'SIN_EFECTO', motivo: `${codigo}: ${motivo}` });
      return {
        resultado: 'APLICADO',
        acuse: { referencia: fila.id, aplicadoEn: fila.updatedAt.toISOString() },
      };
    };

    /* 1. La sucursal, por el código con el que la conoce Control de Stock. */
    const sucursal = await tx.branch.findFirst({ where: { stockKey: m.branch_code } });
    if (!sucursal) return esperar('SUCURSAL_DESCONOCIDA');

    /*
     * 2. El artículo.
     *
     * Por el identificador estable si viajó, y por el PLU si no. Nunca por el
     * código interno de Compras: puede ser otro número, y un movimiento que caiga
     * en el artículo equivocado descuenta de la góndola de al lado sin que nada
     * lo delate. Y sólo si el vínculo está **confirmado**: un candidato a
     * vincular es una hipótesis, no una identidad.
     */
    const articulo = m.articulo_id
      ? await tx.product.findFirst({
          where: { ventasArticuloId: m.articulo_id, ventasVinculo: 'VINCULADO' },
          include: { stockConfig: true },
        })
      : await tx.product.findFirst({
          where: { ventasPlu: Number(m.product_plu), ventasVinculo: 'VINCULADO' },
          include: { stockConfig: true },
        });
    if (!articulo) return esperar('ARTICULO_SIN_VINCULAR');

    const conSucursal = { ...base, branchId: sucursal.id, productId: articulo.id };

    /*
     * 3. El control del artículo en esa sucursal (22/12/2026: stock progresivo).
     *
     * Sin control, la venta queda registrada y no mueve el libro: cuando se lo
     * pese, el peso ya la incluye. Con el peso cargado y el alta sin confirmar,
     * espera: se aplica al confirmar si ocurrió después del pesaje.
     */
    const control = await controlDelArticulo(tx, articulo.id, sucursal.id);
    if (control.estado === 'SIN_CONTROL') {
      return sinEfecto(
        'SIN_CONTROL',
        'El artículo todavía no tiene control de stock en esa sucursal. La venta queda ' +
          'registrada y no mueve el libro; cuando se lo pese, el peso ya la incluye.',
        conSucursal,
      );
    }
    if (control.estado === 'EN_CONTEO') {
      return esperar('CONTEO_EN_CURSO', conSucursal);
    }

    /*
     * 3b. La anulación de una salida de la Caja (22/12/2026, libro único).
     *
     * Deshace exactamente lo que hizo el original: si movió el libro, vuelve
     * a entrar; si no lo movió (sin control, anterior al pesaje), tampoco la
     * anulación; si todavía espera, las dos quedan sin efecto. Así se puede
     * anular antes o después del envío sin contar nada dos veces.
     */
    const esAnulacion = m.reason === 'WASTE_CANCEL' || m.reason === 'INTERNAL_USE_CANCEL';
    let reversa: { ledgerId: string; tipo: 'WASTE_OUT' | 'INTERNAL_USE_OUT' } | null = null;
    if (esAnulacion) {
      const original = await tx.stockSaleEvent.findUnique({
        where: { idempotencyKey: m.reverses_key ?? '' },
      });
      if (!original) return esperar('MOVIMIENTO_ORIGINAL_NO_RECIBIDO', conSucursal);
      if (original.estado === 'EN_ESPERA') {
        await tx.stockSaleEvent.update({
          where: { id: original.id },
          data: {
            estado: 'SIN_EFECTO',
            motivo: 'ANULADA_ANTES_DE_ASENTAR: se anuló en la Caja antes de mover el libro.',
          },
        });
        return sinEfecto(
          'ANULADA_ANTES_DE_ASENTAR',
          'La salida que se anula nunca movió el libro: no hay nada que devolver.',
          conSucursal,
        );
      }
      if (original.estado !== 'APLICADO' || !original.ledgerId) {
        return sinEfecto(
          'ORIGINAL_SIN_EFECTO',
          'La salida que se anula no movió el libro: tampoco su anulación.',
          conSucursal,
        );
      }
      const asiento = await tx.stockLedger.findUniqueOrThrow({ where: { id: original.ledgerId } });
      if (asiento.type !== 'WASTE_OUT' && asiento.type !== 'INTERNAL_USE_OUT') {
        return sinEfecto(
          'ORIGINAL_NO_ES_SALIDA',
          'El movimiento que se quiere anular no es una merma ni un consumo interno.',
          conSucursal,
        );
      }
      reversa = { ledgerId: asiento.id, tipo: asiento.type };
    }

    /* 4. La unidad tiene que ser la de existencia. No se convierte. */
    const unidadDeExistencia = articulo.stockConfig?.stockUnit ?? null;
    if (unidadDeExistencia === null || unidadDeExistencia !== m.unit) {
      return esperar(
        'UNIDAD_DISTINTA',
        conSucursal,
        `La caja informó ${m.unit} y la unidad de existencia es ${unidadDeExistencia ?? 'ninguna todavía'}.`,
      );
    }

    /*
     * 5. Una devolución que no vuelve a la góndola no suma al saldo.
     *
     * Volvió rota, o a revisar: la mercadería entró al local y no al stock
     * vendible. Sumarla diría que hay para vender algo que no se puede vender.
     * Y es una decisión, no una espera: Ventas recibe «aplicado» para que deje
     * de reintentar, y acá queda la fila diciendo qué llegó y adónde fue.
     */
    if (tipo === 'STOCK_IN' && m.destination && m.destination !== 'VENDIBLE') {
      return sinEfecto(
        'DESTINO_NO_VENDIBLE',
        `La devolución volvió con destino ${m.destination}${m.condition ? ` (${m.condition})` : ''}: ` +
          'no vuelve al saldo vendible. Si después se declara vendible, entra por su propio ' +
          'movimiento.',
        conSucursal,
      );
    }

    /* 6. El corte del artículo y si el control de la sucursal es real o de ensayo. */
    const apertura = { cutoffAt: control.cutoffAt, ficticia: control.ficticia };

    /*
     * 7. Lo vendido antes del corte ya está descontado.
     *
     * El conteo inicial contó lo que QUEDABA en la góndola, o sea después de
     * esas ventas. Descontarlas otra vez las restaría dos veces, que es el mismo
     * error de duplicar un ingreso con el signo cambiado y no se ve hasta el
     * recuento siguiente. Es definitivo: ninguna carga posterior lo cambia, así
     * que se contesta «aplicado» y Ventas deja de reintentarlo. Es la simétrica
     * de su propio `EXCLUIDO_POR_CORTE`.
     */
    const ocurrioEn = new Date(m.occurred_at);
    // Una anulación sigue al original, que ya se aplicó después del corte.
    if (!esAnulacion && ocurrioEn <= apertura.cutoffAt) {
      return sinEfecto(
        'ANTERIOR_AL_CORTE',
        `La venta ocurrió el ${ocurrioEn.toISOString()}, anterior o igual al pesaje del artículo ` +
          `(${apertura.cutoffAt.toISOString()}). Lo que se vendió antes ya está descontado de lo ` +
          'que se pesó.',
        conSucursal,
      );
    }

    /*
     * 8. El interruptor, cuando la apertura es real.
     *
     * Sobre una apertura ficticia —las bases de ensayo— no hace falta: el
     * disparador de la base ya exige que el nombre de la base diga e2e, test o
     * demo. Acá se comprueba antes para dar un mensaje que se entienda, en vez
     * de una excepción de PostgreSQL.
     */
    if (!apertura.ficticia) {
      const interruptores = await tx.stockModuleSetting.findFirst();
      if (interruptores?.realSalesEnabled !== true) {
        return esperar('VENTAS_NO_HABILITADAS', conSucursal);
      }
    }

    /* 9. El saldo, que tiene que alcanzar. */
    const saldo = await tx.stockBalance.findUnique({
      where: { productId_branchId: { productId: articulo.id, branchId: sucursal.id } },
    });
    const anterior = new Decimal(saldo?.quantity?.toString() ?? '0');
    const cantidad = new Decimal(m.quantity);
    const posterior = m.direction === 'OUT' ? anterior.minus(cantidad) : anterior.plus(cantidad);

    if (posterior.lt(0)) {
      return esperar(
        'SALDO_INSUFICIENTE',
        conSucursal,
        `Saldo ${anterior.toString()} ${m.unit}, venta ${cantidad.toString()} ${m.unit}.`,
      );
    }

    /* 10. La operación. Una por hecho, con la clave del hecho. */
    const operacion = await tx.stockOperation.create({
      data: {
        operationKey: `venta:${m.idempotency_key}`,
        kind: 'VENTA',
        hashVersion: 1,
        contentHash: m.idempotency_key,
        branchId: sucursal.id,
        receivedAt: ocurrioEn,
        movementCount: 1,
      },
    });

    /*
     * 11. El asiento, con SQL y no con Prisma.
     *
     * Por lo mismo que la apertura: el `txId` lo exige el disparador del saldo y
     * tiene que ser el de ESTA transacción. `txid_current()` no se puede expresar
     * desde Prisma, y el libro es inmutable por disparador, así que ponerlo
     * después con un UPDATE no es una opción —ni debería serlo—.
     *
     * `userId` va en nulo a propósito: no hubo ninguna persona de Compras acá. El
     * sistema de origen queda escrito en `sourceSystem`, que es el campo que
     * existe para decir de dónde vino un movimiento.
     *
     * `pluHistorico` lleva el código interno, como en todos los demás asientos:
     * esa columna guardó siempre eso, aunque se llame «PLU». El PLU de Ventas
     * —el que mandó la caja— lo pone el disparador en `pluOficialHistorico`.
     */
    const movId = `${operacion.id}-${articulo.id}`;
    /*
     * Libro único (22/12/2026): las mermas y el consumo interno de Salidas de la
     * Caja se asientan con su propio tipo, nunca como venta; su anulación es la
     * reversión del asiento original (mismo tipo, dirección opuesta), que la
     * base deja hacer una sola vez y por la misma cantidad.
     */
    const tipoDeMovimiento =
      m.reason === 'WASTE'
        ? 'WASTE_OUT'
        : m.reason === 'INTERNAL_USE'
          ? 'INTERNAL_USE_OUT'
          : reversa
            ? reversa.tipo
            : m.direction === 'OUT'
              ? 'SALE_OUT'
              : 'CUSTOMER_RETURN_IN';
    const detalle =
      m.reason === 'WASTE'
        ? 'Merma informada en Salidas'
        : m.reason === 'INTERNAL_USE'
          ? 'Consumo interno informado en Salidas'
          : esAnulacion
            ? 'Anulación de una salida de mercadería'
            : m.direction === 'OUT'
              ? m.reason === 'REPLACEMENT'
                ? 'Entrega de un reemplazo'
                : 'Venta'
              : 'Devolución de un cliente';

    await tx.$executeRaw`
      INSERT INTO "stock_ledger"
        ("id","txId","productId","pluHistorico","branchId","type","direction",
         "quantity","unit","effectiveAt","operationId","userId","idempotencyKey",
         "balanceAfterSeq","reason","sourceSystem","reversesId","createdAt")
      VALUES (${movId}, txid_current(), ${articulo.id}, ${articulo.internalCode},
              ${sucursal.id}, ${tipoDeMovimiento}::"StockMovementType",
              ${m.direction}::"StockDirection", ${cantidad.toString()}::numeric,
              ${m.unit}::"StockUnit", ${ocurrioEn}, ${operacion.id}, NULL,
              ${`venta:${m.idempotency_key}`}, ${posterior.toString()}::numeric,
              ${`${detalle} (Ventas y Caja)`}, 'ventas-y-caja', ${reversa?.ledgerId ?? null},
              now())`;

    /* 12. El saldo, respaldado por ese asiento. */
    if (saldo) {
      await tx.stockBalance.update({
        where: { id: saldo.id },
        data: {
          quantity: posterior.toString(),
          lastLedgerId: movId,
          lastOperationId: operacion.id,
          version: { increment: 1 },
        },
      });
    } else {
      /*
       * Sin saldo previo sólo puede llegarse con una entrada: una salida sin
       * saldo ya quedó esperando en el paso 9. Es la devolución de un artículo
       * que se activó después del corte y todavía no tuvo movimientos.
       */
      await tx.stockBalance.create({
        data: {
          productId: articulo.id,
          branchId: sucursal.id,
          quantity: posterior.toString(),
          unit: m.unit,
          lastLedgerId: movId,
          lastOperationId: operacion.id,
          openingSource: 'POSTERIOR_AL_CORTE',
        },
      });
    }

    /* 13. La fila del evento, ya aplicada y atada a su asiento. */
    const fila = await guardar({
      ...conSucursal,
      estado: 'APLICADO',
      motivo: null,
      operationId: operacion.id,
      ledgerId: movId,
    });

    await tx.stockOperation.update({
      where: { id: operacion.id },
      data: {
        result: {
          eventoId: fila.id,
          ventaId: m.sale_id,
          renglon: m.sale_line_id ?? null,
          articulo: articulo.id,
          sucursal: sucursal.id,
          cantidad: cantidad.toString(),
          unidad: m.unit,
          saldoAnterior: anterior.toString(),
          saldoPosterior: posterior.toString(),
        },
      },
    });

    /*
     * 14. La auditoría, en la misma transacción.
     *
     * Sin usuario, porque no hubo ninguno: el actor es la otra aplicación. Lo
     * que se guarda es qué se movió y de dónde vino, nunca la firma del sobre.
     */
    await recordAudit(
      {
        /* Sin usuario, porque no hubo ninguno: el actor es la otra aplicación. */
        userId: null,
        action: AUDIT_ACTIONS.STOCKERP_VENTA_ASENTADA,
        entity: 'StockSaleEvent',
        entityId: fila.id,
        after: {
          ventaId: m.sale_id,
          renglon: m.sale_line_id ?? null,
          sucursal: sucursal.code,
          articulo: articulo.internalCode,
          plu: m.product_plu,
          tipo: tipoDeMovimiento,
          cantidad: cantidad.toString(),
          unidad: m.unit,
          saldoAnterior: anterior.toString(),
          saldoPosterior: posterior.toString(),
        },
      },
      tx,
    );

    return {
      resultado: 'APLICADO',
      acuse: { referencia: fila.id, aplicadoEn: fila.updatedAt.toISOString() },
    };
  });
}

/**
 * Lo que está esperando, agrupado por lo que falta.
 *
 * Es la bandeja: «47 ventas de Panceta en Devoto esperan porque el artículo no
 * está vinculado» es una frase que se puede accionar; «el inventario no cierra»
 * no lo es.
 */
export async function ventasEnEspera(): Promise<
  { motivo: string; eventos: number; articulos: number; desde: string; hasta: string }[]
> {
  const filas = await prisma.stockSaleEvent.findMany({
    where: { estado: 'EN_ESPERA' },
    select: { motivo: true, productId: true, occurredAt: true },
    orderBy: { occurredAt: 'asc' },
  });

  const porMotivo = new Map<
    string,
    { eventos: number; articulos: Set<string>; desde: Date; hasta: Date }
  >();
  for (const f of filas) {
    /* El código, que es la primera palabra del motivo, sin el texto largo. */
    const codigo = (f.motivo ?? 'SIN_MOTIVO').split(':')[0]!.trim();
    const grupo = porMotivo.get(codigo);
    if (grupo) {
      grupo.eventos += 1;
      if (f.productId) grupo.articulos.add(f.productId);
      if (f.occurredAt < grupo.desde) grupo.desde = f.occurredAt;
      if (f.occurredAt > grupo.hasta) grupo.hasta = f.occurredAt;
    } else {
      porMotivo.set(codigo, {
        eventos: 1,
        articulos: new Set(f.productId ? [f.productId] : []),
        desde: f.occurredAt,
        hasta: f.occurredAt,
      });
    }
  }

  return [...porMotivo.entries()]
    .map(([motivo, g]) => ({
      motivo,
      eventos: g.eventos,
      articulos: g.articulos.size,
      desde: g.desde.toISOString(),
      hasta: g.hasta.toISOString(),
    }))
    .sort((a, b) => b.eventos - a.eventos);
}
