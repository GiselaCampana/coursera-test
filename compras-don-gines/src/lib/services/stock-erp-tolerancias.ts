import 'server-only';
import { prisma } from '@/lib/db';
import { ForbiddenError, NotFoundError, ValidationError } from '@/lib/errors';
import { PERMISSIONS } from '@/lib/auth/permissions';
import { hasPermission, type AuthUser } from '@/lib/auth/session';
import { Decimal } from '@/lib/money';
import { AUDIT_ACTIONS, recordAudit } from './audit';
import type { ToleranciaAplicable } from '@/lib/domain/tolerancias';
import type { StockToleranceScope } from '@prisma/client';

/**
 * # Tolerancias: qué desvío es normal, y para qué
 *
 * Las reglas de clasificación no están acá sino en `@/lib/domain/tolerancias`,
 * que es código puro y se prueba con números. Acá está lo otro: quién puede
 * fijar una tolerancia, cómo se guarda, y **cuál de todas se le aplica a un
 * artículo concreto**.
 *
 * ## La más específica gana
 *
 * Un artículo puede estar alcanzado por tres tolerancias a la vez: la suya, la
 * de su familia y la de su rubro. Se aplica la más específica de las que estén
 * activas, y las otras ni se miran. No se promedian, no se suman, no se toma la
 * más grande.
 *
 * Por qué: una tolerancia de artículo existe porque alguien miró ese artículo y
 * decidió que su familia no lo describía bien. Mezclarla con la de la familia
 * sería deshacer esa decisión a medias. Y tomar «la más generosa de las que
 * apliquen» convertiría cualquier regla amplia en el piso de todas las
 * estrictas: alcanzaría con aflojar el rubro para aflojar los doscientos
 * artículos que alguien había ajustado uno por uno.
 *
 * ## Lo que pasa cuando no hay ninguna
 *
 * Nada. Y eso es deliberado: la diferencia queda como `SIN_TOLERANCIA`, que no
 * es «está bien» ni es «falta mercadería». Es «nadie decidió todavía qué es
 * normal para esto», y es un pendiente de los propietarios, no del que contó.
 */

export interface ToleranciaInput {
  alcance: StockToleranceScope;
  productId?: string | null;
  familyId?: string | null;
  category?: string | null;
  /** Porcentaje sobre el saldo esperado, en por ciento: «2» es el 2 %. */
  porcentaje?: string | null;
  /** Cantidad fija, en la unidad de existencia del artículo. */
  absoluta?: string | null;
  nota?: string | null;
}

export interface ToleranciaListada {
  id: string;
  alcance: StockToleranceScope;
  /** Sobre qué se aplica, ya resuelto a un nombre que se pueda leer. */
  sobre: string;
  productId: string | null;
  familyId: string | null;
  category: string | null;
  porcentaje: string | null;
  absoluta: string | null;
  activa: boolean;
  nota: string | null;
  fijadaPor: string | null;
  fijadaEl: Date;
}

async function exigirPermiso(
  user: AuthUser,
  permiso: string,
  contexto: { entityId?: string; detalle: string },
): Promise<void> {
  if (hasPermission(user, permiso)) return;
  await recordAudit({
    userId: user.id,
    action: AUDIT_ACTIONS.STOCKERP_INTENTO_RECHAZADO,
    entity: 'StockTolerance',
    entityId: contexto.entityId,
    after: { permiso, detalle: contexto.detalle },
  });
  throw new ForbiddenError('Tu usuario no tiene permiso para hacer esto.');
}

/** Un número de tolerancia: positivo, con sentido, y no una coma mal puesta. */
function numeroValido(texto: string | null | undefined, cual: string): Decimal | null {
  const limpio = (texto ?? '').trim().replace(',', '.');
  if (limpio === '') return null;
  let valor: Decimal;
  try {
    valor = new Decimal(limpio);
  } catch {
    throw new ValidationError(`${cual} tiene que ser un número.`);
  }
  if (!valor.isFinite()) throw new ValidationError(`${cual} tiene que ser un número.`);
  if (valor.isNegative()) {
    throw new ValidationError(
      `${cual} no puede ser negativa. Una tolerancia es un margen, y el margen vale para los dos lados.`,
    );
  }
  if (valor.isZero()) {
    throw new ValidationError(
      `${cual} en cero no tolera nada: cualquier gramo de diferencia quedaría fuera de límites. Si es lo que querés, dejalo vacío y fijá sólo la otra forma.`,
    );
  }
  return valor;
}

/**
 * **Fijar una tolerancia.** Sólo los propietarios.
 *
 * Es un alta o una modificación según exista o no una tolerancia para ese mismo
 * alcance: dos tolerancias para el mismo artículo no significarían nada, y la
 * base lo impide con una clave única. Cambiar una existente deja en la auditoría
 * el valor anterior.
 */
