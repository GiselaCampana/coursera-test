import 'server-only';
import { prisma } from '@/lib/db';
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from '@/lib/errors';
import { PERMISSIONS } from '@/lib/auth/permissions';
import { branchScopeFilter, hasPermission, type AuthUser } from '@/lib/auth/session';
import { Decimal } from '@/lib/money';
import { ahora } from '@/lib/datetime';
import { AUDIT_ACTIONS, recordAudit } from './audit';
import { cantidadValida, contextoDe } from './stock-erp-correcciones';
import { generarAlertasDeAuditoria } from './stock-erp-auditoria-alertas';
import type { StockAuditScope, StockUnit } from '@prisma/client';

/**
 * # Auditoría ciega de existencias
 *
 * **La regla que sostiene el archivo entero: el que cuenta no sabe qué le
 * tiene que dar.**
 *
 * De ahí sale todo lo demás. El empleado no abre recuentos, los recibe; no
 * elige qué contar ni cuándo; y lo que ve mientras cuenta es el artículo, su
 * PLU, su foto si la hay, la unidad y un campo vacío. Ni saldo esperado, ni
 * diferencia, ni lo que dio la vez pasada, ni tolerancias, ni costos.
 *
 * ## Por qué el corte vive acá y no en la pantalla
 *
 * Porque una pantalla que no dibuja un dato igual lo recibió. Si el servicio
 * devolviera el saldo esperado y la pantalla lo escondiera, ese número estaría
 * en la respuesta de la API, en el HTML, y en cualquier exportación que alguien
 * agregue el mes que viene. El tipo que devuelve `verAuditoria` para el que
 * cuenta —`AuditoriaParaContar`— no TIENE los campos: no se puede filtrar mal
 * algo que no existe.
 *
 * Por eso tampoco se reutiliza `verRecuento` de correcciones, que sí trae
 * `saldoEsperado` y `diferencia` en cada línea. Es la misma tabla por abajo y
 * son dos vistas distintas por arriba, que es exactamente lo que hay que
 * separar.
 *
 * ## Lo que sí se reutiliza
 *
 * Las tablas `stock_count_session` y `stock_count_line`, el cálculo de la
 * diferencia contra el saldo bloqueado, el ajuste con su asiento y su clave de
 * idempotencia, y `contextoDe` con las reglas de qué se puede contar en qué
 * sucursal. Stock ERP sigue siendo la única fuente de existencias: acá no se
 * guarda ningún inventario propio.
 *
 * ## Lo que NO hace este archivo
 *
 * Enviar la auditoría **no mueve el stock**. Ni un gramo. La resolución
 * —aceptar, pedir recuento nuevo, clasificar la diferencia, aprobar el ajuste—
 * es de los propietarios y vive en `stock-erp-auditoria-resolucion.ts`, junto
 * con las tolerancias de `stock-erp-tolerancias.ts`. Son archivos separados por
 * la misma razón por la que son dos vistas: lo que cada lado puede ver tiene
 * que poder leerse sin tener el otro lado adelante.
 */

/* ========================================================================== *
 * Lo que ve el que cuenta
 * ========================================================================== */

/**
 * Un artículo de la lista, tal como lo recibe quien cuenta.
 *
 * Mirá lo que **no** está, que es lo importante: no hay saldo esperado, no hay
 * diferencia, no hay resultado anterior, no hay tolerancia, no hay costo ni
 * valorización. `cantidadContada` es lo que esa persona escribió, no una
 * referencia: se devuelve para que pueda volver a la pantalla y ver qué cargó.
 */
export interface ArticuloParaContar {
  productId: string;
  plu: string;
  articulo: string;
  /** La foto que publica Control de Stock, si ese artículo tiene. */
  imagenUrl: string | null;
  unidad: StockUnit;
  /** Lo que esta persona escribió, o null si todavía no contó este artículo. */
  cantidadContada: string | null;
  observaciones: string | null;
  /** Por qué este artículo no se puede contar acá, si es el caso. */
  impedimentos: string[];
}

