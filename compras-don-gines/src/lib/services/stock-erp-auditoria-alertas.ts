import 'server-only';
import { prisma, type Prisma } from '@/lib/db';
import { ForbiddenError } from '@/lib/errors';
import { PERMISSIONS } from '@/lib/auth/permissions';
import { branchScopeFilter, hasPermission, type AuthUser } from '@/lib/auth/session';
import { Decimal } from '@/lib/money';
import { ahora, toISODate } from '@/lib/datetime';
import { AUDIT_ACTIONS, recordAudit } from './audit';
import { toleranciasPara } from './stock-erp-tolerancias';
import { clasificarDiferencia, type ClaseDeDiferencia } from '@/lib/domain/tolerancias';
import { encolar } from './contabilidad/bandeja';
import { clave, type Sobre } from './contabilidad/sobre';
import { CONTRATO_CATALOGO, destinoDeVentas, sePublicaAVentas } from './ventas/configuracion';
import { getLatestCosts } from './pricing';
import type { StockAuditClassification, StockToleranceScope, StockUnit } from '@prisma/client';

/**
 * # Las alertas: que una diferencia no se quede esperando a que alguien mire
 *
 * ## Lo que esta entrega garantiza y lo que no
 *
 * **Garantiza que la alerta existe.** Se escribe en `stock_audit_alert` dentro
 * de la misma transacción que marca la auditoría como enviada: si la auditoría
 * se envió, la alerta está. No depende de ninguna red.
 *
 * **No garantiza que el teléfono suene.** Compras no tiene push propio: el
 * push lo entrega Ventas y Caja, y el aviso le llega por la bandeja de salida
 * que ya existe —la misma de los costos—, con su clave estable y sus
 * reintentos. Esa salida puede estar apagada, caída o rechazando.
 *
 * Esa separación ES el requerimiento, no una limitación que haya que disculpar:
 * «las alertas tienen que quedar pendientes en el tablero aunque el push no se
 * entregue». Una alerta que depende de que el teléfono suene no es una alerta.
 * Cuando el aviso no sale, el motivo se guarda en la solicitud, para que «no me
 * llegó nada» tenga respuesta.
 *
 * ## Un aviso por recuento, no uno por artículo
 *
 * Las alertas se escriben de a una por línea, con todo su detalle. El **aviso**
 * sale uno solo por auditoría enviada, y lleva adentro todas las diferencias.
 * Seis push seguidos por el mismo recuento es la forma más rápida de que dejen
 * de mirarlos; y lo que ocurrió, en los hechos, es uno solo: alguien terminó de
 * contar y hay diferencias.
 *
 * ## Por qué una diferencia sin tolerancia también avisa
 *
 * Porque si no avisara, **no configurar una tolerancia sería la forma de no
 * recibir alertas nunca** por ese artículo. Va marcada aparte, y el aviso dice
 * que nadie fijó todavía qué es normal ahí. Al principio esto es ruidoso, y ese
 * ruido es justamente lo que empuja a configurar las tolerancias.
 */

/** Las clases que avisan. Las otras no son novedad para nadie. */
function avisa(clase: ClaseDeDiferencia): boolean {
  return (
    clase === 'FALTANTE_FUERA_DE_TOLERANCIA' ||
    clase === 'SOBRANTE_ANORMAL' ||
    clase === 'SIN_TOLERANCIA'
  );
}

/* ========================================================================== *
 * Generar las alertas de una auditoría enviada
 * ========================================================================== */

export interface ResumenDeAlertas {
  generadas: number;
  /** Si el aviso quedó en la bandeja hacia Ventas. */
  avisoEncolado: boolean;
  motivo?: string;
}

