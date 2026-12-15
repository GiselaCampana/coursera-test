import 'server-only';
import { prisma } from '@/lib/db';
import { ForbiddenError } from '@/lib/errors';
import { PERMISSIONS } from '@/lib/auth/permissions';
import { branchScopeFilter, hasPermission, type AuthUser } from '@/lib/auth/session';
import { Decimal } from '@/lib/money';
import { ahora, addDays } from '@/lib/datetime';
import { AUDIT_ACTIONS, recordAudit } from './audit';
import type { StockAuditIncidentKind } from '@prisma/client';

/**
 * # Incumplimientos y tablero gerencial
 *
 * Dos cosas que van juntas porque contestan la misma pregunta desde dos lados:
 * **¿esto se está cumpliendo, y cuánto nos está costando?**
 *
 * ## Los incumplimientos son otra tabla, no otra alerta
 *
 * Una alerta nace de una diferencia contada: tiene cantidades, tolerancia y
 * valor. Un incumplimiento nace de que algo **no** pasó —nadie contó, se contó
 * tarde— y no tiene ninguna de esas cosas. Meterlos en la misma tabla dejaría
 * media fila en null, que es la señal de que son dos tablas.
 *
 * ## Sin duplicados, igual que las alertas
 *
 * Cada incidente lleva una `incidentKey` única que lo identifica por lo que
 * es, no por cuándo se detectó: `incidente:AUDITORIA_INCUMPLIDA:<id>`. El
 * detector puede correr cada hora sin que una auditoría vencida genere
 * veinticuatro avisos por día.
 */

async function exigirPermiso(user: AuthUser, detalle: string): Promise<void> {
  if (hasPermission(user, PERMISSIONS.STOCKERP_RECUENTO_RESOLVER)) return;
  await recordAudit({
    userId: user.id,
    action: AUDIT_ACTIONS.STOCKERP_INTENTO_RECHAZADO,
    entity: 'StockAuditIncident',
    after: { permiso: PERMISSIONS.STOCKERP_RECUENTO_RESOLVER, detalle },
  });
  throw new ForbiddenError('Tu usuario no tiene permiso para hacer esto.');
}

/* ========================================================================== *
 * Detectar lo que no se cumplió
 * ========================================================================== */

export interface ResumenDeIncumplimientos {
  incumplidas: number;
  fueraDePlazo: number;
  recurrentes: number;
}

/**
 * **Busca lo que no se cumplió.** Lo llama el mismo reloj que genera.
 *
 * Tres cosas, y las tres se detectan mirando, no se marcan al pasar: una
 * auditoría vence en silencio, y si nadie mira, nadie se entera. Eso es
 * precisamente lo que esto evita.
 */