/** La auditoría completa, como la ve quien la tiene que hacer. */
export interface AuditoriaParaContar {
  id: string;
  sucursal: string;
  branchId: string;
  /** Lo que los propietarios escribieron, tal cual. Nunca un número esperado. */
  nota: string | null;
  programadaPara: Date;
  venceEl: Date | null;
  estado: 'PENDIENTE' | 'EN_CURSO' | 'ENVIADA' | 'CERRADA' | 'ANULADA';
  articulos: ArticuloParaContar[];
  /** Avance: cuántos de los pedidos ya tienen cantidad cargada. */
  contados: number;
  total: number;
}

/* ========================================================================== *
 * Permisos
 * ========================================================================== */

async function exigirPermiso(
  user: AuthUser,
  permiso: string,
  contexto: { entity: string; entityId?: string; detalle?: string },
): Promise<void> {
  if (hasPermission(user, permiso)) return;
  await recordAudit({
    userId: user.id,
    action: AUDIT_ACTIONS.STOCKERP_INTENTO_RECHAZADO,
    entity: contexto.entity,
    entityId: contexto.entityId,
    after: { permiso, detalle: contexto.detalle ?? null },
  });
  throw new ForbiddenError('Tu usuario no tiene permiso para hacer esto.');
}

/* ========================================================================== *
 * Pedir una auditoría — propietarios
 * ========================================================================== */

export interface SolicitudDeAuditoria {
  branchId: string;
  alcance: StockAuditScope;
  /** Con alcance ARTICULOS, cuáles. Con los otros, se resuelve solo. */
  productIds?: string[];
  familyId?: string | null;
  category?: string | null;
  /** A quién. Sin esto, queda para el personal del turno de esa sucursal. */
  assignedToId?: string | null;
  programadaPara: Date;
  venceEl?: Date | null;
  nota?: string | null;
}

/**
 * Resuelve el alcance a una lista concreta de artículos.
 *
 * Se resuelve **al pedir** y se guarda, no se recalcula al contar: si mañana
 * alguien mueve un artículo de familia, la auditoría que ya se pidió tiene que
 * seguir siendo la que se pidió. Una lista que cambia sola no se puede auditar.
 */
async function articulosDelAlcance(input: SolicitudDeAuditoria): Promise<string[]> {
  if (input.alcance === 'ARTICULOS') {
    const pedidos = [...new Set(input.productIds ?? [])];
    if (pedidos.length === 0) {
      throw new ValidationError('Elegí al menos un artículo para contar.');
    }
    const existen = await prisma.product.findMany({
      where: { id: { in: pedidos } },
      select: { id: true },
    });
    if (existen.length !== pedidos.length) {
      throw new ValidationError('Alguno de los artículos elegidos no existe.');
    }
    return pedidos;
  }

  const donde =
    input.alcance === 'FAMILIA'
      ? { familyId: input.familyId ?? '__sin_familia__' }
      : input.alcance === 'RUBRO'
        ? { category: input.category ?? '__sin_rubro__' }
        : {};

  const encontrados = await prisma.product.findMany({
    where: { active: true, stockConfig: { status: 'APROBADA' }, ...donde },
    select: { id: true },
    orderBy: { internalCode: 'asc' },
  });
  if (encontrados.length === 0) {
    throw new ValidationError(
      'Ese alcance no alcanza a ningún artículo con unidad de existencia aprobada. No se pide una auditoría vacía.',
    );
  }
  return encontrados.map((p) => p.id);
}

/**
 * **Pedir una auditoría.** Sólo los propietarios.
 *
 * Crea la solicitud, su lista de artículos y el recuento vacío que la va a
 * recibir. El recuento se crea acá y no al contar para que exista desde el
 * principio una sola cosa a la que referirse, y para que un recuento nunca
 * pueda aparecer sin una solicitud detrás.
 */