/**
 * **Escribe las alertas de una auditoría recién enviada y deja el aviso.**
 *
 * Se llama DENTRO de la transacción que marca la auditoría como enviada, para
 * que no pueda existir una auditoría enviada sin sus alertas. Si algo de acá
 * falla, el envío entero se deshace, y el colaborador vuelve a intentar: es
 * preferible a una auditoría enviada que nadie va a mirar.
 *
 * Idempotente dos veces: `stock_audit_alert.lineId` es único, así que la misma
 * línea no puede alertar dos veces; y la bandeja rechaza la misma clave, así
 * que el aviso tampoco se duplica.
 */
export async function generarAlertasDeAuditoria(
  tx: Prisma.TransactionClient,
  requestId: string,
): Promise<ResumenDeAlertas> {
  const solicitud = await tx.stockAuditRequest.findUnique({
    where: { id: requestId },
    include: {
      branch: { select: { name: true, stockKey: true } },
      session: {
        select: {
          countLines: {
            include: {
              product: { select: { internalCode: true, normalizedName: true } },
              countedBy: { select: { id: true, name: true } },
            },
          },
        },
      },
    },
  });
  if (!solicitud) return { generadas: 0, avisoEncolado: false, motivo: 'no existe la auditoría' };

  const lineas = solicitud.session?.countLines ?? [];
  if (lineas.length === 0) return { generadas: 0, avisoEncolado: false, motivo: 'sin líneas' };

  const articulos = lineas.map((l) => l.productId);
  const tolerancias = await toleranciasPara(articulos, tx);

  /*
   * El costo y el precio se leen una vez y se copian a cada alerta. Son el
   * contenido del mensaje que se emite ahora; que mañana cambien no cambia lo
   * que se avisó hoy.
   */
  const referencias = await referenciasDe(tx, articulos);

  const paraElAviso: DiferenciaAvisada[] = [];
  let generadas = 0;

  for (const l of lineas) {
    const esperado = new Decimal(l.expectedQuantity.toString());
    const contado = new Decimal(l.countedQuantity.toString());
    const tol = tolerancias.get(l.productId) ?? null;
    const c = clasificarDiferencia({ esperado, contado, tolerancia: tol });
    if (!avisa(c.clase)) continue;

    const ref = referencias.get(l.productId);
    const alCosto = ref?.costo ? c.diferencia.times(ref.costo).toDecimalPlaces(2) : null;
    const aVenta = ref?.precio ? c.diferencia.times(ref.precio).toDecimalPlaces(2) : null;

    /*
     * `createMany` con `skipDuplicates` no serviría: hace falta saber cuántas
     * se escribieron de verdad, y un reenvío tiene que poder encontrarse con
     * las de antes sin romper. El upsert por línea deja las dos cosas.
     */
    await tx.stockAuditAlert.upsert({
      where: { lineId: l.id },
      create: {
        lineId: l.id,
        requestId: solicitud.id,
        branchId: solicitud.branchId,
        productId: l.productId,
        plu: l.product.internalCode,
        classification: c.clase as StockAuditClassification,
        expectedQuantity: esperado.toString(),
        countedQuantity: contado.toString(),
        difference: c.diferencia.toString(),
        differencePct: c.porcentaje ? c.porcentaje.toString() : null,
        appliedTolerance: c.margen ? c.margen.toString() : null,
        toleranceSourceScope: (tol?.alcance ?? null) as StockToleranceScope | null,
        unit: l.unit,
        countedById: l.countedById,
        countedAt: l.countedAt,
        unitCost: ref?.costo ? ref.costo.toString() : null,
        valueAtCost: alCosto ? alCosto.toString() : null,
        salePrice: ref?.precio ? ref.precio.toString() : null,
        valueAtSalePrice: aVenta ? aVenta.toString() : null,
        status: 'PENDIENTE',
      },
      /*
       * Un reenvío no reescribe la alerta: lo que se avisó, se avisó. Lo único
       * que se actualiza es nada —el update vacío existe para que el upsert no
       * falle con la clave tomada—.
       */
      update: {},
    });
    generadas += 1;

    paraElAviso.push({
      articuloId: l.productId,
      plu: l.product.internalCode,
      articulo: l.product.normalizedName,
      unidad: l.unit,
      clasificacion: c.clase,
      existenciaEsperada: esperado.toString(),
      existenciaFisica: contado.toString(),
      diferencia: c.diferencia.toString(),
      diferenciaPct: c.porcentaje ? c.porcentaje.times(100).toDecimalPlaces(2).toString() : null,
      toleranciaAplicable: c.margen ? c.margen.toString() : null,
      toleranciaDefinidaPor: tol?.alcance ?? null,
      faltanteValorizadoAlCosto: alCosto ? alCosto.toString() : null,
      valorPotencialDeVenta: aVenta ? aVenta.toString() : null,
      colaborador: l.countedBy?.name ?? null,
      colaboradorId: l.countedById,
      contadoEl: l.countedAt ? l.countedAt.toISOString() : null,
    });
  }

  if (paraElAviso.length === 0) {
    return { generadas: 0, avisoEncolado: false, motivo: 'ninguna diferencia requiere aviso' };
  }

  const envio = await encolarAviso(tx, solicitud, paraElAviso);

  await tx.stockAuditRequest.update({
    where: { id: solicitud.id },
    data: {
      alertedAt: envio.encolado ? ahora() : null,
      alertSkipReason: envio.encolado ? null : (envio.motivo ?? 'no se pudo dejar el aviso'),
    },
  });

  return { generadas, avisoEncolado: envio.encolado, motivo: envio.motivo };
}

