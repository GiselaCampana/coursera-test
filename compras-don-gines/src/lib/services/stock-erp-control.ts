import 'server-only';
import { createHash } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { Decimal } from '@/lib/money';
import type { AuthUser } from '@/lib/auth/session';
import { hasPermission } from '@/lib/auth/session';
import { PERMISSIONS } from '@/lib/auth/permissions';
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from '@/lib/errors';
import { AUDIT_ACTIONS, recordAudit } from '@/lib/services/audit';
import { interruptorDeAperturasReales, laBaseAdmiteHomologacion } from './stock-erp-apertura';

/**
 * # Stock progresivo por artículo y sucursal (22/12/2026)
 *
 * El control de existencias empieza artículo por artículo: hoy se pesan diez,
 * mañana veinte. No hay un inventario general obligatorio. Cada artículo tiene
 * su propio CORTE, que es el momento en que se cargó su peso:
 *
 * - lo que ocurrió antes de ese momento (ventas, compras, mermas) ya está en lo
 *   que se pesó y no se vuelve a contar;
 * - lo que ocurre después mueve el libro;
 * - mientras el peso está cargado y todavía no se confirmó el alta, lo que llega
 *   ESPERA (no se pierde ni se aplica a medias): se aplica al confirmar;
 * - un artículo sin control no bloquea nada: sus ventas y compras quedan
 *   registradas, identificadas como «sin control», y no mueven el libro.
 *
 * El primer alta de una sucursal también deja constancia del inicio del control
 * (la sesión de apertura), que dice si los datos son reales o de ensayo.
 */

export type EstadoDeControl =
  | { estado: 'CONTROLADO'; cutoffAt: Date; ficticia: boolean }
  | { estado: 'EN_CONTEO'; desde: Date }
  | { estado: 'SIN_CONTROL' };

type Db = Prisma.TransactionClient | typeof prisma;

/** El control de un artículo en una sucursal, como lo ven las reglas del libro. */
export async function controlDelArticulo(
  db: Db,
  productId: string,
  branchId: string,
): Promise<EstadoDeControl> {
  const a = await db.productStockActivation.findUnique({
    where: { productId_branchId: { productId, branchId } },
    select: { state: true, cutoffAt: true, countedQuantity: true, countedAt: true },
  });
  if (a?.state === 'ACTIVO' && a.cutoffAt) {
    const s = await db.stockCountSession.findFirst({
      where: { branchId, kind: 'APERTURA', status: 'CONFIRMADA' },
      select: { ficticia: true },
    });
    return { estado: 'CONTROLADO', cutoffAt: a.cutoffAt, ficticia: s?.ficticia ?? false };
  }
  if (a && a.state !== 'INACTIVO' && a.countedQuantity !== null && a.countedAt) {
    return { estado: 'EN_CONTEO', desde: a.countedAt };
  }
  return { estado: 'SIN_CONTROL' };
}

async function exigirPermiso(user: AuthUser, permiso: string, detalle: string, entityId?: string) {
  if (hasPermission(user, permiso)) return;
  await recordAudit({
    userId: user.id,
    action: AUDIT_ACTIONS.STOCKERP_INTENTO_RECHAZADO,
    entity: 'ProductStockActivation',
    entityId,
    after: { permisoQueFaltaba: permiso, detalle },
  });
  throw new ForbiddenError(
    `Tu usuario no tiene el permiso «${permiso}». Se pide a un administrador desde Configuración → Roles.`,
  );
}

const CANTIDAD = /^\d+(\.\d{1,3})?$/;

/**
 * Carga el peso (o las unidades) de un artículo en una sucursal. El momento de la
 * carga es su corte: conviene cargarlo al pesar. Se puede volver a cargar hasta
 * confirmar el alta; cada carga mueve el corte a ese momento.
 */
