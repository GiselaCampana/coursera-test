import 'server-only';
import { prisma } from '@/lib/db';
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from '@/lib/errors';
import { PERMISSIONS } from '@/lib/auth/permissions';
import { branchScopeFilter, hasPermission, type AuthUser } from '@/lib/auth/session';
import { Decimal } from '@/lib/money';
import { ahora } from '@/lib/datetime';
import { AUDIT_ACTIONS, recordAudit } from './audit';
import { confirmarLineaDeRecuento } from './stock-erp-correcciones';
import { solicitarAuditoria } from './stock-erp-auditoria';
import { toleranciaDe, toleranciasPara } from './stock-erp-tolerancias';
import { cerrarAlertaDeLinea } from './stock-erp-auditoria-alertas';
import { getLatestCosts } from './pricing';
import { clasificarDiferencia, type ClaseDeDiferencia } from '@/lib/domain/tolerancias';
import type {
  StockAuditDecision,
  StockToleranceScope,
  StockUnit,
  StockWasteCategory,
} from '@prisma/client';

/**
 * # Resolver una auditoría: la otra mitad del circuito
 *
 * La vista ciega —`stock-erp-auditoria.ts`— termina cuando el colaborador
 * envía lo que contó. Acá empieza lo que hacen los propietarios con eso, y es
 * deliberadamente otro archivo: los dos lados de una auditoría ciega tienen que
 * poder leerse por separado, porque lo que los separa es justamente de qué se
 * entera cada uno.
 *
 * ## La regla que gobierna este archivo
 *
 * **Enviar un recuento no cambió el stock, y resolverlo tampoco lo cambia
 * solo.** Cuatro decisiones son posibles y una sola toca el libro:
 *
 * - `ACEPTADA`: se acepta lo contado como explicación y **el libro no se
 *   toca**. Sirve para la diferencia que ya se entiende —una merma que se va a
 *   registrar aparte, un error de carga que se corrige en otro lado— y para la
 *   que cae dentro de la tolerancia.
 * - `RECUENTO_NUEVO`: se pide contar de vuelta, a ciegas, con una auditoría
 *   nueva. El colaborador no se entera de por qué.
 * - `EN_INVESTIGACION`: queda abierta mientras se averigua. No es una decisión
 *   postergada sin registro: queda escrita, con autor y fecha.
 * - `AJUSTE_APROBADO`: **la única que mueve existencias.** Pasa por
 *   `confirmarLineaDeRecuento`, que ya tiene el bloqueo del saldo, la clave de
 *   idempotencia, el asiento en el libro y la verificación de que el saldo no
 *   cambió entre el conteo y la aprobación. Exige `stockerp.ajuste`, que es
 *   sensible y se otorga por nombre; las otras tres no.
 *
 * ## Por qué la valorización se calcula acá y no se guarda
 *
 * El faltante valorizado al costo y el valor potencial de venta se calculan al
 * mirar, contra el costo vigente y el último precio aprobado. No se congelan en
 * la fila porque son estimaciones para decidir, no hechos contables: el libro de
 * existencias lleva cantidades, y el valor de un faltante cambia con cada
 * compra. Lo que sí se congela es la tolerancia aplicada, porque de eso depende
 * que la resolución se pueda explicar el año que viene.
 */

/* ========================================================================== *
 * Lo que ven los propietarios
 * ========================================================================== */

export interface LineaParaResolver {
  lineaId: string;
  productId: string;
  plu: string;
  articulo: string;
  unidad: StockUnit;
  /** El saldo que el libro tenía cuando esa persona contó. */
  esperado: string;
  contado: string;
  diferencia: string;
  /** La diferencia como porcentaje del esperado, o null si el esperado era cero. */
  diferenciaPct: string | null;
  clase: ClaseDeDiferencia;
  /** Cuánto se tolera para este artículo, en su unidad. Null si no hay tolerancia. */
  margen: string | null;
  toleranciaAlcance: StockToleranceScope | null;
  /** El costo con el que se valorizó, y de cuándo es. */
  costoUnitario: string | null;
  costoAl: Date | null;
  /** Lo que la diferencia vale al costo. Negativo cuando falta. */
  valorAlCosto: string | null;
  /** Lo que esa misma cantidad se habría vendido, al último precio aprobado. */
  valorDeVenta: string | null;
  contadoPor: string | null;
  contadoEl: Date | null;
  observaciones: string | null;
  /** La decisión, si ya se tomó. */
  resolucion: {
    decision: StockAuditDecision;
    causa: StockWasteCategory | null;
    nota: string | null;
    decidioPor: string | null;
    decidioEl: Date;
  } | null;
}