export async function detectarIncumplimientos(opciones: {
  /** Cuántas diferencias en el período hacen que un artículo sea «recurrente». */
  minimoParaRecurrente?: number;
  diasDeVentana?: number;
} = {}): Promise<ResumenDeIncumplimientos> {
  const momento = ahora();
  let incumplidas = 0;
  let fueraDePlazo = 0;
  let recurrentes = 0;

  /* 1. Auditorías que vencieron y nunca llegaron. */
  const vencidas = await prisma.stockAuditRequest.findMany({
    where: {
      status: { in: ['PENDIENTE', 'EN_CURSO'] },
      dueAt: { not: null, lt: momento },
    },
    include: { branch: { select: { name: true } }, items: { select: { productId: true } } },
  });
  for (const v of vencidas) {
    const creado = await registrarIncidente({
      kind: 'AUDITORIA_INCUMPLIDA',
      incidentKey: `incidente:AUDITORIA_INCUMPLIDA:${v.id}`,
      requestId: v.id,
      branchId: v.branchId,
      detail:
        `La auditoría de ${v.branch.name} venció el ${v.dueAt!.toISOString().slice(0, 10)} ` +
        `con ${v.items.length} ${v.items.length === 1 ? 'artículo' : 'artículos'} pedidos y nunca se envió.`,
    });
    if (creado) incumplidas += 1;
  }

  /* 2. Recuentos que llegaron, pero tarde. */
  const tardias = await prisma.stockAuditRequest.findMany({
    where: {
      status: { in: ['ENVIADA', 'CERRADA'] },
      dueAt: { not: null },
      sentAt: { not: null },
    },
    include: { branch: { select: { name: true } } },
  });
  for (const t of tardias) {
    if (!t.sentAt || !t.dueAt || t.sentAt <= t.dueAt) continue;
    const horas = Math.round((t.sentAt.getTime() - t.dueAt.getTime()) / 3_600_000);
    const creado = await registrarIncidente({
      kind: 'RECUENTO_FUERA_DE_PLAZO',
      incidentKey: `incidente:RECUENTO_FUERA_DE_PLAZO:${t.id}`,
      requestId: t.id,
      branchId: t.branchId,
      detail: `El recuento de ${t.branch.name} se envió ${horas} ${horas === 1 ? 'hora' : 'horas'} después del plazo.`,
    });
    if (creado) fueraDePlazo += 1;
  }

  /* 3. Artículos que vienen dando diferencias una y otra vez. */
  const minimo = opciones.minimoParaRecurrente ?? 3;
  const desde = addDays(momento, -(opciones.diasDeVentana ?? 90));
  const alertas = await prisma.stockAuditAlert.findMany({
    where: {
      createdAt: { gte: desde },
      classification: { in: ['FALTANTE_FUERA_DE_TOLERANCIA', 'SOBRANTE_ANORMAL'] },
    },
    include: { product: { select: { normalizedName: true } }, branch: { select: { name: true } } },
  });

  const porArticuloYSucursal = new Map<
    string,
    { productId: string; branchId: string; plu: string; nombre: string; sucursal: string; n: number }
  >();
  for (const a of alertas) {
    const k = `${a.productId}|${a.branchId}`;
    const x = porArticuloYSucursal.get(k) ?? {
      productId: a.productId,
      branchId: a.branchId,
      plu: a.plu,
      nombre: a.product.normalizedName,
      sucursal: a.branch.name,
      n: 0,
    };
    x.n += 1;
    porArticuloYSucursal.set(k, x);
  }

  for (const x of porArticuloYSucursal.values()) {
    if (x.n < minimo) continue;
    /*
     * La clave lleva el umbral alcanzado y no la cuenta exacta: si llevara la
     * cuenta, cada diferencia nueva crearía un incidente más del mismo
     * artículo. Con el umbral, se avisa una vez al cruzarlo, y otra si vuelve a
     * cruzar un umbral más alto.
     */
    const umbral = Math.floor(x.n / minimo) * minimo;
    const creado = await registrarIncidente({
      kind: 'DIFERENCIA_RECURRENTE',
      incidentKey: `incidente:DIFERENCIA_RECURRENTE:${x.productId}:${x.branchId}:${umbral}`,
      branchId: x.branchId,
      productId: x.productId,
      occurrences: x.n,
      detail:
        `${x.plu} · ${x.nombre} lleva ${x.n} diferencias fuera de lo tolerado en ${x.sucursal} ` +
        'en los últimos noventa días.',
    });
    if (creado) recurrentes += 1;
  }

  return { incumplidas, fueraDePlazo, recurrentes };
}

async function registrarIncidente(datos: {
  kind: StockAuditIncidentKind;
  incidentKey: string;
  requestId?: string | null;
  branchId?: string | null;
  productId?: string | null;
  occurrences?: number;
  detail: string;
}): Promise<boolean> {
  const previo = await prisma.stockAuditIncident.findUnique({
    where: { incidentKey: datos.incidentKey },
    select: { id: true },
  });
  if (previo) return false;

  await prisma.stockAuditIncident.create({
    data: {
      kind: datos.kind,
      incidentKey: datos.incidentKey,
      requestId: datos.requestId ?? null,
      branchId: datos.branchId ?? null,
      productId: datos.productId ?? null,
      occurrences: datos.occurrences ?? 1,
      detail: datos.detail,
    },
  });
  await recordAudit({
    action: AUDIT_ACTIONS.STOCKERP_INCUMPLIMIENTO,
    entity: 'StockAuditIncident',
    after: { tipo: datos.kind, detalle: datos.detail },
  });
  return true;
}

export interface IncidenteEnTablero {
  id: string;
  tipo: StockAuditIncidentKind;
  detalle: string;
  sucursal: string | null;
  veces: number;
  visto: boolean;
  creadoEl: Date;
}

/** Los incumplimientos, para el tablero. Sólo propietarios. */
export async function incumplimientos(
  user: AuthUser,
  opciones: { soloPendientes?: boolean } = {},
): Promise<IncidenteEnTablero[]> {
  await exigirPermiso(user, 'ver los incumplimientos');

  const alcance = branchScopeFilter(user);
  const filas = await prisma.stockAuditIncident.findMany({
    where: {
      ...(alcance.branchId ? { OR: [{ branchId: alcance.branchId }, { branchId: null }] } : {}),
      ...(opciones.soloPendientes ? { acknowledgedAt: null } : {}),
    },
    include: { branch: { select: { name: true } } },
    orderBy: [{ acknowledgedAt: 'asc' }, { createdAt: 'desc' }],
    take: 100,
  });

  return filas.map((i) => ({
    id: i.id,
    tipo: i.kind,
    detalle: i.detail,
    sucursal: i.branch?.name ?? null,
    veces: i.occurrences,
    visto: i.acknowledgedAt !== null,
    creadoEl: i.createdAt,
  }));
}