export async function fijarTolerancia(
  user: AuthUser,
  input: ToleranciaInput,
): Promise<{ id: string; creada: boolean }> {
  await exigirPermiso(user, PERMISSIONS.STOCKERP_TOLERANCIA_CONFIGURAR, {
    detalle: 'fijar una tolerancia de existencias',
  });

  const porcentaje = numeroValido(input.porcentaje, 'La tolerancia porcentual');
  const absoluta = numeroValido(input.absoluta, 'La tolerancia absoluta');
  if (!porcentaje && !absoluta) {
    throw new ValidationError(
      'Fijá al menos una de las dos: un porcentaje sobre lo esperado, una cantidad fija, o las dos.',
    );
  }
  if (porcentaje && porcentaje.gt(100)) {
    throw new ValidationError(
      'Una tolerancia mayor al 100 % toleraría que no quede nada en la góndola.',
    );
  }

  /*
   * Cada alcance se identifica por una sola cosa, y las otras dos quedan en
   * null. Si se guardaran los tres campos que vinieron en el formulario, dos
   * tolerancias «de la misma familia» podrían diferir en un productId que nadie
   * mira, y la clave única dejaría de servir para lo que está.
   */
  let productId: string | null = null;
  let familyId: string | null = null;
  let category: string | null = null;
  let sobre: string;

  if (input.alcance === 'ARTICULO') {
    if (!input.productId) throw new ValidationError('Elegí el artículo.');
    const p = await prisma.product.findUnique({
      where: { id: input.productId },
      select: { id: true, normalizedName: true },
    });
    if (!p) throw new NotFoundError('Ese artículo no existe.');
    productId = p.id;
    sobre = p.normalizedName;
  } else if (input.alcance === 'FAMILIA') {
    if (!input.familyId) throw new ValidationError('Elegí la familia.');
    const f = await prisma.productFamily.findUnique({
      where: { id: input.familyId },
      select: { id: true, name: true },
    });
    if (!f) throw new NotFoundError('Esa familia no existe.');
    familyId = f.id;
    sobre = f.name;
  } else {
    const rubro = (input.category ?? '').trim();
    if (!rubro) throw new ValidationError('Escribí el rubro.');
    category = rubro;
    sobre = rubro;
  }

  const scopeKey = `${input.alcance}:${productId ?? familyId ?? category}`;
  const anterior = await prisma.stockTolerance.findUnique({ where: { scopeKey } });

  const datos = {
    percent: porcentaje ? porcentaje.dividedBy(100).toString() : null,
    absolute: absoluta ? absoluta.toString() : null,
    active: true,
    note: input.nota?.trim() || null,
    createdById: user.id,
  };

  const guardada = anterior
    ? await prisma.stockTolerance.update({ where: { id: anterior.id }, data: datos })
    : await prisma.stockTolerance.create({
        data: { scope: input.alcance, scopeKey, productId, familyId, category, ...datos },
      });

  await recordAudit({
    userId: user.id,
    action: AUDIT_ACTIONS.STOCKERP_TOLERANCIA_FIJADA,
    entity: 'StockTolerance',
    entityId: guardada.id,
    before: anterior
      ? {
          porcentaje: anterior.percent?.toString() ?? null,
          absoluta: anterior.absolute?.toString() ?? null,
          activa: anterior.active,
        }
      : undefined,
    after: {
      alcance: input.alcance,
      sobre,
      porcentaje: datos.percent,
      absoluta: datos.absolute,
      activa: true,
    },
    reason: input.nota?.trim() || undefined,
  });

  return { id: guardada.id, creada: !anterior };
}

/**
 * **Dar de baja una tolerancia.**
 *
 * Se desactiva, no se borra: las resoluciones que se apoyaron en ella guardan
 * su identificador, y una resolución que no se puede explicar deja de ser una
 * resolución. Lo que la auditoría tiene que poder contestar es «¿contra qué se
 * comparó esto?», y para eso la fila tiene que seguir existiendo.
 */
export async function darDeBajaTolerancia(
  user: AuthUser,
  toleranceId: string,
): Promise<{ dadaDeBaja: true }> {
  await exigirPermiso(user, PERMISSIONS.STOCKERP_TOLERANCIA_CONFIGURAR, {
    entityId: toleranceId,
    detalle: 'dar de baja una tolerancia',
  });

  const tol = await prisma.stockTolerance.findUnique({ where: { id: toleranceId } });
  if (!tol) throw new NotFoundError('Esa tolerancia no existe.');

  await prisma.stockTolerance.update({ where: { id: tol.id }, data: { active: false } });
  await recordAudit({
    userId: user.id,
    action: AUDIT_ACTIONS.STOCKERP_TOLERANCIA_FIJADA,
    entity: 'StockTolerance',
    entityId: tol.id,
    before: {
      porcentaje: tol.percent?.toString() ?? null,
      absoluta: tol.absolute?.toString() ?? null,
      activa: tol.active,
    },
    after: { activa: false },
  });
  return { dadaDeBaja: true };
}