export async function pesarArticulo(
  user: AuthUser,
  input: { branchId: string; productId: string; cantidad: string },
): Promise<{ productId: string; cantidad: string; unidad: 'KG' | 'UNIT'; desde: string }> {
  await exigirPermiso(
    user,
    PERMISSIONS.STOCKERP_APERTURA_PREPARAR,
    'pesar artículo',
    input.productId,
  );
  const texto = input.cantidad.trim().replace(',', '.');
  if (!CANTIDAD.test(texto)) {
    throw new ValidationError('La cantidad va con punto o coma decimal y hasta tres decimales.');
  }
  const cantidad = new Decimal(texto);
  const producto = await prisma.product.findUnique({
    where: { id: input.productId },
    include: { stockConfig: true },
  });
  if (!producto || !producto.active) throw new NotFoundError('No existe ese artículo activo.');
  const cfg = producto.stockConfig;
  if (cfg?.status !== 'APROBADA' || !cfg.stockUnit) {
    throw new ValidationError(
      'El artículo no tiene su unidad de existencia aprobada (kilos o unidades). Aprobala en Stock ERP › Unidades y volvé a pesarlo.',
    );
  }
  if (cfg.stockUnit === 'UNIT' && !cantidad.isInteger()) {
    throw new ValidationError('Este artículo se controla por unidades enteras.');
  }
  const sucursal = await prisma.branch.findUnique({ where: { id: input.branchId } });
  if (!sucursal) throw new NotFoundError('No existe esa sucursal.');

  const ahora = new Date();
  const previa = await prisma.productStockActivation.findUnique({
    where: { productId_branchId: { productId: input.productId, branchId: input.branchId } },
  });
  if (previa?.state === 'ACTIVO') {
    throw new ConflictError(
      'Este artículo ya tiene control en esta sucursal. Una diferencia se registra con una auditoría, no con un nuevo pesaje.',
    );
  }
  if (previa?.state === 'INACTIVO') {
    throw new ConflictError('Este artículo se dio de baja del control en esta sucursal.');
  }
  const datos = {
    state: 'LISTO_PARA_CONTAR' as const,
    countedQuantity: cantidad.toString(),
    countedUnit: cfg.stockUnit,
    countedById: user.id,
    countedAt: ahora,
    reason: null,
  };
  if (previa) {
    await prisma.productStockActivation.update({ where: { id: previa.id }, data: datos });
  } else {
    await prisma.productStockActivation.create({
      data: { productId: input.productId, branchId: input.branchId, ...datos },
    });
  }
  await recordAudit({
    userId: user.id,
    action: AUDIT_ACTIONS.STOCKERP_CONTROL_PESADO,
    entity: 'ProductStockActivation',
    entityId: previa?.id ?? `${input.productId}:${input.branchId}`,
    after: {
      sucursal: sucursal.name,
      articulo: producto.internalCode,
      plu: producto.ventasPlu,
      cantidad: cantidad.toString(),
      unidad: cfg.stockUnit,
    },
  });
  return {
    productId: input.productId,
    cantidad: cantidad.toString(),
    unidad: cfg.stockUnit as 'KG' | 'UNIT',
    desde: ahora.toISOString(),
  };
}

/** Descarta un peso cargado y todavía no confirmado: el artículo vuelve a quedar sin control. */
export async function descartarPeso(
  user: AuthUser,
  input: { branchId: string; productId: string },
): Promise<void> {
  await exigirPermiso(
    user,
    PERMISSIONS.STOCKERP_APERTURA_PREPARAR,
    'descartar peso',
    input.productId,
  );
  const a = await prisma.productStockActivation.findUnique({
    where: { productId_branchId: { productId: input.productId, branchId: input.branchId } },
  });
  if (!a || a.state === 'ACTIVO') return;
  await prisma.productStockActivation.update({
    where: { id: a.id },
    data: { countedQuantity: null, countedUnit: null, countedById: null, countedAt: null },
  });
}

export interface ResultadoDeAlta {
  ok: true;
  branchId: string;
  operationId: string;
  articulos: number;
  inicioDelControl: boolean;
  yaEstabaAplicada: boolean;
}