/** Dar por visto un incumplimiento. No lo borra: lo saca de lo pendiente. */
export async function darPorVisto(user: AuthUser, incidentId: string): Promise<{ visto: true }> {
  await exigirPermiso(user, 'dar por visto un incumplimiento');
  await prisma.stockAuditIncident.updateMany({
    where: { id: incidentId, acknowledgedAt: null },
    data: { acknowledgedAt: ahora(), acknowledgedById: user.id },
  });
  return { visto: true };
}

/* ========================================================================== *
 * El tablero gerencial
 * ========================================================================== */

export interface MesDelTablero {
  /** "YYYY-MM". */
  mes: string;
  pedidas: number;
  enviadas: number;
  cerradas: number;
  incumplidas: number;
  /** Cuántas de las enviadas llegaron dentro del plazo, en por ciento. */
  cumplimientoPct: string | null;
  /** Lo que faltó, valorizado al costo. Positivo: es una pérdida. */
  perdidaAlCosto: string;
  /** Lo que esa mercadería se habría vendido. */
  perdidaAVenta: string;
  diferencias: number;
}

export interface TableroGerencial {
  desde: Date;
  hasta: Date;
  meses: MesDelTablero[];
  /** Los totales del período completo. */
  total: {
    pedidas: number;
    enviadas: number;
    incumplidas: number;
    cumplimientoPct: string | null;
    perdidaAlCosto: string;
    perdidaAVenta: string;
  };
  /** Las sucursales, ordenadas por lo que perdieron. */
  porSucursal: {
    sucursal: string;
    pedidas: number;
    enviadas: number;
    diferencias: number;
    perdidaAlCosto: string;
  }[];
  /** Los artículos que más pérdida acumularon. */
  peoresArticulos: {
    plu: string;
    articulo: string;
    diferencias: number;
    perdidaAlCosto: string;
  }[];
}

/**
 * **Cumplimiento, pérdidas y evolución.** Sólo propietarios.
 *
 * Qué es «pérdida» acá, porque la palabra se presta: es la suma de lo que
 * **faltó**, valorizado al costo del momento del aviso. Los sobrantes no se
 * restan. Un sobrante no compensa un faltante —si sobra jamón y falta queso, no
 * es que no pasó nada— y restarlos haría que un mes con los dos errores grandes
 * se viera igual que un mes sin ninguno.
 */