export interface AuditoriaParaResolver {
  id: string;
  sucursal: string;
  branchId: string;
  estado: string;
  nota: string | null;
  programadaPara: Date;
  enviadaEl: Date | null;
  pedidaPor: string | null;
  asignadaA: string | null;
  lineas: LineaParaResolver[];
  /** Cuántos artículos se pidieron y cuántos llegaron contados. */
  pedidos: number;
  contados: number;
  /** Cuántas diferencias quedan sin resolver. */
  pendientes: number;
}

async function exigirPermiso(
  user: AuthUser,
  permiso: string,
  contexto: { entity: string; entityId?: string; detalle: string },
): Promise<void> {
  if (hasPermission(user, permiso)) return;
  await recordAudit({
    userId: user.id,
    action: AUDIT_ACTIONS.STOCKERP_INTENTO_RECHAZADO,
    entity: contexto.entity,
    entityId: contexto.entityId,
    after: { permiso, detalle: contexto.detalle },
  });
  throw new ForbiddenError('Tu usuario no tiene permiso para hacer esto.');
}

/**
 * El valor de una diferencia, al costo y a lo que se habría vendido.
 *
 * Los dos números dicen cosas distintas y los dos hacen falta. El costo es lo
 * que la pérdida costó de verdad; el precio de venta es lo que esa mercadería
 * iba a dejar, que es lo que se pierde de ganar. Para decidir si vale la pena
 * investigar un faltante, el segundo suele pesar más que el primero.
 *
 * Devuelve null donde no hay dato en vez de poner cero: un artículo sin costo
 * cargado no vale cero, y un faltante que figura en cero no lo mira nadie.
 */
interface Referencias {
  costoUnitario: Decimal | null;
  costoAl: Date | null;
  precioUnitario: Decimal | null;
}

/**
 * El costo y el precio de muchos artículos, en pocas consultas.
 *
 * Dos consultas en total: una de precios y una de costos. La del costo pasa
 * por `getLatestCosts`, que es donde vive la regla de qué es «el costo
 * vigente», con su distinción entre una compra y el ajuste de una nota de
 * crédito. No se reescribe el criterio acá: dos definiciones del costo que
 * pueden separarse es peor que cualquier consulta de más.
 */
async function referenciasDe(productIds: string[]): Promise<Map<string, Referencias>> {
  const ids = [...new Set(productIds)];
  const salida = new Map<string, Referencias>();
  if (ids.length === 0) return salida;

  const costos = await getLatestCosts(ids);

  const precios = await prisma.salePriceHistory.findMany({
    where: { productId: { in: ids } },
    orderBy: [{ validFrom: 'desc' }, { approvedAt: 'desc' }],
    select: { productId: true, approvedPricePerKg: true },
  });
  /* Vienen ordenados del más nuevo al más viejo: el primero de cada uno es el vigente. */
  const vigente = new Map<string, Decimal>();
  for (const p of precios) {
    if (!vigente.has(p.productId)) {
      vigente.set(p.productId, new Decimal(p.approvedPricePerKg.toString()));
    }
  }

  for (const id of ids) {
    const costo = costos.get(id);
    salida.set(id, {
      costoUnitario: costo?.unitCost ?? null,
      costoAl: costo?.date ?? null,
      precioUnitario: vigente.get(id) ?? null,
    });
  }
  return salida;
}