/* ========================================================================== *
 * El sobre hacia Ventas
 * ========================================================================== */

/** Una diferencia, tal como viaja en el aviso. Lleva todo lo que se pidió. */
export interface DiferenciaAvisada {
  articuloId: string;
  plu: string;
  articulo: string;
  unidad: StockUnit;
  clasificacion: ClaseDeDiferencia;
  existenciaEsperada: string;
  existenciaFisica: string;
  diferencia: string;
  /** En por ciento: «-6» es seis por ciento de menos. Nulo si el esperado era cero. */
  diferenciaPct: string | null;
  toleranciaAplicable: string | null;
  toleranciaDefinidaPor: StockToleranceScope | null;
  faltanteValorizadoAlCosto: string | null;
  valorPotencialDeVenta: string | null;
  colaborador: string | null;
  colaboradorId: string | null;
  contadoEl: string | null;
}

export function sobreDeAlertaDeAuditoria(
  solicitud: {
    id: string;
    branchId: string;
    sentAt: Date | null;
    branch: { name: string; stockKey: string | null };
  },
  diferencias: DiferenciaAvisada[],
  opciones: { ambiente: string; sintetico: boolean; emitidoEn: Date },
): Sobre {
  return {
    contrato: CONTRATO_CATALOGO.nombre,
    version: CONTRATO_CATALOGO.version,
    ambiente: opciones.ambiente,
    sintetico: opciones.sintetico,
    /*
     * Clave estable por auditoría, con generación 0. Si alguna vez hiciera
     * falta volver a avisar de la misma auditoría —otra tanda de diferencias,
     * por ejemplo—, sería la generación 1: un hecho nuevo con clave nueva, que
     * es lo que el contrato admite. La misma clave con otro contenido la
     * rechaza la bandeja antes de salir.
     */
    clave: clave('stock', 'alerta_auditoria', solicitud.id, 0),
    tipo: 'ALERTA_DE_AUDITORIA',
    emitidoEn: opciones.emitidoEn.toISOString(),
    metadatos: {
      sistemaOrigen: 'STOCK',
      operacion: { tipo: 'ENVIAR_AUDITORIA_DE_EXISTENCIAS', id: solicitud.id },
      /* Una auditoría de existencias no tiene comprobante detrás. */
      comprobante: null,
      sucursal: solicitud.branch.stockKey ?? null,
      entidadCuit: null,
      fechaEconomica: toISODate(solicitud.sentAt ?? opciones.emitidoEn),
      fechaRegistro: toISODate(opciones.emitidoEn),
    },
    contenido: {
      auditoriaId: solicitud.id,
      sucursal: solicitud.branch.name,
      /* Para quién es: los propietarios, que es quien resuelve. */
      destinatarios: 'PROPIETARIOS',
      accion: 'REVISAR_DIFERENCIAS_DE_AUDITORIA',
      diferencias,
    },
  };
}