/** Las tolerancias configuradas, para la pantalla de los propietarios. */
export async function tolerancias(user: AuthUser): Promise<ToleranciaListada[]> {
  await exigirPermiso(user, PERMISSIONS.STOCKERP_TOLERANCIA_CONFIGURAR, {
    detalle: 'ver las tolerancias configuradas',
  });

  const filas = await prisma.stockTolerance.findMany({
    include: {
      product: { select: { normalizedName: true, internalCode: true } },
      family: { select: { name: true } },
      createdBy: { select: { name: true } },
    },
    orderBy: [{ scope: 'asc' }, { createdAt: 'desc' }],
  });

  return filas.map((t) => ({
    id: t.id,
    alcance: t.scope,
    sobre:
      t.scope === 'ARTICULO'
        ? `${t.product?.internalCode ?? ''} · ${t.product?.normalizedName ?? ''}`.trim()
        : t.scope === 'FAMILIA'
          ? (t.family?.name ?? '')
          : (t.category ?? ''),
    productId: t.productId,
    familyId: t.familyId,
    category: t.category,
    /* Se guarda como fracción y se muestra como porcentaje. */
    porcentaje: t.percent ? new Decimal(t.percent.toString()).times(100).toString() : null,
    absoluta: t.absolute ? t.absolute.toString() : null,
    activa: t.active,
    nota: t.note,
    fijadaPor: t.createdBy?.name ?? null,
    fijadaEl: t.createdAt,
  }));
}

/** La tolerancia que se le aplica a un artículo, con su origen. */
export interface ToleranciaResuelta extends ToleranciaAplicable {
  id: string;
  alcance: StockToleranceScope;
}

/**
 * **Cuál de todas le toca a este artículo.**
 *
 * Artículo, después familia, después rubro; la primera activa que aparezca
 * gana y las demás no se consultan. Devuelve null cuando no hay ninguna, que es
 * un resultado legítimo y no un error: significa que nadie decidió todavía.
 */
export async function toleranciaDe(productId: string): Promise<ToleranciaResuelta | null> {
  return (await toleranciasPara([productId])).get(productId) ?? null;
}

/**
 * **Las tolerancias de muchos artículos, en dos consultas.**
 *
 * Existe por el alcance «inventario completo», que la usuaria pidió: una
 * auditoría de ese tipo puede traer cientos de artículos, y resolver la
 * tolerancia de cada uno por separado serían dos consultas por artículo. La
 * primera versión de este archivo hacía exactamente eso, y en una sucursal
 * entera el tablero de diferencias habría disparado más de mil consultas para
 * dibujar una lista.
 *
 * Devuelve un mapa con **sólo los artículos que tienen alguna**: la ausencia de
 * una clave significa «nadie decidió todavía», que es un resultado legítimo.
 */
export async function toleranciasPara(
  productIds: string[],
  /*
   * El cliente a usar. Se pasa la transacción cuando esto corre dentro de una
   * —al generar las alertas de una auditoría que se está enviando—, porque
   * leer con el cliente global desde adentro de una transacción es leer otra
   * foto de la base que la que la transacción está viendo.
   */
  cliente: Pick<typeof prisma, 'product' | 'stockTolerance'> = prisma,
): Promise<Map<string, ToleranciaResuelta>> {
  const ids = [...new Set(productIds)];
  if (ids.length === 0) return new Map();

  const productos = await cliente.product.findMany({
    where: { id: { in: ids } },
    select: { id: true, familyId: true, category: true },
  });
  const familias = [...new Set(productos.map((p) => p.familyId).filter((x): x is string => !!x))];
  const rubros = [...new Set(productos.map((p) => p.category).filter((x): x is string => !!x))];

  const candidatas = await cliente.stockTolerance.findMany({
    where: {
      active: true,
      OR: [
        { scope: 'ARTICULO', productId: { in: ids } },
        ...(familias.length ? [{ scope: 'FAMILIA' as const, familyId: { in: familias } }] : []),
        ...(rubros.length ? [{ scope: 'RUBRO' as const, category: { in: rubros } }] : []),
      ],
    },
  });

  const resuelta = (t: (typeof candidatas)[number]): ToleranciaResuelta => ({
    id: t.id,
    alcance: t.scope,
    percent: t.percent ? new Decimal(t.percent.toString()) : null,
    absolute: t.absolute ? new Decimal(t.absolute.toString()) : null,
  });

  const porArticulo = new Map(
    candidatas.filter((c) => c.scope === 'ARTICULO').map((c) => [c.productId!, c]),
  );
  const porFamilia = new Map(
    candidatas.filter((c) => c.scope === 'FAMILIA').map((c) => [c.familyId!, c]),
  );
  const porRubro = new Map(candidatas.filter((c) => c.scope === 'RUBRO').map((c) => [c.category!, c]));

  const salida = new Map<string, ToleranciaResuelta>();
  for (const p of productos) {
    /* El orden ES la regla: la más específica que aparezca gana y se corta acá. */
    const elegida =
      porArticulo.get(p.id) ??
      (p.familyId ? porFamilia.get(p.familyId) : undefined) ??
      (p.category ? porRubro.get(p.category) : undefined);
    if (elegida) salida.set(p.id, resuelta(elegida));
  }
  return salida;
}