/** Lo que vale una diferencia, dadas las referencias del artículo. */
function valorizar(
  ref: Referencias | undefined,
  diferencia: Decimal,
): {
  costoUnitario: Decimal | null;
  costoAl: Date | null;
  valorAlCosto: Decimal | null;
  valorDeVenta: Decimal | null;
} {
  return {
    costoUnitario: ref?.costoUnitario ?? null,
    costoAl: ref?.costoAl ?? null,
    valorAlCosto: ref?.costoUnitario
      ? diferencia.times(ref.costoUnitario).toDecimalPlaces(2)
      : null,
    valorDeVenta: ref?.precioUnitario
      ? diferencia.times(ref.precioUnitario).toDecimalPlaces(2)
      : null,
  };
}

/** Las auditorías enviadas que esperan una decisión. */
export async function auditoriasParaResolver(user: AuthUser): Promise<
  {
    id: string;
    sucursal: string;
    enviadaEl: Date | null;
    contados: number;
    pendientes: number;
    fueraDeTolerancia: number;
  }[]
> {
  await exigirPermiso(user, PERMISSIONS.STOCKERP_RECUENTO_RESOLVER, {
    entity: 'StockAuditRequest',
    detalle: 'ver las auditorías para resolver',
  });

  const solicitudes = await prisma.stockAuditRequest.findMany({
    where: { ...branchScopeFilter(user), status: { in: ['ENVIADA', 'CERRADA'] } },
    include: {
      branch: { select: { name: true } },
      session: {
        select: {
          countLines: {
            select: {
              id: true,
              productId: true,
              expectedQuantity: true,
              countedQuantity: true,
            },
          },
        },
      },
      resoluciones: { select: { lineId: true, classification: true } },
    },
    orderBy: [{ sentAt: 'desc' }],
  });

  /*
   * Las tolerancias de TODOS los artículos de TODAS las auditorías, de una.
   * Antes esto se resolvía artículo por artículo dentro del bucle, y una
   * auditoría de inventario completo convertía dibujar esta lista en cientos de
   * consultas.
   */
  const todosLosArticulos = solicitudes.flatMap((s) =>
    (s.session?.countLines ?? []).map((l) => l.productId),
  );
  const tolerancias = await toleranciasPara(todosLosArticulos);

  const salida = [];
  for (const s of solicitudes) {
    const lineas = s.session?.countLines ?? [];
    const resueltas = new Set(s.resoluciones.map((r) => r.lineId));
    /*
     * Cuántas están fuera de tolerancia se calcula mirando, no se lee de una
     * columna: la tolerancia pudo cambiar después de que se contó, y el tablero
     * tiene que reflejar la tolerancia de hoy, no la de aquel día. Lo que se
     * congela es la de las líneas ya resueltas, y esas ya no están pendientes.
     */
    let fuera = 0;
    for (const l of lineas) {
      if (resueltas.has(l.id)) continue;
      const clase = clasificarDiferencia({
        esperado: new Decimal(l.expectedQuantity.toString()),
        contado: new Decimal(l.countedQuantity.toString()),
        tolerancia: tolerancias.get(l.productId) ?? null,
      }).clase;
      if (clase === 'FALTANTE_FUERA_DE_TOLERANCIA' || clase === 'SOBRANTE_ANORMAL') fuera += 1;
    }
    salida.push({
      id: s.id,
      sucursal: s.branch.name,
      enviadaEl: s.sentAt,
      contados: lineas.length,
      pendientes: lineas.filter((l) => !resueltas.has(l.id)).length,
      fueraDeTolerancia: fuera,
    });
  }
  return salida;
}

/**
 * **La vista completa de una auditoría enviada.** Sólo propietarios.
 *
 * Es lo contrario de `verAuditoriaParaContar`: acá sí está todo —esperado,
 * contado, diferencia, tolerancia, valorización—. Son dos funciones y dos tipos
 * sobre la misma tabla, que es exactamente lo que hace falta para que una
 * pantalla no pueda equivocarse de lado.
 */