/**
 * Confirma el alta de control de los artículos pesados: escribe el asiento de
 * apertura de cada uno con su propio corte y los deja controlados. Si la
 * sucursal todavía no había iniciado el control, deja también la constancia del
 * inicio (real o de ensayo). Todo o nada.
 */
export async function confirmarAltaDeControl(
  user: AuthUser,
  input: { branchId: string; productIds: string[]; confirmado: boolean; ficticia?: boolean },
): Promise<ResultadoDeAlta> {
  await exigirPermiso(user, PERMISSIONS.STOCKERP_APERTURA_CONFIRMAR, 'confirmar alta de control');
  if (!input.confirmado) {
    throw new ValidationError(
      'Falta la segunda confirmación. El alta escribe el libro de existencias de esos artículos y no se deshace.',
    );
  }
  const ids = [...new Set(input.productIds)].sort();
  if (ids.length === 0) throw new ValidationError('No elegiste ningún artículo pesado.');

  const sucursal = await prisma.branch.findUnique({ where: { id: input.branchId } });
  if (!sucursal) throw new NotFoundError('No existe esa sucursal.');
  const inicio = await prisma.stockCountSession.findFirst({
    where: { branchId: input.branchId, kind: 'APERTURA', status: 'CONFIRMADA' },
  });
  const ficticia = inicio ? inicio.ficticia : input.ficticia === true;
  if (ficticia && !laBaseAdmiteHomologacion()) {
    throw new ForbiddenError('Esta base no admite datos de ensayo.');
  }
  if (!ficticia) {
    const { encendido } = await interruptorDeAperturasReales();
    if (!encendido) {
      throw new ForbiddenError(
        'El interruptor de aperturas reales de Stock ERP está apagado. Se enciende con motivo en Stock ERP › Interruptores.',
      );
    }
  }

  return prisma.$transaction(async (tx) => {
    // Un alta por sucursal a la vez: dos personas confirmando juntas no se pisan.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`alta-control:${input.branchId}`}, 0))`;
    const filas = await tx.productStockActivation.findMany({
      where: { branchId: input.branchId, productId: { in: ids } },
      include: { product: { select: { internalCode: true, ventasPlu: true, stockConfig: true } } },
      orderBy: { productId: 'asc' },
    });
    const huella = createHash('sha256')
      .update(
        JSON.stringify(
          filas.map((f) => [
            f.productId,
            f.countedQuantity?.toString() ?? null,
            f.countedAt?.toISOString() ?? null,
          ]),
        ),
      )
      .digest('hex');
    const clave = `alta-control:${input.branchId}:${huella.slice(0, 32)}`;
    const previa = await tx.stockOperation.findUnique({ where: { operationKey: clave } });
    if (previa) {
      return {
        ok: true as const,
        branchId: input.branchId,
        operationId: previa.id,
        articulos: previa.movementCount,
        inicioDelControl: false,
        yaEstabaAplicada: true,
      };
    }
    if (filas.length !== ids.length) {
      throw new ValidationError(
        'Alguno de los artículos elegidos no tiene un peso cargado en esta sucursal.',
      );
    }
    for (const f of filas) {
      if (f.state === 'ACTIVO') {
        throw new ConflictError(
          `El artículo ${f.product.internalCode} ya tiene control en esta sucursal.`,
        );
      }
      if (f.countedQuantity === null || !f.countedAt || !f.countedUnit) {
        throw new ValidationError(`Falta el peso del artículo ${f.product.internalCode}.`);
      }
      if (f.product.stockConfig?.stockUnit !== f.countedUnit) {
        throw new ConflictError(
          `La unidad de existencia del artículo ${f.product.internalCode} cambió después de pesarlo. Volvé a pesarlo.`,
        );
      }
      const saldo = await tx.stockBalance.findUnique({
        where: { productId_branchId: { productId: f.productId, branchId: input.branchId } },
      });
      if (saldo) {
        throw new ConflictError(
          `El artículo ${f.product.internalCode} ya tiene saldo en el libro de esta sucursal y no puede volver a abrirse.`,
        );
      }
    }

    const operacion = await tx.stockOperation.create({
      data: {
        operationKey: clave,
        kind: 'ACTIVACION',
        hashVersion: 1,
        contentHash: huella,
        branchId: input.branchId,
        requestedById: user.id,
      },
    });

    // La constancia del inicio del control de la sucursal, la primera vez.
    let sesionId = inicio?.id ?? null;
    if (!inicio) {
      const primerCorte = filas.reduce(
        (min, f) => (f.countedAt! < min ? f.countedAt! : min),
        filas[0]!.countedAt!,
      );
      const s = await tx.stockCountSession.create({
        data: {
          branchId: input.branchId,
          name: `Inicio del control de ${sucursal.name}`,
          status: 'BORRADOR',
          kind: 'APERTURA',
          ficticia,
          createdById: user.id,
          cutoffAt: primerCorte,
        },
      });
      sesionId = s.id;
    }

    for (const f of filas) {
      const movId = `${operacion.id}-${f.productId}`;
      const cantidad = new Decimal(f.countedQuantity!.toString());
      await tx.$executeRaw`
        INSERT INTO "stock_ledger"
          ("id","txId","productId","pluHistorico","branchId","type","direction",
           "quantity","unit","effectiveAt","operationId","userId","idempotencyKey",
           "balanceAfterSeq","reason","createdAt")
        VALUES (${movId}, txid_current(), ${f.productId}, ${f.product.internalCode},
                ${input.branchId}, 'OPENING_BALANCE'::"StockMovementType",
                'IN'::"StockDirection", ${cantidad.toString()}::numeric,
                ${f.countedUnit!}::"StockUnit", ${f.countedAt!}, ${operacion.id},
                ${user.id}, ${`${clave}:${f.productId}`},
                ${cantidad.toString()}::numeric, 'Alta de control por pesaje', now())`;
      await tx.stockBalance.create({
        data: {
          productId: f.productId,
          branchId: input.branchId,
          quantity: cantidad.toString(),
          unit: f.countedUnit!,
          lastLedgerId: movId,
          lastOperationId: operacion.id,
          openingSource: 'APERTURA',
        },
      });
      await tx.productStockActivation.update({
        where: { id: f.id },
        data: {
          state: 'ACTIVO',
          cutoffAt: f.countedAt!,
          openingLedgerId: movId,
          activatedById: user.id,
          activatedAt: new Date(),
          sessionId: sesionId,
        },
      });
    }

    const resultado = {
      branchId: input.branchId,
      articulos: filas.length,
      inicioDelControl: !inicio,
      ficticia,
      lineas: filas.map((f) => ({
        articulo: f.product.internalCode,
        plu: f.product.ventasPlu,
        cantidad: f.countedQuantity!.toString(),
        unidad: f.countedUnit,
        corte: f.countedAt!.toISOString(),
      })),
    };
    await tx.stockOperation.update({
      where: { id: operacion.id },
      data: { movementCount: filas.length, result: resultado },
    });
    if (!inicio && sesionId) {
      await tx.stockCountSession.update({
        where: { id: sesionId },
        data: {
          status: 'CONFIRMADA',
          confirmedById: user.id,
          confirmedAt: new Date(),
          operationId: operacion.id,
          closedAt: new Date(),
        },
      });
    }
    await recordAudit(
      {
        userId: user.id,
        action: AUDIT_ACTIONS.STOCKERP_CONTROL_ALTA,
        entity: 'StockOperation',
        entityId: operacion.id,
        after: { ...resultado, sucursal: sucursal.name },
      },
      tx,
    );
    return {
      ok: true as const,
      branchId: input.branchId,
      operationId: operacion.id,
      articulos: filas.length,
      inicioDelControl: !inicio,
      yaEstabaAplicada: false,
    };
  });
}

