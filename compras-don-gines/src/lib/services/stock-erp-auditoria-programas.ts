import 'server-only';
import { prisma } from '@/lib/db';
import { ForbiddenError, NotFoundError, ValidationError } from '@/lib/errors';
import { PERMISSIONS } from '@/lib/auth/permissions';
import { branchScopeFilter, hasPermission, type AuthUser } from '@/lib/auth/session';
import { Decimal } from '@/lib/money';
import { ahora, arTodayISO, instanteDesdeHoraArgentina, toISODate, addDays } from '@/lib/datetime';
import { AUDIT_ACTIONS, recordAudit } from './audit';
import { solicitarAuditoria } from './stock-erp-auditoria';
import { getLatestCosts } from './pricing';
import {
  leTocaHoy,
  minutoSorteado,
  elegirAlAzar,
  type Programa,
} from '@/lib/domain/programacion-de-auditorias';
import type {
  StockAuditFrequency,
  StockAuditScope,
  StockAuditSelection,
} from '@prisma/client';

/**
 * # Auditorías programadas, aleatorias y por riesgo
 *
 * ## La regla que gobierna el archivo
 *
 * **El que cuenta no conoce el calendario ni los criterios.** No es que no se
 * los mostremos: no tiene permiso para leer ningún programa, y lo único que le
 * llega es la tarea, con la misma forma que una auditoría pedida a mano. Desde
 * su lado, una programada y una manual son indistinguibles.
 *
 * Y tampoco lo puede deducir del orden en que llegan. Por eso:
 *
 * - **La hora se sortea** dentro de la franja configurada, distinta cada día.
 * - **El día de un programa semanal cambia** de una semana a la otra.
 * - **La elección aleatoria se siembra** con el programa y el día, no con un
 *   contador que avance en orden.
 *
 * ## Las dos etapas, y por qué son dos
 *
 * El reloj —`correrElRelojDeAuditorias`— hace dos cosas distintas:
 *
 * 1. **Planificar**: para cada programa al que le toca hoy, crear la ocurrencia
 *    con su hora ya sorteada. Esto pasa en el primer disparo del día.
 * 2. **Generar**: para cada ocurrencia cuya hora ya llegó, crear la auditoría
 *    de verdad y que le aparezca a quien la tiene que hacer.
 *
 * Separarlas es lo que hace que la hora se sortee una sola vez. Si se sorteara
 * al generar, cada disparo daría un número nuevo y la tarea aparecería en el
 * primer disparo que tuviera suerte: siempre a la hora del primer disparo.
 *
 * ## Lo que NO se duplica
 *
 * El recuento ciego, la clasificación, las alertas y la resolución son los
 * mismos de las entregas A, B y C. Un programa no es otra forma de contar: es
 * otra forma de *pedir*. Por eso crea la solicitud con `solicitarAuditoria`, el
 * mismo camino que usa un propietario desde la pantalla.
 */

/* ========================================================================== *
 * Permisos
 * ========================================================================== */

async function exigirPermiso(
  user: AuthUser,
  permiso: string,
  contexto: { entityId?: string; detalle: string },
): Promise<void> {
  if (hasPermission(user, permiso)) return;
  await recordAudit({
    userId: user.id,
    action: AUDIT_ACTIONS.STOCKERP_INTENTO_RECHAZADO,
    entity: 'StockAuditSchedule',
    entityId: contexto.entityId,
    after: { permiso, detalle: contexto.detalle },
  });
  throw new ForbiddenError('Tu usuario no tiene permiso para hacer esto.');
}

/* ========================================================================== *
 * Configurar un programa
 * ========================================================================== */

export interface ProgramaInput {
  nombre: string;
  /** Nulo: todas las sucursales activas. */
  branchId?: string | null;
  alcance: StockAuditScope;
  familyId?: string | null;
  category?: string | null;
  productIds?: string[];
  seleccion: StockAuditSelection;
  articulosPorAuditoria?: number | null;
  frecuencia: StockAuditFrequency;
  diasDeLaSemana?: number[];
  /** "HH:MM", hora argentina. */
  desde?: string;
  hasta?: string;
  plazoHoras?: number | null;
  assignedToId?: string | null;
  nota?: string | null;
}