export async function verAuditoriaParaResolver(
  user: AuthUser,
  requestId: string,
): Promise<AuditoriaParaResolver> {
  await exigirPermiso(user, PERMISSIONS.STOCKERP_RECUENTO_RESOLVER, {
    entity: 'StockAuditRequest',
    entityId: requestId,
    detalle: 'abrir una auditoría para resolver',
  });

  const solicitud = await prisma.stockAuditRequest.findUnique({
    where: { id: requestId },
    include: {
      branch: { select: { name: true } },
      requestedBy: { select: { name: true } },
      assignedTo: { select: { name: true } },
      items: { select: { productId: true } },
      session: {
        select: {
          countLines: {
            include: {
              product: { select: { internalCode: true, normalizedName: true } },
              countedBy: { select: { name: true } },
            },
            orderBy: { createdAt: 'asc' },
          },
        },
      },
      resoluciones: { include: { decidedBy: { select: { name: true } } } },
    },
  });
  if (!solicitud) throw new NotFoundError('No existe esa auditoría.');

  const alcance = branchScopeFilter(user);
  if (alcance.branchId && solicitud.branchId !== alcance.branchId) {
    throw new NotFoundError('No existe esa auditoría.');
  }

  const porLinea = new Map(solicitud.resoluciones.map((r) => [r.lineId, r]));
  const contadas = solicitud.session?.countLines ?? [];
  /* Las tolerancias y las referencias de todas las líneas, antes del bucle. */
  const articulos = contadas.map((l) => l.productId);
  const tolerancias = await toleranciasPara(articulos);
  const referencias = await referenciasDe(articulos);
  const lineas: LineaParaResolver[] = [];

  for (const l of contadas) {
    const esperado = new Decimal(l.expectedQuantity.toString());
    const contado = new Decimal(l.countedQuantity.toString());
    const resuelta = porLinea.get(l.id) ?? null;
    const tol = tolerancias.get(l.productId) ?? null;
    const clasificada = clasificarDiferencia({ esperado, contado, tolerancia: tol });
    const valores = valorizar(referencias.get(l.productId), clasificada.diferencia);

    lineas.push({
      lineaId: l.id,
      productId: l.productId,
      plu: l.product.internalCode,
      articulo: l.product.normalizedName,
      unidad: l.unit,
      esperado: esperado.toString(),
      contado: contado.toString(),
      diferencia: clasificada.diferencia.toString(),
      diferenciaPct: clasificada.porcentaje
        ? clasificada.porcentaje.times(100).toDecimalPlaces(2).toString()
        : null,
      /*
       * Una línea ya resuelta muestra la clasificación con la que se la
       * resolvió, no la que daría hoy: si después se cambió la tolerancia, la
       * decisión que se tomó se tiene que seguir entendiendo.
       */
      clase: resuelta ? resuelta.classification : clasificada.clase,
      margen: resuelta
        ? (resuelta.appliedTolerance?.toString() ?? null)
        : (clasificada.margen?.toString() ?? null),
      toleranciaAlcance: resuelta ? resuelta.toleranceSourceScope : (tol?.alcance ?? null),
      costoUnitario: valores.costoUnitario?.toString() ?? null,
      costoAl: valores.costoAl,
      valorAlCosto: valores.valorAlCosto?.toString() ?? null,
      valorDeVenta: valores.valorDeVenta?.toString() ?? null,
      contadoPor: l.countedBy?.name ?? null,
      contadoEl: l.countedAt,
      observaciones: l.observations,
      resolucion: resuelta
        ? {
            decision: resuelta.decision,
            causa: resuelta.cause,
            nota: resuelta.note,
            decidioPor: resuelta.decidedBy?.name ?? null,
            decidioEl: resuelta.decidedAt,
          }
        : null,
    });
  }

  return {
    id: solicitud.id,
    sucursal: solicitud.branch.name,
    branchId: solicitud.branchId,
    estado: solicitud.status,
    nota: solicitud.note,
    programadaPara: solicitud.scheduledFor,
    enviadaEl: solicitud.sentAt,
    pedidaPor: solicitud.requestedBy?.name ?? null,
    asignadaA: solicitud.assignedTo?.name ?? null,
    lineas,
    pedidos: solicitud.items.length,
    contados: lineas.length,
    pendientes: lineas.filter((l) => l.resolucion === null).length,
  };
}