async function encolarAviso(
  tx: Prisma.TransactionClient,
  solicitud: {
    id: string;
    branchId: string;
    sentAt: Date | null;
    branch: { name: string; stockKey: string | null };
  },
  diferencias: DiferenciaAvisada[],
): Promise<{ encolado: boolean; motivo?: string }> {
  /*
   * La salida a Ventas está apagada hasta que alguien verifique el contrato
   * contra el receptor, y con razón: la bandeja guarda el sobre firmado y no lo
   * rearma al reintentar, así que encolar con la forma equivocada deja eventos
   * rechazados para siempre con la clave ya tomada.
   *
   * Que esté apagada NO frena nada de lo de arriba. Las alertas ya están
   * escritas; lo único que no pasa es que Ventas se entere todavía.
   */
  if (!sePublicaAVentas()) {
    return { encolado: false, motivo: 'la publicación a Ventas está apagada' };
  }
  let destino;
  try {
    destino = destinoDeVentas();
  } catch (e) {
    /*
     * Una configuración a medias no puede tumbar el envío de una auditoría.
     * Se anota el motivo y la alerta sigue en el tablero, que es lo que
     * importa.
     */
    return { encolado: false, motivo: e instanceof Error ? e.message : 'destino mal configurado' };
  }
  if (!destino) return { encolado: false, motivo: 'la publicación a Ventas está apagada' };

  const sobre = sobreDeAlertaDeAuditoria(solicitud, diferencias, {
    ambiente: destino.ambiente,
    sintetico: destino.sintetico,
    emitidoEn: ahora(),
  });
  return encolar(tx, 'VENTAS', sobre);
}

/* ========================================================================== *
 * Costo y precio al momento del aviso
 * ========================================================================== */

async function referenciasDe(
  tx: Prisma.TransactionClient,
  productIds: string[],
): Promise<Map<string, { costo: Decimal | null; precio: Decimal | null }>> {
  const ids = [...new Set(productIds)];
  const salida = new Map<string, { costo: Decimal | null; precio: Decimal | null }>();
  if (ids.length === 0) return salida;

  const precios = await tx.salePriceHistory.findMany({
    where: { productId: { in: ids } },
    orderBy: [{ validFrom: 'desc' }, { approvedAt: 'desc' }],
    select: { productId: true, approvedPricePerKg: true },
  });
  const vigente = new Map<string, Decimal>();
  for (const p of precios) {
    if (!vigente.has(p.productId)) {
      vigente.set(p.productId, new Decimal(p.approvedPricePerKg.toString()));
    }
  }

  const costos = await getLatestCosts(ids, tx);
  for (const id of ids) {
    salida.set(id, { costo: costos.get(id)?.unitCost ?? null, precio: vigente.get(id) ?? null });
  }
  return salida;
}

/* ========================================================================== *
 * El tablero
 * ========================================================================== */

export interface AlertaEnTablero {
  id: string;
  requestId: string;
  lineaId: string;
  sucursal: string;
  plu: string;
  articulo: string;
  unidad: StockUnit;
  clase: StockAuditClassification;
  esperado: string;
  contado: string;
  diferencia: string;
  diferenciaPct: string | null;
  tolerancia: string | null;
  toleranciaDefinidaPor: StockToleranceScope | null;
  valorAlCosto: string | null;
  valorDeVenta: string | null;
  colaborador: string | null;
  contadoEl: Date | null;
  estado: 'PENDIENTE' | 'RESUELTA';
  avisada: boolean;
  /** Por qué el aviso no salió, cuando no salió. */
  avisoPendientePor: string | null;
  creadaEl: Date;
}