function minutosDe(hora: string, cual: string): number {
  const m = /^(\d{1,2}):(\d{2})$/.exec(hora.trim());
  if (!m) throw new ValidationError(`${cual} tiene que ser una hora como «09:00».`);
  const hh = Number(m[1]);
  const mm = Number(m[2]);
  if (hh > 23 || mm > 59) throw new ValidationError(`«${hora}» no es una hora válida.`);
  return hh * 60 + mm;
}

/** **Configurar un programa.** Sólo los propietarios. */
export async function guardarPrograma(
  user: AuthUser,
  input: ProgramaInput,
  scheduleId?: string,
): Promise<{ id: string; creado: boolean }> {
  await exigirPermiso(user, PERMISSIONS.STOCKERP_AUDITORIA_PROGRAMAR, {
    entityId: scheduleId,
    detalle: 'configurar un programa de auditorías',
  });

  const nombre = input.nombre.trim();
  if (nombre.length < 3) {
    throw new ValidationError('Ponele un nombre al programa: después hay que poder reconocerlo.');
  }

  const desde = minutosDe(input.desde ?? '09:00', 'La hora de inicio');
  const hasta = minutosDe(input.hasta ?? '18:00', 'La hora de fin');
  if (hasta < desde) {
    throw new ValidationError('La franja termina antes de empezar.');
  }
  /*
   * Una franja de menos de una hora no deja margen para sortear: la tarea
   * aparecería casi siempre a la misma hora, que es justo lo que la
   * programación evita.
   */
  if (hasta - desde < 60) {
    throw new ValidationError(
      'La franja tiene que ser de al menos una hora. Con una franja más corta la tarea aparece siempre a la misma hora y el recuento se vuelve previsible.',
    );
  }

  const dias = [...new Set(input.diasDeLaSemana ?? [])].filter((d) => d >= 0 && d <= 6);

  const cuantos = input.articulosPorAuditoria ?? null;
  if (input.alcance !== 'INVENTARIO_COMPLETO' && input.seleccion !== 'FIJA') {
    if (!cuantos || cuantos < 1) {
      throw new ValidationError('Decí cuántos artículos tiene que mandar a contar cada vez.');
    }
  }
  if (cuantos !== null && cuantos > 200) {
    throw new ValidationError(
      'Doscientos artículos es más de lo que alguien cuenta en un turno. Si querés el inventario entero, elegí ese alcance.',
    );
  }

  const fijos = input.seleccion === 'FIJA' ? [...new Set(input.productIds ?? [])] : [];
  if (input.seleccion === 'FIJA' && fijos.length === 0) {
    throw new ValidationError('Con selección fija hay que elegir los artículos.');
  }

  if (input.branchId) {
    const b = await prisma.branch.findUnique({ where: { id: input.branchId } });
    if (!b) throw new NotFoundError('Esa sucursal no existe.');
  }

  if (input.assignedToId) {
    const persona = await prisma.user.findUnique({
      where: { id: input.assignedToId },
      select: { branchId: true, name: true, role: { select: { scopeAllBranches: true } } },
    });
    if (!persona) throw new NotFoundError('Esa persona no existe.');

    /*
     * Un programa de TODAS las sucursales asignado a una persona de UNA no
     * puede funcionar: cada ocurrencia crearía una auditoría por local y todas
     * menos la suya se rechazarían por asignarle una sucursal a la que no
     * entra. El programa quedaría prendido generando errores en silencio, que
     * es peor que no dejarlo crear.
     */
    if (!input.branchId && !persona.role.scopeAllBranches && persona.branchId) {
      throw new ValidationError(
        `Este programa alcanza a todas las sucursales, pero ${persona.name} trabaja en una sola. Elegí esa sucursal, o dejá el recuento para el turno de cada local.`,
      );
    }
    if (
      input.branchId &&
      !persona.role.scopeAllBranches &&
      persona.branchId &&
      persona.branchId !== input.branchId
    ) {
      throw new ValidationError(`${persona.name} no trabaja en esa sucursal.`);
    }
  }

  const datos = {
    name: nombre,
    branchId: input.branchId ?? null,
    scope: input.alcance,
    familyId: input.alcance === 'FAMILIA' ? (input.familyId ?? null) : null,
    category: input.alcance === 'RUBRO' ? (input.category ?? null) : null,
    selection: input.seleccion,
    articlesPerAudit: cuantos,
    frequency: input.frecuencia,
    daysOfWeek: dias,
    windowStartMinute: desde,
    windowEndMinute: hasta,
    dueHours: input.plazoHoras ?? null,
    assignedToId: input.assignedToId ?? null,
    note: input.nota?.trim() || null,
  };

  const guardado = scheduleId
    ? await prisma.stockAuditSchedule.update({ where: { id: scheduleId }, data: datos })
    : await prisma.stockAuditSchedule.create({ data: { ...datos, createdById: user.id } });

  if (input.seleccion === 'FIJA') {
    await prisma.stockAuditScheduleItem.deleteMany({ where: { scheduleId: guardado.id } });
    await prisma.stockAuditScheduleItem.createMany({
      data: fijos.map((productId) => ({ scheduleId: guardado.id, productId })),
      skipDuplicates: true,
    });
  }

  await recordAudit({
    userId: user.id,
    action: AUDIT_ACTIONS.STOCKERP_PROGRAMA_CONFIGURADO,
    entity: 'StockAuditSchedule',
    entityId: guardado.id,
    after: { ...datos, articulosFijos: fijos.length },
  });

  return { id: guardado.id, creado: !scheduleId };
}