/* ========================================================================== *
 * Resolver
 * ========================================================================== */

export interface ResolucionInput {
  lineaId: string;
  decision: StockAuditDecision;
  /** Qué se cree que pasó. Obligatorio cuando se aprueba el ajuste. */
  causa?: StockWasteCategory | null;
  nota?: string | null;
}

export interface ResultadoDeResolucion {
  resuelta: true;
  decision: StockAuditDecision;
  clase: ClaseDeDiferencia;
  /** Si esta decisión escribió el libro. */
  movioElStock: boolean;
  /** Cuando se pidió contar de nuevo, la auditoría nueva. */
  nuevaAuditoriaId: string | null;
}

/**
 * **Resolver una diferencia.** Sólo los propietarios.
 *
 * El permiso de entrada es `stockerp.recuento.resolver`. Aprobar el ajuste pide
 * además `stockerp.ajuste`, y lo exige `confirmarLineaDeRecuento` **dentro de su
 * transacción**, después de comparar contra el saldo bloqueado. Esa división no
 * es ceremonia: decir qué pasó y cambiar las existencias son dos actos con
 * consecuencias distintas, y el segundo no se deshace.
 */
export async function resolverDiferencia(
  user: AuthUser,
  input: ResolucionInput,
): Promise<ResultadoDeResolucion> {
  await exigirPermiso(user, PERMISSIONS.STOCKERP_RECUENTO_RESOLVER, {
    entity: 'StockCountLine',
    entityId: input.lineaId,
    detalle: `resolver una diferencia (${input.decision})`,
  });

  const linea = await prisma.stockCountLine.findUnique({
    where: { id: input.lineaId },
    include: {
      session: { select: { id: true, branchId: true, auditoria: { select: { id: true } } } },
      product: { select: { internalCode: true, normalizedName: true } },
      resolucionDeAuditoria: { select: { id: true } },
    },
  });
  if (!linea) throw new NotFoundError('Esa línea de recuento no existe.');

  const solicitudId = linea.session.auditoria?.id;
  if (!solicitudId) {
    throw new ValidationError(
      'Esa línea no pertenece a una auditoría pedida: los recuentos correctivos se cierran desde su propia pantalla.',
    );
  }
  const alcance = branchScopeFilter(user);
  if (alcance.branchId && linea.session.branchId !== alcance.branchId) {
    throw new NotFoundError('Esa línea de recuento no existe.');
  }
  if (linea.resolucionDeAuditoria) {
    throw new ConflictError('Esta diferencia ya fue resuelta.');
  }

  const nota = (input.nota ?? '').trim() || null;
  const esperado = new Decimal(linea.expectedQuantity.toString());
  const contado = new Decimal(linea.countedQuantity.toString());
  const tol = await toleranciaDe(linea.productId);
  const clasificada = clasificarDiferencia({ esperado, contado, tolerancia: tol });

  /*
   * Aceptar una diferencia que está fuera de tolerancia exige escribir por qué.
   *
   * Es el punto donde una auditoría se vuelve un trámite: aceptar todo sin
   * decir nada y que el faltante se archive solo. Dentro de tolerancia no se
   * pide explicación, porque la explicación ya está en la tolerancia.
   */
  if (
    input.decision === 'ACEPTADA' &&
    (clasificada.clase === 'FALTANTE_FUERA_DE_TOLERANCIA' ||
      clasificada.clase === 'SOBRANTE_ANORMAL' ||
      clasificada.clase === 'SIN_TOLERANCIA') &&
    !nota
  ) {
    throw new ValidationError(
      'Esta diferencia no entra en ninguna tolerancia: para aceptarla hay que escribir por qué.',
    );
  }
  if (input.decision === 'AJUSTE_APROBADO' && !nota) {
    throw new ValidationError(
      'Aprobar el ajuste cambia el saldo y escribe el libro: escribí el motivo.',
    );
  }

  let movioElStock = false;
  let nuevaAuditoriaId: string | null = null;

  if (input.decision === 'AJUSTE_APROBADO') {
    /*
     * Acá no se escribe ni un movimiento: se delega en el camino que ya existe,
     * con su bloqueo de saldo, su clave de idempotencia, su asiento y su
     * verificación de que nada cambió desde el conteo. Duplicar eso sería
     * duplicar el libro.
     */
    const resultado = await confirmarLineaDeRecuento(user, {
      lineaId: linea.id,
      confirmado: true,
      motivo: nota as string,
      desdeLaResolucionDeAuditoria: true,
    });
    movioElStock = resultado.movimientos > 0;
  }

  if (input.decision === 'RECUENTO_NUEVO') {
    /*
     * Una auditoría nueva, con ese solo artículo, igual de ciega que la
     * primera. No se reabre la anterior: el que cuenta no tiene que poder
     * comparar con lo que ya cargó, porque entonces dejaría de ser un recuento
     * independiente y pasaría a ser una corrección del anterior.
     */
    const nueva = await solicitarAuditoria(user, {
      branchId: linea.session.branchId,
      alcance: 'ARTICULOS',
      productIds: [linea.productId],
      programadaPara: ahora(),
      nota: 'Recuento de verificación.',
    });
    nuevaAuditoriaId = nueva.id;
  }

  /*
   * La resolución y el cierre de su alerta, juntos. Si quedaran separados, una
   * caída en el medio dejaría la diferencia resuelta y la alerta todavía
   * pendiente en el tablero, pidiendo atención por algo que ya se decidió.
   */
  await prisma.$transaction(async (tx) => {
    await tx.stockAuditResolution.create({
      data: {
        lineId: linea.id,
        requestId: solicitudId,
        classification: clasificada.clase,
        appliedTolerance: clasificada.margen ? clasificada.margen.toString() : null,
        toleranceSourceId: tol?.id ?? null,
        toleranceSourceScope: tol?.alcance ?? null,
        decision: input.decision,
        cause: input.causa ?? null,
        note: nota,
        decidedById: user.id,
        decidedAt: ahora(),
      },
    });
    await cerrarAlertaDeLinea(tx, linea.id);
  });

  await recordAudit({
    userId: user.id,
    action: AUDIT_ACTIONS.STOCKERP_AUDITORIA_RESUELTA,
    entity: 'StockCountLine',
    entityId: linea.id,
    after: {
      auditoria: solicitudId,
      articulo: linea.productId,
      plu: linea.product.internalCode,
      esperado: esperado.toString(),
      contado: contado.toString(),
      diferencia: clasificada.diferencia.toString(),
      clasificacion: clasificada.clase,
      tolerancia: clasificada.margen?.toString() ?? null,
      decision: input.decision,
      causa: input.causa ?? null,
      movioElStock,
      nuevaAuditoria: nuevaAuditoriaId,
    },
    reason: nota ?? undefined,
  });

  await cerrarSiNoQuedaNada(solicitudId);

  return {
    resuelta: true,
    decision: input.decision,
    clase: clasificada.clase,
    movioElStock,
    nuevaAuditoriaId,
  };
}

/**
 * Cierra la auditoría cuando ya no queda ninguna línea sin decidir.
 *
 * Una que quedó en investigación cuenta como decidida: la decisión fue
 * investigar, y está escrita. Si bloqueara el cierre, la auditoría quedaría
 * abierta por tiempo indefinido sin que eso signifique nada.
 */
async function cerrarSiNoQuedaNada(requestId: string): Promise<void> {
  const solicitud = await prisma.stockAuditRequest.findUnique({
    where: { id: requestId },
    select: {
      status: true,
      session: { select: { countLines: { select: { id: true } } } },
      resoluciones: { select: { lineId: true } },
    },
  });
  if (!solicitud || solicitud.status !== 'ENVIADA') return;
  const lineas = solicitud.session?.countLines ?? [];
  if (lineas.length === 0) return;
  const resueltas = new Set(solicitud.resoluciones.map((r) => r.lineId));
  if (lineas.every((l) => resueltas.has(l.id))) {
    await prisma.stockAuditRequest.update({
      where: { id: requestId },
      data: { status: 'CERRADA', closedAt: ahora() },
    });
  }
}