export async function tableroGerencial(
  user: AuthUser,
  opciones: { meses?: number } = {},
): Promise<TableroGerencial> {
  await exigirPermiso(user, 'ver el tablero de auditorías');

  const cuantos = Math.max(1, Math.min(opciones.meses ?? 6, 24));
  const hasta = ahora();
  const desde = addDays(hasta, -cuantos * 30);
  const alcance = branchScopeFilter(user);

  const solicitudes = await prisma.stockAuditRequest.findMany({
    where: { ...alcance, createdAt: { gte: desde } },
    include: { branch: { select: { name: true } } },
  });

  const alertas = await prisma.stockAuditAlert.findMany({
    where: { ...alcance, createdAt: { gte: desde } },
    include: {
      branch: { select: { name: true } },
      product: { select: { normalizedName: true } },
    },
  });

  const mesDe = (d: Date) => d.toISOString().slice(0, 7);
  const meses = new Map<string, MesDelTablero>();
  const vacio = (mes: string): MesDelTablero => ({
    mes,
    pedidas: 0,
    enviadas: 0,
    cerradas: 0,
    incumplidas: 0,
    cumplimientoPct: null,
    perdidaAlCosto: '0',
    perdidaAVenta: '0',
    diferencias: 0,
  });

  /* Los meses del período, aunque estén vacíos: un mes sin auditorías es un dato. */
  for (let i = 0; i < cuantos; i += 1) {
    const d = new Date(hasta);
    d.setUTCMonth(d.getUTCMonth() - i);
    meses.set(mesDe(d), vacio(mesDe(d)));
  }

  const aTiempo = new Map<string, { enPlazo: number; conPlazo: number }>();

  for (const s of solicitudes) {
    const mes = mesDe(s.createdAt);
    const m = meses.get(mes) ?? vacio(mes);
    m.pedidas += 1;
    if (s.status === 'ENVIADA' || s.status === 'CERRADA') m.enviadas += 1;
    if (s.status === 'CERRADA') m.cerradas += 1;
    if (s.dueAt && !s.sentAt && s.dueAt < hasta) m.incumplidas += 1;

    if (s.dueAt) {
      const t = aTiempo.get(mes) ?? { enPlazo: 0, conPlazo: 0 };
      t.conPlazo += 1;
      if (s.sentAt && s.sentAt <= s.dueAt) t.enPlazo += 1;
      aTiempo.set(mes, t);
    }
    meses.set(mes, m);
  }

  const perdidaDe = (v: Decimal | null) =>
    v && v.isNegative() ? v.abs() : new Decimal(0);

  const porSucursal = new Map<
    string,
    { pedidas: number; enviadas: number; diferencias: number; perdida: Decimal }
  >();
  for (const s of solicitudes) {
    const x = porSucursal.get(s.branch.name) ?? {
      pedidas: 0,
      enviadas: 0,
      diferencias: 0,
      perdida: new Decimal(0),
    };
    x.pedidas += 1;
    if (s.status === 'ENVIADA' || s.status === 'CERRADA') x.enviadas += 1;
    porSucursal.set(s.branch.name, x);
  }

  const porArticulo = new Map<
    string,
    { plu: string; articulo: string; diferencias: number; perdida: Decimal }
  >();

  for (const a of alertas) {
    const mes = mesDe(a.createdAt);
    const m = meses.get(mes) ?? vacio(mes);
    m.diferencias += 1;
    const alCosto = perdidaDe(a.valueAtCost ? new Decimal(a.valueAtCost.toString()) : null);
    const aVenta = perdidaDe(a.valueAtSalePrice ? new Decimal(a.valueAtSalePrice.toString()) : null);
    m.perdidaAlCosto = new Decimal(m.perdidaAlCosto).plus(alCosto).toString();
    m.perdidaAVenta = new Decimal(m.perdidaAVenta).plus(aVenta).toString();
    meses.set(mes, m);

    const s = porSucursal.get(a.branch.name) ?? {
      pedidas: 0,
      enviadas: 0,
      diferencias: 0,
      perdida: new Decimal(0),
    };
    s.diferencias += 1;
    s.perdida = s.perdida.plus(alCosto);
    porSucursal.set(a.branch.name, s);

    const p = porArticulo.get(a.productId) ?? {
      plu: a.plu,
      articulo: a.product.normalizedName,
      diferencias: 0,
      perdida: new Decimal(0),
    };
    p.diferencias += 1;
    p.perdida = p.perdida.plus(alCosto);
    porArticulo.set(a.productId, p);
  }

  for (const [mes, m] of meses) {
    const t = aTiempo.get(mes);
    m.cumplimientoPct =
      t && t.conPlazo > 0
        ? new Decimal(t.enPlazo).dividedBy(t.conPlazo).times(100).toDecimalPlaces(1).toString()
        : null;
    m.perdidaAlCosto = new Decimal(m.perdidaAlCosto).toDecimalPlaces(2).toString();
    m.perdidaAVenta = new Decimal(m.perdidaAVenta).toDecimalPlaces(2).toString();
  }

  const lista = [...meses.values()].sort((a, b) => a.mes.localeCompare(b.mes));

  const totalConPlazo = [...aTiempo.values()].reduce((n, t) => n + t.conPlazo, 0);
  const totalEnPlazo = [...aTiempo.values()].reduce((n, t) => n + t.enPlazo, 0);

  return {
    desde,
    hasta,
    meses: lista,
    total: {
      pedidas: lista.reduce((n, m) => n + m.pedidas, 0),
      enviadas: lista.reduce((n, m) => n + m.enviadas, 0),
      incumplidas: lista.reduce((n, m) => n + m.incumplidas, 0),
      cumplimientoPct:
        totalConPlazo > 0
          ? new Decimal(totalEnPlazo)
              .dividedBy(totalConPlazo)
              .times(100)
              .toDecimalPlaces(1)
              .toString()
          : null,
      perdidaAlCosto: lista
        .reduce((t, m) => t.plus(m.perdidaAlCosto), new Decimal(0))
        .toDecimalPlaces(2)
        .toString(),
      perdidaAVenta: lista
        .reduce((t, m) => t.plus(m.perdidaAVenta), new Decimal(0))
        .toDecimalPlaces(2)
        .toString(),
    },
    porSucursal: [...porSucursal.entries()]
      .map(([sucursal, x]) => ({
        sucursal,
        pedidas: x.pedidas,
        enviadas: x.enviadas,
        diferencias: x.diferencias,
        perdidaAlCosto: x.perdida.toDecimalPlaces(2).toString(),
      }))
      .sort((a, b) => new Decimal(b.perdidaAlCosto).comparedTo(new Decimal(a.perdidaAlCosto))),
    peoresArticulos: [...porArticulo.values()]
      .map((p) => ({
        plu: p.plu,
        articulo: p.articulo,
        diferencias: p.diferencias,
        perdidaAlCosto: p.perdida.toDecimalPlaces(2).toString(),
      }))
      .sort((a, b) => new Decimal(b.perdidaAlCosto).comparedTo(new Decimal(a.perdidaAlCosto)))
      .slice(0, 10),
  };
}