/** Encender o apagar un programa. */
export async function cambiarEstadoDelPrograma(
  user: AuthUser,
  scheduleId: string,
  activo: boolean,
): Promise<{ activo: boolean }> {
  await exigirPermiso(user, PERMISSIONS.STOCKERP_AUDITORIA_PROGRAMAR, {
    entityId: scheduleId,
    detalle: activo ? 'encender un programa' : 'apagar un programa',
  });
  const p = await prisma.stockAuditSchedule.findUnique({ where: { id: scheduleId } });
  if (!p) throw new NotFoundError('Ese programa no existe.');

  await prisma.stockAuditSchedule.update({ where: { id: p.id }, data: { active: activo } });
  await recordAudit({
    userId: user.id,
    action: AUDIT_ACTIONS.STOCKERP_PROGRAMA_CONFIGURADO,
    entity: 'StockAuditSchedule',
    entityId: p.id,
    before: { activo: p.active },
    after: { activo },
  });
  return { activo };
}

export interface ProgramaListado {
  id: string;
  nombre: string;
  activo: boolean;
  sucursal: string | null;
  alcance: StockAuditScope;
  seleccion: StockAuditSelection;
  articulosPorAuditoria: number | null;
  frecuencia: StockAuditFrequency;
  diasDeLaSemana: number[];
  franja: string;
  plazoHoras: number | null;
  asignadoA: string | null;
  nota: string | null;
  /** Cuántas veces generó, y cuántas de esas se enviaron. */
  generadas: number;
  enviadas: number;
}