export async function solicitarAuditoria(
  user: AuthUser,
  input: SolicitudDeAuditoria,
): Promise<{ id: string; articulos: number }> {
  await exigirPermiso(user, PERMISSIONS.STOCKERP_RECUENTO_SOLICITAR, {
    entity: 'StockAuditRequest',
    detalle: 'pedir una auditoría de existencias',
  });

  const sucursal = await prisma.branch.findUnique({
    where: { id: input.branchId },
    select: { id: true, name: true },
  });
  if (!sucursal) throw new NotFoundError('Esa sucursal no existe.');

  if (input.assignedToId) {
    const persona = await prisma.user.findUnique({
      where: { id: input.assignedToId },
      select: { branchId: true, role: { select: { scopeAllBranches: true } } },
    });
    if (!persona) throw new NotFoundError('Esa persona no existe.');
    /*
     * Asignarle a alguien una auditoría de una sucursal que no es la suya sería
     * mandarlo a contar una heladera a la que no entra.
     */
    if (!persona.role.scopeAllBranches && persona.branchId !== input.branchId) {
      throw new ValidationError(
        `Esa persona no trabaja en ${sucursal.name}: no se le puede asignar una auditoría de ahí.`,
      );
    }
  }

  const productIds = await articulosDelAlcance(input);

  const creada = await prisma.$transaction(async (tx) => {
    const sesion = await tx.stockCountSession.create({
      data: {
        branchId: input.branchId,
        name: `Auditoría ${sucursal.name} ${input.programadaPara.toISOString().slice(0, 10)}`,
        kind: 'RECUENTO',
        status: 'ABIERTA',
        createdById: user.id,
      },
    });
    return tx.stockAuditRequest.create({
      data: {
        branchId: input.branchId,
        scope: input.alcance,
        familyId: input.alcance === 'FAMILIA' ? (input.familyId ?? null) : null,
        category: input.alcance === 'RUBRO' ? (input.category ?? null) : null,
        assignedToId: input.assignedToId ?? null,
        scheduledFor: input.programadaPara,
        dueAt: input.venceEl ?? null,
        note: input.nota?.trim() || null,
        requestedById: user.id,
        sessionId: sesion.id,
        items: { create: productIds.map((productId) => ({ productId })) },
      },
    });
  });

  await recordAudit({
    userId: user.id,
    action: AUDIT_ACTIONS.STOCKERP_AUDITORIA_SOLICITADA,
    entity: 'StockAuditRequest',
    entityId: creada.id,
    after: {
      sucursal: input.branchId,
      alcance: input.alcance,
      articulos: productIds.length,
      asignadaA: input.assignedToId ?? 'el turno',
      programadaPara: input.programadaPara.toISOString(),
    },
  });

  return { id: creada.id, articulos: productIds.length };
}

/* ========================================================================== *
 * Contar — perfil operativo
 * ========================================================================== */

/**
 * ¿Esta auditoría es de esta persona?
 *
 * Dos condiciones, y las dos hacen falta. La sucursal, porque alguien de Devoto
 * no cuenta la heladera de Pueyrredón. Y la asignación: si tiene dueño, es de
 * su dueño; si no lo tiene, es del turno, o sea de cualquiera de esa sucursal.
 */
function esSuya(user: AuthUser, solicitud: { branchId: string; assignedToId: string | null }) {
  const alcance = branchScopeFilter(user);
  if (alcance.branchId && solicitud.branchId !== alcance.branchId) return false;
  if (solicitud.assignedToId && solicitud.assignedToId !== user.id) {
    /* Quien ve todas las sucursales —un propietario— puede mirar cualquiera. */
    return user.scopeAllBranches;
  }
  return true;
}

/** Las auditorías que esta persona tiene para hacer. */
export async function misAuditorias(user: AuthUser): Promise<
  {
    id: string;
    sucursal: string;
    programadaPara: Date;
    venceEl: Date | null;
    estado: string;
    total: number;
    contados: number;
  }[]
> {
  await exigirPermiso(user, PERMISSIONS.STOCKERP_RECUENTO_CONTAR, {
    entity: 'StockAuditRequest',
    detalle: 'ver las auditorías asignadas',
  });

  const solicitudes = await prisma.stockAuditRequest.findMany({
    where: {
      ...branchScopeFilter(user),
      status: { in: ['PENDIENTE', 'EN_CURSO'] },
      ...(user.scopeAllBranches ? {} : { OR: [{ assignedToId: user.id }, { assignedToId: null }] }),
    },
    include: {
      branch: { select: { name: true } },
      items: { select: { productId: true } },
      session: { select: { countLines: { select: { productId: true } } } },
    },
    orderBy: [{ scheduledFor: 'asc' }],
  });

  return solicitudes.map((s) => {
    const contados = new Set(s.session?.countLines.map((l) => l.productId) ?? []);
    return {
      id: s.id,
      sucursal: s.branch.name,
      programadaPara: s.scheduledFor,
      venceEl: s.dueAt,
      estado: s.status,
      total: s.items.length,
      contados: s.items.filter((i) => contados.has(i.productId)).length,
    };
  });
}