async function exigirPermiso(user: AuthUser, detalle: string): Promise<void> {
  if (hasPermission(user, PERMISSIONS.STOCKERP_RECUENTO_RESOLVER)) return;
  await recordAudit({
    userId: user.id,
    action: AUDIT_ACTIONS.STOCKERP_INTENTO_RECHAZADO,
    entity: 'StockAuditAlert',
    after: { permiso: PERMISSIONS.STOCKERP_RECUENTO_RESOLVER, detalle },
  });
  throw new ForbiddenError('Tu usuario no tiene permiso para hacer esto.');
}

/**
 * **Las alertas del tablero.** Sólo propietarios.
 *
 * Las pendientes primero y las más nuevas arriba. Las resueltas se piden
 * aparte: después de resolverla, la alerta sigue existiendo —hace falta para
 * mirar atrás— pero deja de ser algo que atender.
 */
export async function alertasDeAuditoria(
  user: AuthUser,
  filtros: { estado?: 'PENDIENTE' | 'RESUELTA'; branchId?: string | null } = {},
): Promise<AlertaEnTablero[]> {
  await exigirPermiso(user, 'ver las alertas de auditoría');

  const filas = await prisma.stockAuditAlert.findMany({
    where: {
      ...branchScopeFilter(user),
      ...(filtros.estado ? { status: filtros.estado } : {}),
      ...(filtros.branchId ? { branchId: filtros.branchId } : {}),
    },
    include: {
      branch: { select: { name: true } },
      product: { select: { normalizedName: true } },
      countedBy: { select: { name: true } },
      request: { select: { alertedAt: true, alertSkipReason: true } },
    },
    orderBy: [{ status: 'asc' }, { createdAt: 'desc' }],
    take: 200,
  });

  return filas.map((a) => ({
    id: a.id,
    requestId: a.requestId,
    lineaId: a.lineId,
    sucursal: a.branch.name,
    plu: a.plu,
    articulo: a.product.normalizedName,
    unidad: a.unit,
    clase: a.classification,
    esperado: a.expectedQuantity.toString(),
    contado: a.countedQuantity.toString(),
    diferencia: a.difference.toString(),
    diferenciaPct: a.differencePct
      ? new Decimal(a.differencePct.toString()).times(100).toDecimalPlaces(2).toString()
      : null,
    tolerancia: a.appliedTolerance?.toString() ?? null,
    toleranciaDefinidaPor: a.toleranceSourceScope,
    valorAlCosto: a.valueAtCost?.toString() ?? null,
    valorDeVenta: a.valueAtSalePrice?.toString() ?? null,
    colaborador: a.countedBy?.name ?? null,
    contadoEl: a.countedAt,
    estado: a.status,
    avisada: a.request.alertedAt !== null,
    avisoPendientePor: a.request.alertSkipReason,
    creadaEl: a.createdAt,
  }));
}

/** Cuántas alertas están esperando una decisión. Para el indicador del inicio. */
export async function cuantasAlertasPendientes(user: AuthUser): Promise<number> {
  if (!hasPermission(user, PERMISSIONS.STOCKERP_RECUENTO_RESOLVER)) return 0;
  return prisma.stockAuditAlert.count({
    where: { ...branchScopeFilter(user), status: 'PENDIENTE' },
  });
}

/**
 * Cierra la alerta de una línea que acaba de resolverse.
 *
 * La alerta no se borra: queda con su contenido original y su estado nuevo. Lo
 * que se avisó aquel día se tiene que poder leer después, sobre todo si lo que
 * se quiere revisar es por qué se decidió lo que se decidió.
 */
export async function cerrarAlertaDeLinea(
  tx: Prisma.TransactionClient,
  lineId: string,
): Promise<void> {
  await tx.stockAuditAlert.updateMany({
    where: { lineId, status: 'PENDIENTE' },
    data: { status: 'RESUELTA', resolvedAt: ahora() },
  });
}