/** Los programas configurados. Sólo los propietarios. */
export async function programas(user: AuthUser): Promise<ProgramaListado[]> {
  await exigirPermiso(user, PERMISSIONS.STOCKERP_AUDITORIA_PROGRAMAR, {
    detalle: 'ver los programas de auditoría',
  });

  const filas = await prisma.stockAuditSchedule.findMany({
    include: {
      branch: { select: { name: true } },
      assignedTo: { select: { name: true } },
      runs: {
        where: { status: 'GENERADA' },
        select: { request: { select: { status: true } } },
      },
    },
    orderBy: [{ active: 'desc' }, { createdAt: 'desc' }],
  });

  const hhmm = (m: number) =>
    `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;

  return filas.map((p) => ({
    id: p.id,
    nombre: p.name,
    activo: p.active,
    sucursal: p.branch?.name ?? null,
    alcance: p.scope,
    seleccion: p.selection,
    articulosPorAuditoria: p.articlesPerAudit,
    frecuencia: p.frequency,
    diasDeLaSemana: p.daysOfWeek,
    franja: `${hhmm(p.windowStartMinute)} a ${hhmm(p.windowEndMinute)}`,
    plazoHoras: p.dueHours,
    asignadoA: p.assignedTo?.name ?? null,
    nota: p.note,
    generadas: p.runs.length,
    enviadas: p.runs.filter(
      (r) => r.request?.status === 'ENVIADA' || r.request?.status === 'CERRADA',
    ).length,
  }));
}

/* ========================================================================== *
 * El riesgo: qué conviene mirar
 * ========================================================================== */

export interface ArticuloRiesgoso {
  productId: string;
  plu: string;
  articulo: string;
  /** Cuántas veces dio diferencia fuera de lo tolerado en el período mirado. */
  diferencias: number;
  /** Lo que se perdió, valorizado al costo. Positivo: es una pérdida. */
  perdidaAlCosto: string | null;
  /** Lo que hay hoy en la góndola, al costo. */
  valorEnGondola: string | null;
  /** El puntaje con el que se ordenó. Sólo para explicar el orden. */
  puntaje: string;
}

/**
 * **Qué artículos conviene auditar.**
 *
 * Tres señales, y las tres dicen algo distinto:
 *
 * - **Diferencias recurrentes.** Un artículo que viene dando diferencias es el
 *   que más información aporta: o se está perdiendo, o se está cargando mal, y
 *   las dos cosas conviene saberlas.
 * - **Pérdidas significativas.** No es lo mismo que falte medio kilo de pan
 *   que medio kilo de jamón crudo. La plata perdida ordena mejor que la
 *   cantidad.
 * - **Valor en góndola.** Lo que todavía no dio problemas pero tiene mucha
 *   plata parada: si ahí hay un faltante que nadie vio, es el más caro.
 *
 * Se suman normalizadas y con peso, y **el puntaje se devuelve** para que el
 * orden se pueda explicar. Un sistema que dice «auditá esto» sin decir por qué
 * no se usa dos veces.
 */
export async function articulosRiesgosos(
  user: AuthUser,
  opciones: { branchId?: string | null; desdeDias?: number; limite?: number } = {},
): Promise<ArticuloRiesgoso[]> {
  await exigirPermiso(user, PERMISSIONS.STOCKERP_AUDITORIA_PROGRAMAR, {
    detalle: 'ver las sugerencias de auditoría',
  });
  return calcularRiesgo(opciones);
}

async function calcularRiesgo(
  opciones: { branchId?: string | null; desdeDias?: number; limite?: number } = {},
): Promise<ArticuloRiesgoso[]> {
  const desde = addDays(ahora(), -(opciones.desdeDias ?? 90));
  const limite = opciones.limite ?? 20;

  const alertas = await prisma.stockAuditAlert.findMany({
    where: {
      createdAt: { gte: desde },
      ...(opciones.branchId ? { branchId: opciones.branchId } : {}),
      classification: { in: ['FALTANTE_FUERA_DE_TOLERANCIA', 'SOBRANTE_ANORMAL'] },
    },
    include: { product: { select: { internalCode: true, normalizedName: true } } },
  });

  const saldos = await prisma.stockBalance.findMany({
    where: {
      quantity: { gt: 0 },
      ...(opciones.branchId ? { branchId: opciones.branchId } : {}),
    },
    select: { productId: true, quantity: true },
  });

  const articulos = [
    ...new Set([...alertas.map((a) => a.productId), ...saldos.map((s) => s.productId)]),
  ];
  if (articulos.length === 0) return [];
  const costos = await getLatestCosts(articulos);

  const nombres = new Map(
    alertas.map((a) => [a.productId, { plu: a.plu, nombre: a.product.normalizedName }]),
  );
  const faltantes = await prisma.product.findMany({
    where: { id: { in: articulos.filter((id) => !nombres.has(id)) } },
    select: { id: true, internalCode: true, normalizedName: true },
  });
  for (const p of faltantes) {
    nombres.set(p.id, { plu: p.internalCode, nombre: p.normalizedName });
  }

  const porArticulo = new Map<
    string,
    { diferencias: number; perdida: Decimal; enGondola: Decimal }
  >();
  const vacio = () => ({ diferencias: 0, perdida: new Decimal(0), enGondola: new Decimal(0) });

  for (const a of alertas) {
    const x = porArticulo.get(a.productId) ?? vacio();
    x.diferencias += 1;
    /*
     * Sólo lo que FALTA suma pérdida. Un sobrante también es un problema, pero
     * no es plata perdida, y sumarlo con signo lo haría cancelar un faltante
     * del mes anterior, que es exactamente lo que no se quiere.
     */
    if (a.valueAtCost && a.valueAtCost.toString().startsWith('-')) {
      x.perdida = x.perdida.plus(new Decimal(a.valueAtCost.toString()).abs());
    }
    porArticulo.set(a.productId, x);
  }

  for (const s of saldos) {
    const costo = costos.get(s.productId)?.unitCost;
    if (!costo) continue;
    const x = porArticulo.get(s.productId) ?? vacio();
    x.enGondola = x.enGondola.plus(new Decimal(s.quantity.toString()).times(costo));
    porArticulo.set(s.productId, x);
  }

  const maxDif = Math.max(1, ...[...porArticulo.values()].map((x) => x.diferencias));
  const maxPerdida = [...porArticulo.values()].reduce(
    (m, x) => (x.perdida.gt(m) ? x.perdida : m),
    new Decimal(1),
  );
  const maxGondola = [...porArticulo.values()].reduce(
    (m, x) => (x.enGondola.gt(m) ? x.enGondola : m),
    new Decimal(1),
  );

  const filas: ArticuloRiesgoso[] = [];
  for (const [productId, x] of porArticulo) {
    /*
     * Los pesos: la recurrencia pesa más que el monto, y el monto más que lo
     * que hay en góndola. Un artículo que falla seguido es un problema abierto;
     * uno con mucha plata parada es sólo una exposición.
     */
    const puntaje = new Decimal(x.diferencias)
      .dividedBy(maxDif)
      .times('0.5')
      .plus(x.perdida.dividedBy(maxPerdida).times('0.3'))
      .plus(x.enGondola.dividedBy(maxGondola).times('0.2'));

    const n = nombres.get(productId);
    filas.push({
      productId,
      plu: n?.plu ?? '',
      articulo: n?.nombre ?? '',
      diferencias: x.diferencias,
      perdidaAlCosto: x.perdida.isZero() ? null : x.perdida.toDecimalPlaces(2).toString(),
      valorEnGondola: x.enGondola.isZero() ? null : x.enGondola.toDecimalPlaces(2).toString(),
      puntaje: puntaje.toDecimalPlaces(4).toString(),
    });
  }

  filas.sort((a, b) => new Decimal(b.puntaje).comparedTo(new Decimal(a.puntaje)));
  return filas.slice(0, limite);
}

/* ========================================================================== *
 * El reloj
 * ========================================================================== */

export interface ResumenDelReloj {
  dia: string;
  planificadas: number;
  generadas: number;
  omitidas: { programa: string; motivo: string }[];
}

/**
 * **El reloj de las auditorías programadas.**
 *
 * Lo despierta un pedido —no hay proceso de fondo: Render corre una aplicación
 * web—, igual que el envío a Contabilidad. Se puede llamar cien veces por día
 * sin consecuencias: `(scheduleId, forDate)` es único, así que cada programa
 * planifica una sola ocurrencia por día, y una ocurrencia genera una sola
 * auditoría.
 *
 * **Si nadie lo llama, no pasa nada malo.** Los programas quedan sin correr y
 * las auditorías manuales siguen funcionando igual. Lo que no puede pasar es
 * que una llamada de más duplique trabajo.
 */
export async function correrElRelojDeAuditorias(): Promise<ResumenDelReloj> {
  const dia = arTodayISO();
  const momento = ahora();
  const omitidas: { programa: string; motivo: string }[] = [];
  let planificadas = 0;
  let generadas = 0;

  const activos = await prisma.stockAuditSchedule.findMany({
    where: { active: true },
    include: { items: { select: { productId: true } } },
  });

  /* 1. Planificar lo de hoy. */
  for (const p of activos) {
    const programa: Programa = {
      id: p.id,
      frequency: p.frequency,
      daysOfWeek: p.daysOfWeek,
      windowStartMinute: p.windowStartMinute,
      windowEndMinute: p.windowEndMinute,
    };
    if (!leTocaHoy(programa, dia)) continue;

    const minuto = minutoSorteado(programa, dia);
    const hora = `${String(Math.floor(minuto / 60)).padStart(2, '0')}:${String(minuto % 60).padStart(2, '0')}`;
    /*
     * `createMany` con `skipDuplicates` y no un create dentro de un try: a
     * partir del segundo disparo del día la fila ya está, y eso es lo normal,
     * no un error. Atraparlo funcionaba igual pero dejaba una excepción de
     * base por cada programa y por cada disparo en los registros, que después
     * hay que explicarle a alguien que mire los logs.
     */
    const { count } = await prisma.stockAuditScheduleRun.createMany({
      data: [
        {
          scheduleId: p.id,
          forDate: dia,
          scheduledAt: instanteDesdeHoraArgentina(dia, hora),
          status: 'PLANIFICADA' as const,
        },
      ],
      skipDuplicates: true,
    });
    planificadas += count;
  }

  /* 2. Generar lo que ya le llegó la hora. */
  const pendientes = await prisma.stockAuditScheduleRun.findMany({
    where: { status: 'PLANIFICADA', scheduledAt: { lte: momento } },
    include: {
      schedule: { include: { items: { select: { productId: true } } } },
    },
    orderBy: { scheduledAt: 'asc' },
  });

  for (const run of pendientes) {
    const r = await generarDeUnaOcurrencia(run.id);
    if (r.generada) generadas += 1;
    else omitidas.push({ programa: run.schedule.name, motivo: r.motivo ?? 'sin motivo' });
  }

  return { dia, planificadas, generadas, omitidas };
}

/**
 * Crea la auditoría de una ocurrencia planificada.
 *
 * El usuario que figura como solicitante es quien configuró el programa: la
 * decisión de auditar fue suya cuando lo creó, y la auditoría tiene que poder
 * decir de quién salió. Si ese usuario ya no está, queda el primer propietario
 * con permiso de pedir auditorías; y si no hay ninguno, la ocurrencia se omite
 * con su motivo en vez de inventar un autor.
 */
async function generarDeUnaOcurrencia(
  runId: string,
): Promise<{ generada: boolean; motivo?: string }> {
  const run = await prisma.stockAuditScheduleRun.findUnique({
    where: { id: runId },
    include: { schedule: { include: { items: { select: { productId: true } } } } },
  });
  if (!run || run.status !== 'PLANIFICADA') return { generada: false, motivo: 'ya resuelta' };

  const p = run.schedule;
  const omitir = async (motivo: string) => {
    await prisma.stockAuditScheduleRun.update({
      where: { id: run.id },
      data: { status: 'OMITIDA', skipReason: motivo },
    });
    return { generada: false as const, motivo };
  };

  const autor = await quienPide(p.createdById);
  if (!autor) {
    return omitir(
      'no hay ningún usuario con permiso para pedir auditorías: el programa no puede pedir en nombre de nadie',
    );
  }

  const sucursales = p.branchId
    ? [p.branchId]
    : (await prisma.branch.findMany({ select: { id: true } })).map((b) => b.id);
  if (sucursales.length === 0) return omitir('no hay sucursales');

  /*
   * Una auditoría por sucursal alcanzada, y la primera que se cree queda
   * enlazada a la ocurrencia. Con `branchId` nulo el programa alcanza a todas,
   * y cada local cuenta lo suyo: una sola auditoría con artículos de tres
   * sucursales no la podría hacer nadie.
   */
  let primera: string | null = null;
  const motivos: string[] = [];

  for (const branchId of sucursales) {
    const articulos = await articulosDelPrograma(p, branchId, run.forDate);
    if (articulos.length === 0) {
      motivos.push(`${branchId}: no hay artículos que contar`);
      continue;
    }
    try {
      const { id } = await solicitarAuditoria(autor, {
        branchId,
        alcance: 'ARTICULOS',
        productIds: articulos,
        assignedToId: p.assignedToId ?? null,
        programadaPara: run.scheduledAt,
        venceEl: p.dueHours
          ? new Date(run.scheduledAt.getTime() + p.dueHours * 3_600_000)
          : null,
        /*
         * La nota del programa viaja tal cual. Lo que NO viaja es nada que
         * diga que esto salió de un programa, ni cada cuánto, ni por qué estos
         * artículos: desde el lado del que cuenta, una programada y una pedida
         * a mano son iguales.
         */
        nota: p.note,
      });
      primera ??= id;
    } catch (e) {
      motivos.push(`${branchId}: ${e instanceof Error ? e.message : 'no se pudo'}`);
    }
  }

  if (!primera) return omitir(motivos.join('; ') || 'no se pudo crear ninguna auditoría');

  await prisma.stockAuditScheduleRun.update({
    where: { id: run.id },
    data: {
      status: 'GENERADA',
      requestId: primera,
      generatedAt: ahora(),
      skipReason: motivos.length > 0 ? motivos.join('; ') : null,
    },
  });
  await recordAudit({
    userId: autor.id,
    action: AUDIT_ACTIONS.STOCKERP_AUDITORIA_PROGRAMADA_GENERADA,
    entity: 'StockAuditScheduleRun',
    entityId: run.id,
    after: { programa: p.name, dia: run.forDate, auditoria: primera, parciales: motivos },
  });
  return { generada: true };
}

/**
 * El propietario en cuyo nombre pide el programa.
 *
 * Primero quien lo configuró: la decisión de auditar fue suya cuando lo creó, y
 * la auditoría tiene que poder decir de quién salió. Si ya no está o perdió el
 * permiso, cualquier otro que lo tenga; y si no hay ninguno, null, y la
 * ocurrencia se omite con su motivo en vez de inventar un autor.
 */
async function quienPide(createdById: string | null): Promise<AuthUser | null> {
  const candidatos = await prisma.user.findMany({
    where: { active: true },
    include: { role: true, branch: { select: { name: true } } },
  });
  const puedePedir = candidatos.filter((u) =>
    u.role.permissions.includes(PERMISSIONS.STOCKERP_RECUENTO_SOLICITAR),
  );
  const elegido = puedePedir.find((u) => u.id === createdById) ?? puedePedir[0];
  if (!elegido) return null;

  return {
    id: elegido.id,
    email: elegido.email,
    name: elegido.name,
    branchId: elegido.branchId,
    branchName: elegido.branch?.name ?? null,
    roleId: elegido.roleId,
    roleCode: elegido.role.code,
    roleName: elegido.role.name,
    permissions: elegido.role.permissions,
    scopeAllBranches: elegido.role.scopeAllBranches,
    mustChangePassword: false,
  };
}

/** Qué artículos manda a contar esta ocurrencia, en esta sucursal. */
async function articulosDelPrograma(
  p: {
    id: string;
    scope: StockAuditScope;
    familyId: string | null;
    category: string | null;
    selection: StockAuditSelection;
    articlesPerAudit: number | null;
    items: { productId: string }[];
  },
  branchId: string,
  forDate: string,
): Promise<string[]> {
  if (p.selection === 'FIJA') return p.items.map((i) => i.productId);

  /*
   * El universo: lo que esa sucursal maneja de verdad. Un artículo que el local
   * no trabaja no se puede contar, y pedirlo sería mandar a buscar algo que no
   * está.
   */
  const donde =
    p.scope === 'FAMILIA'
      ? { familyId: p.familyId ?? '__sin_familia__' }
      : p.scope === 'RUBRO'
        ? { category: p.category ?? '__sin_rubro__' }
        : {};

  const universo = await prisma.product.findMany({
    where: {
      active: true,
      stockConfig: { status: 'APROBADA' },
      stockActivations: { some: { branchId, state: 'ACTIVO' } },
      ...donde,
    },
    select: { id: true },
    orderBy: { internalCode: 'asc' },
  });
  const ids = universo.map((u) => u.id);
  if (ids.length === 0) return [];

  /*
   * **El alcance dice de dónde se elige; la selección, cómo.** Y
   * `articlesPerAudit` dice cuántos, siempre: con alcance completo y un número,
   * son ESE número al azar de todo el inventario, que es el caso más común de
   * una auditoría sorpresa. Contar el inventario entero es dejar el número
   * vacío.
   *
   * La primera versión devolvía el universo completo apenas el alcance era
   * INVENTARIO_COMPLETO, ignorando el número: un programa configurado para
   * mandar a contar tres artículos mandaba los doscientos del local, todos los
   * días. El campo tiene que significar lo mismo en los cuatro alcances.
   */
  if (p.articlesPerAudit === null) return ids;

  const cuantos = p.articlesPerAudit;

  if (p.selection === 'POR_RIESGO') {
    const riesgosos = await calcularRiesgo({ branchId, limite: cuantos * 3 });
    const enUniverso = riesgosos.map((r) => r.productId).filter((id) => ids.includes(id));
    /*
     * Si el riesgo no alcanza a llenar la lista —porque todavía no hay
     * historia—, se completa al azar. Una auditoría por riesgo que manda a
     * contar dos artículos el primer mes no sirve para nada.
     */
    if (enUniverso.length >= cuantos) return enUniverso.slice(0, cuantos);
    const resto = ids.filter((id) => !enUniverso.includes(id));
    return [
      ...enUniverso,
      ...elegirAlAzar(resto, cuantos - enUniverso.length, `${p.id}:${forDate}:${branchId}`),
    ];
  }

  return elegirAlAzar(ids, cuantos, `${p.id}:${forDate}:${branchId}`);
}

/** Para las pruebas y para el disparo a mano desde la pantalla. */
export async function generarOcurrencia(runId: string) {
  return generarDeUnaOcurrencia(runId);
}

/** Las próximas ocurrencias planificadas. Sólo propietarios. */
export async function proximasOcurrencias(user: AuthUser): Promise<
  { id: string; programa: string; dia: string; cuando: Date; estado: string; motivo: string | null }[]
> {
  await exigirPermiso(user, PERMISSIONS.STOCKERP_AUDITORIA_PROGRAMAR, {
    detalle: 'ver el calendario de auditorías',
  });
  const filas = await prisma.stockAuditScheduleRun.findMany({
    include: { schedule: { select: { name: true } } },
    orderBy: { scheduledAt: 'desc' },
    take: 50,
  });
  return filas.map((r) => ({
    id: r.id,
    programa: r.schedule.name,
    dia: r.forDate,
    cuando: r.scheduledAt,
    estado: r.status,
    motivo: r.skipReason,
  }));
}

/** El alcance por sucursal del usuario, para la pantalla. */
export function sucursalesVisibles(user: AuthUser) {
  return branchScopeFilter(user);
}

/** Hoy en hora argentina, para la pantalla y las pruebas. */
export function diaDeHoy(): string {
  return toISODate(new Date(arTodayISO()));
}