/**
 * **La vista ciega.** Lo que ve el que cuenta, y nada más.
 *
 * Devuelve `AuditoriaParaContar`, que no tiene dónde guardar un saldo esperado
 * ni una diferencia. No es que se filtren: no existen en el tipo.
 */
export async function verAuditoriaParaContar(
  user: AuthUser,
  requestId: string,
): Promise<AuditoriaParaContar> {
  await exigirPermiso(user, PERMISSIONS.STOCKERP_RECUENTO_CONTAR, {
    entity: 'StockAuditRequest',
    entityId: requestId,
    detalle: 'abrir una auditoría para contar',
  });

  const solicitud = await prisma.stockAuditRequest.findUnique({
    where: { id: requestId },
    include: {
      branch: { select: { name: true } },
      items: {
        include: {
          product: {
            select: { id: true, internalCode: true, normalizedName: true, imageUrl: true },
          },
        },
      },
      session: { select: { id: true, countLines: true } },
    },
  });
  /*
   * «No existe» y no «no podés»: para quien no tiene alcance sobre esa
   * sucursal, esa auditoría no existe. Decir «no podés» ya confirmaría que hay
   * una auditoría con ese identificador, que es justo lo que no tiene que saber.
   */
  if (!solicitud || !esSuya(user, solicitud)) {
    throw new NotFoundError('No existe esa auditoría.');
  }

  const contadas = new Map(solicitud.session?.countLines.map((l) => [l.productId, l]) ?? []);

  const articulos: ArticuloParaContar[] = [];
  for (const item of solicitud.items) {
    const ctx = await contextoDe(solicitud.branchId, item.productId);
    const linea = contadas.get(item.productId);
    articulos.push({
      productId: item.product.id,
      plu: item.product.internalCode,
      articulo: item.product.normalizedName,
      imagenUrl: item.product.imageUrl,
      unidad: ctx.unidad,
      cantidadContada: linea ? linea.countedQuantity.toString() : null,
      observaciones: linea?.observations ?? null,
      impedimentos: ctx.impedimentos,
    });
  }

  return {
    id: solicitud.id,
    sucursal: solicitud.branch.name,
    branchId: solicitud.branchId,
    nota: solicitud.note,
    programadaPara: solicitud.scheduledFor,
    venceEl: solicitud.dueAt,
    estado: solicitud.status,
    articulos,
    contados: articulos.filter((a) => a.cantidadContada !== null).length,
    total: articulos.length,
  };
}

/**
 * **Cargar lo que se contó.**
 *
 * Devuelve `{ guardado: true }` y nada más. En particular NO devuelve la
 * diferencia, que es lo que hacía `guardarCantidadFisica` de correcciones: ahí
 * el que contaba sabía al instante si su número coincidía con el libro, y eso
 * convierte el recuento en un juego de adivinar hasta que la pantalla se calle.
 *
 * El saldo esperado sí se guarda en la línea, porque es la referencia contra la
 * que los propietarios van a comparar. Se guarda, no se devuelve.
 */