export interface FilaDeControl {
  productId: string;
  codigo: string;
  plu: number | null;
  nombre: string;
  unidad: string | null;
  estado: 'CONTROLADO' | 'EN_CONTEO' | 'SIN_CONTROL' | 'SIN_UNIDAD';
  peso: string | null;
  desde: string | null;
  saldo: string | null;
}

/**
 * El estado del control en una sucursal, artículo por artículo: qué está
 * controlado, qué está pesado esperando confirmar y qué sigue sin control. Sólo
 * los artículos vinculados al maestro de Ventas y Caja se identifican por su PLU
 * oficial; el código interno de Compras va aparte.
 */
export async function estadoDelControl(
  user: AuthUser,
  input: { branchId: string; buscar?: string; limite?: number },
): Promise<{
  resumen: { controlados: number; enConteo: number; sinControl: number };
  inicioDelControl: { desde: string; ficticia: boolean } | null;
  filas: FilaDeControl[];
}> {
  await exigirPermiso(user, PERMISSIONS.STOCKERP_APERTURA_PREPARAR, 'ver control');
  const buscar = input.buscar?.trim();
  const productos = await prisma.product.findMany({
    where: {
      active: true,
      ...(buscar
        ? {
            OR: [
              { normalizedName: { contains: buscar.toUpperCase() } },
              ...(/^\d+$/.test(buscar) ? [{ ventasPlu: Number(buscar) }] : []),
            ],
          }
        : {}),
    },
    select: {
      id: true,
      internalCode: true,
      ventasPlu: true,
      ventasVinculo: true,
      normalizedName: true,
      stockConfig: { select: { status: true, stockUnit: true } },
      stockActivations: {
        where: { branchId: input.branchId },
        select: { state: true, countedQuantity: true, countedAt: true, cutoffAt: true },
      },
      stockBalances: { where: { branchId: input.branchId }, select: { quantity: true } },
    },
    orderBy: { normalizedName: 'asc' },
  });
  const filas: FilaDeControl[] = productos.map((p) => {
    const a = p.stockActivations[0];
    const unidad = p.stockConfig?.status === 'APROBADA' ? (p.stockConfig.stockUnit ?? null) : null;
    const estado: FilaDeControl['estado'] =
      a?.state === 'ACTIVO'
        ? 'CONTROLADO'
        : a && a.countedQuantity !== null
          ? 'EN_CONTEO'
          : unidad
            ? 'SIN_CONTROL'
            : 'SIN_UNIDAD';
    return {
      productId: p.id,
      codigo: p.internalCode,
      plu: p.ventasVinculo === 'VINCULADO' ? p.ventasPlu : null,
      nombre: p.normalizedName,
      unidad,
      estado,
      peso: a?.countedQuantity?.toString() ?? null,
      desde: (a?.state === 'ACTIVO' ? a.cutoffAt : a?.countedAt)?.toISOString() ?? null,
      saldo: p.stockBalances[0]?.quantity?.toString() ?? null,
    };
  });
  const inicio = await prisma.stockCountSession.findFirst({
    where: { branchId: input.branchId, kind: 'APERTURA', status: 'CONFIRMADA' },
    select: { cutoffAt: true, ficticia: true },
  });
  const orden = { EN_CONTEO: 0, CONTROLADO: 1, SIN_CONTROL: 2, SIN_UNIDAD: 3 } as const;
  filas.sort((x, y) => orden[x.estado] - orden[y.estado] || x.nombre.localeCompare(y.nombre));
  return {
    resumen: {
      controlados: filas.filter((f) => f.estado === 'CONTROLADO').length,
      enConteo: filas.filter((f) => f.estado === 'EN_CONTEO').length,
      sinControl: filas.filter((f) => f.estado === 'SIN_CONTROL' || f.estado === 'SIN_UNIDAD')
        .length,
    },
    inicioDelControl: inicio?.cutoffAt
      ? { desde: inicio.cutoffAt.toISOString(), ficticia: inicio.ficticia }
      : null,
    filas: filas.slice(0, input.limite ?? 300),
  };
}