export async function guardarConteo(
  user: AuthUser,
  input: {
    requestId: string;
    productId: string;
    cantidad: string;
    observaciones?: string | null;
  },
): Promise<{ guardado: true; contados: number; total: number }> {
  await exigirPermiso(user, PERMISSIONS.STOCKERP_RECUENTO_CONTAR, {
    entity: 'StockAuditRequest',
    entityId: input.requestId,
    detalle: 'cargar una cantidad contada',
  });

  const solicitud = await prisma.stockAuditRequest.findUnique({
    where: { id: input.requestId },
    include: { items: { select: { productId: true } }, session: { select: { id: true } } },
  });
  if (!solicitud || !esSuya(user, solicitud)) {
    throw new NotFoundError('No existe esa auditoría.');
  }
  if (solicitud.status === 'ENVIADA' || solicitud.status === 'CERRADA') {
    throw new ConflictError('Esta auditoría ya fue enviada: no se le cargan cantidades nuevas.');
  }
  if (solicitud.status === 'ANULADA') {
    throw new ConflictError('Esta auditoría fue dada de baja.');
  }
  if (!solicitud.sessionId || !solicitud.session) {
    throw new ConflictError('Esta auditoría no tiene recuento asociado.');
  }

  /*
   * Sólo lo que está en la lista.
   *
   * Contar algo que no se pidió no es un error de dedo: es la forma de usar la
   * auditoría para averiguar el saldo de un artículo cualquiera. Se rechaza y
   * queda registrado, porque un intento así dice algo aunque no prospere.
   */
  if (!solicitud.items.some((i) => i.productId === input.productId)) {
    await recordAudit({
      userId: user.id,
      action: AUDIT_ACTIONS.STOCKERP_AUDITORIA_FUERA_DE_LISTA,
      entity: 'StockAuditRequest',
      entityId: solicitud.id,
      after: { articulo: input.productId },
    });
    throw new ValidationError('Ese artículo no está en la lista de esta auditoría.');
  }

  /* Cero vale y significa «lo busqué y no había». */
  const contada = cantidadValida(input.cantidad, { ceroVale: true });
  const ctx = await contextoDe(solicitud.branchId, input.productId);
  if (ctx.impedimentos.length > 0) {
    throw new ValidationError(`Este artículo no se puede contar acá. ${ctx.impedimentos.join(' ')}`);
  }

  const esperado = ctx.saldo ?? new Decimal(0);
  const diferencia = contada.minus(esperado);
  const observaciones = input.observaciones?.trim() || null;

  const existente = await prisma.stockCountLine.findUnique({
    where: { sessionId_productId: { sessionId: solicitud.sessionId, productId: input.productId } },
    include: { resolucionDeAuditoria: { select: { id: true } } },
  });
  /*
   * Las dos formas de estar resuelta, y las dos frenan acá: `resolution` es la
   * del recuento correctivo y `resolucionDeAuditoria` la que escriben los
   * propietarios al decidir. Hoy el estado de la solicitud ya frena esto antes
   * —una auditoría enviada no acepta cantidades nuevas—, pero este chequeo mira
   * la línea misma: si mañana alguien reabre una solicitud, lo que ya se decidió
   * no se puede pisar sin que la decisión quede hablando de otro número.
   */
  if (existente?.resolution || existente?.resolucionDeAuditoria) {
    throw new ConflictError('Esta línea ya fue resuelta por los propietarios.');
  }

  await prisma.stockCountLine.upsert({
    where: { sessionId_productId: { sessionId: solicitud.sessionId, productId: input.productId } },
    create: {
      sessionId: solicitud.sessionId,
      productId: input.productId,
      expectedQuantity: esperado.toString(),
      countedQuantity: contada.toString(),
      difference: diferencia.toString(),
      unit: ctx.unidad,
      countedById: user.id,
      countedAt: ahora(),
      observations: observaciones,
    },
    update: {
      expectedQuantity: esperado.toString(),
      countedQuantity: contada.toString(),
      difference: diferencia.toString(),
      unit: ctx.unidad,
      countedById: user.id,
      countedAt: ahora(),
      observations: observaciones,
    },
  });

  if (solicitud.status === 'PENDIENTE') {
    await prisma.stockAuditRequest.update({
      where: { id: solicitud.id },
      data: { status: 'EN_CURSO' },
    });
  }

  await recordAudit({
    userId: user.id,
    action: AUDIT_ACTIONS.STOCKERP_RECUENTO_CONTADO,
    entity: 'StockAuditRequest',
    entityId: solicitud.id,
    after: {
      articulo: input.productId,
      plu: ctx.plu,
      cantidadFisica: contada.toString(),
      saldoEsperado: esperado.toString(),
      diferencia: diferencia.toString(),
      unidad: ctx.unidad,
    },
  });

  const contados = await prisma.stockCountLine.count({ where: { sessionId: solicitud.sessionId } });
  return { guardado: true, contados, total: solicitud.items.length };
}

/**
 * **Enviar la auditoría.**
 *
 * Contesta que quedó registrada, y nada más: ni cuántas diferencias hubo, ni si
 * alguna se pasó de algo. Lo que el empleado se lleva es la tranquilidad de que
 * su trabajo llegó.
 *
 * **No mueve el stock.** Ni acá ni en ninguna parte de esta entrega.
 */
export async function enviarAuditoria(
  user: AuthUser,
  requestId: string,
): Promise<{ enviada: true; contados: number; total: number }> {
  await exigirPermiso(user, PERMISSIONS.STOCKERP_RECUENTO_CONTAR, {
    entity: 'StockAuditRequest',
    entityId: requestId,
    detalle: 'enviar una auditoría',
  });

  const solicitud = await prisma.stockAuditRequest.findUnique({
    where: { id: requestId },
    include: { items: { select: { productId: true } }, session: { select: { id: true } } },
  });
  if (!solicitud || !esSuya(user, solicitud)) {
    throw new NotFoundError('No existe esa auditoría.');
  }
  if (solicitud.status === 'ENVIADA') {
    /* Reenviar no es un error: se contesta lo que ya pasó. */
    const yaContados = await prisma.stockCountLine.count({
      where: { sessionId: solicitud.sessionId ?? '' },
    });
    return { enviada: true, contados: yaContados, total: solicitud.items.length };
  }
  if (solicitud.status !== 'PENDIENTE' && solicitud.status !== 'EN_CURSO') {
    throw new ConflictError('Esta auditoría ya no se puede enviar.');
  }

  const contados = await prisma.stockCountLine.count({
    where: { sessionId: solicitud.sessionId ?? '' },
  });
  if (contados === 0) {
    throw new ValidationError('No cargaste ninguna cantidad: no hay nada que enviar.');
  }

  /*
   * **Marcar la auditoría como enviada y escribir sus alertas es un solo acto.**
   *
   * En una transacción porque no puede existir una auditoría enviada sin sus
   * alertas: sería un recuento que nadie va a mirar, con la diferencia guardada
   * y ningún aviso. Si la generación falla, el envío se deshace y el
   * colaborador vuelve a enviar, que es mucho mejor que un faltante en silencio.
   *
   * Lo que NO está acá adentro es la entrega del push: eso lo hace Ventas desde
   * la bandeja, después, y puede tardar o no pasar nunca. Por eso la alerta en
   * el tablero y el aviso son dos cosas distintas.
   */
  const resumen = await prisma.$transaction(
    async (tx) => {
      await tx.stockAuditRequest.update({
        where: { id: solicitud.id },
        data: { status: 'ENVIADA', sentAt: ahora() },
      });
      return generarAlertasDeAuditoria(tx, solicitud.id);
    },
    {
      /*
       * Los cinco segundos de fábrica no alcanzan para un inventario completo.
       * Una auditoría de ese alcance puede traer cientos de artículos, y cada
       * uno con diferencia escribe su alerta: son cientos de escrituras en una
       * sola transacción, y pasarse del límite dejaría al colaborador sin poder
       * enviar lo que ya contó, que es la peor forma de fallar.
       *
       * Un minuto es holgado a propósito. Las lecturas pesadas —tolerancias,
       * costos y precios— ya se hacen en bloque, así que lo que queda adentro
       * son escrituras, y esto es un techo para que nada se trabe, no un tiempo
       * que se espere usar.
       */
      timeout: 60_000,
      maxWait: 10_000,
    },
  );

  await recordAudit({
    userId: user.id,
    action: AUDIT_ACTIONS.STOCKERP_AUDITORIA_ENVIADA,
    entity: 'StockAuditRequest',
    entityId: solicitud.id,
    after: {
      contados,
      pedidos: solicitud.items.length,
      alertas: resumen.generadas,
      avisoEncolado: resumen.avisoEncolado,
      avisoPendientePor: resumen.avisoEncolado ? null : (resumen.motivo ?? null),
    },
  });

  /*
   * Al colaborador se le contesta que quedó registrado y nada más. Cuántas
   * diferencias saltaron es lo que no tiene que saber: si se enterara de que su
   * envío disparó tres alertas, el recuento siguiente dejaría de ser ciego.
   */
  return { enviada: true, contados, total: solicitud.items.length };
}
