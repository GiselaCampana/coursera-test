import "server-only";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { prisma } from "@/lib/db";
import { ForbiddenError, ValidationError } from "@/lib/errors";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { hasPermission, type AuthUser } from "@/lib/auth/session";
import { ahora } from "@/lib/datetime";
import { AUDIT_ACTIONS, recordAudit } from "@/lib/services/audit";
import { CONTRATO_CATALOGO, firmar, type SobreDeVentas } from "./contrato";

/**
 * **El maestro de artículos vive en Ventas y Caja. Acá se le ata la ficha.**
 *
 * Ventas define el artículo: identificador estable, descripción, rubro, PLU,
 * códigos comerciales, unidad base y estado. Compras conserva su ficha local
 * —códigos por proveedor, presentaciones, tara, costos, historial— y la
 * vincula a ese identificador.
 *
 * Tres reglas que ordenan todo lo de abajo:
 *
 * 1. **Vincular agrega una referencia, no cambia la identidad.** El id local
 *    sigue siendo el mismo, y con él sus facturas, sus costos y sus saldos. No
 *    se fusiona ningún registro ni se mueve ninguna cantidad.
 * 2. **La vista previa no escribe.** Igual que la sincronización con Control de
 *    Stock, que ya funciona así: primero se mira qué pasaría, después alguien
 *    confirma. Una vista previa que calcula distinto del paso que escribe es
 *    una vista previa que puede mentir, así que las dos usan `emparejar`.
 * 3. **Una coincidencia automática no vincula sola.** El PLU y el código
 *    encuentran al candidato; confirmarlo es un acto de una persona. Lo dudoso
 *    —dos candidatos, unidades distintas— queda a revisión y no se publica.
 *
 * Y una consecuencia que vale decir en voz alta: **publicar un costo no da de
 * alta un artículo**. Un artículo sin vínculo no tiene a dónde publicar, y eso
 * se muestra como pendiente en vez de inventarle un maestro.
 */

/** Un artículo del maestro de Ventas, como lo describe su catálogo. */
export interface ArticuloDeVentas {
  /** El identificador estable. Es la referencia, una vez confirmado el vínculo. */
  id: string;
  plu: number;
  descripcion: string;
  unidad: "KG" | "UNIT";
  /** Códigos comerciales (EAN). Sirven para encontrar al candidato. */
  codigos: string[];
  familiaComercial: string | null;
  habilitado: boolean;
}

export type CriterioDeVinculo = "PLU" | "CODIGO" | "PLU_Y_CODIGO" | "MANUAL";

export type EstadoDeFila =
  /** Un solo candidato, y la unidad coincide. Listo para confirmar. */
  | "CANDIDATO"
  /** Hay candidato pero algo no cierra: dos candidatos, o la unidad difiere. */
  | "A_REVISAR"
  /** Ningún artículo de Ventas se parece. */
  | "SIN_CANDIDATO"
  /** Ya está vinculado. */
  | "VINCULADO";

export interface ArticuloLocal {
  id: string;
  internalCode: string;
  normalizedName: string;
  barcode: string | null;
  purchaseUnit: "KG" | "UNIT";
  active: boolean;
  ventasArticuloId: string | null;
  ventasVinculo: string;
}

export interface FilaDeVinculo {
  productId: string;
  plu: string;
  articulo: string;
  unidadLocal: "KG" | "UNIT";
  /** El candidato, si hay uno solo. */
  candidato: ArticuloDeVentas | null;
  /** Todos los candidatos encontrados, cuando hay más de uno. */
  candidatos: ArticuloDeVentas[];
  criterio: CriterioDeVinculo | null;
  estado: EstadoDeFila;
  /** Qué hay que mirar antes de confirmar. Vacío cuando no hay nada. */
  reparos: string[];
}

function pluNumerico(codigo: string): number | null {
  const limpio = codigo.trim();
  return /^\d{1,5}$/.test(limpio) ? Number(limpio) : null;
}

/**
 * Cruza los artículos locales con el maestro. **Puro**: no toca la base.
 *
 * El PLU y el código comercial encuentran candidatos; nada más los encuentra.
 * No se busca por nombre ni por parecido, por la misma razón que no lo hace la
 * sincronización con Control de Stock: dos artículos que se llaman igual son
 * dos artículos, y el que decide es el número.
 */
export function emparejar(
  locales: readonly ArticuloLocal[],
  deVentas: readonly ArticuloDeVentas[],
): FilaDeVinculo[] {
  const porPlu = new Map<number, ArticuloDeVentas[]>();
  const porCodigo = new Map<string, ArticuloDeVentas[]>();
  for (const a of deVentas) {
    porPlu.set(a.plu, [...(porPlu.get(a.plu) ?? []), a]);
    for (const c of a.codigos) {
      porCodigo.set(c, [...(porCodigo.get(c) ?? []), a]);
    }
  }
  const porId = new Map(deVentas.map((a) => [a.id, a]));

  return locales.map((l) => {
    const base = {
      productId: l.id,
      plu: l.internalCode,
      articulo: l.normalizedName,
      unidadLocal: l.purchaseUnit,
    };

    if (l.ventasArticuloId) {
      const ya = porId.get(l.ventasArticuloId) ?? null;
      return {
        ...base,
        candidato: ya,
        candidatos: ya ? [ya] : [],
        criterio: "MANUAL" as const,
        /* Un vínculo a revisión no publica: se muestra para volver a decidirlo. */
        estado:
          l.ventasVinculo === "EN_REVISION"
            ? ("A_REVISAR" as const)
            : ("VINCULADO" as const),
        reparos:
          l.ventasVinculo === "EN_REVISION"
            ? ["Quedó a revisión: no manda costos hasta que se confirme."]
            : ya
              ? []
              : [
                  "Está vinculado a un artículo que el maestro no trae. Puede ser una " +
                    "exportación vieja, o el artículo dejó de existir en Ventas.",
                ],
      };
    }

    const plu = pluNumerico(l.internalCode);
    const porNumero = plu === null ? [] : (porPlu.get(plu) ?? []);
    const porEan = l.barcode ? (porCodigo.get(l.barcode) ?? []) : [];

    const todos = [...porNumero];
    for (const a of porEan)
      if (!todos.some((x) => x.id === a.id)) todos.push(a);

    if (todos.length === 0) {
      return {
        ...base,
        candidato: null,
        candidatos: [],
        criterio: null,
        estado: "SIN_CANDIDATO" as const,
        reparos:
          plu === null
            ? [
                "El código interno no es un PLU numérico, así que no hay por dónde buscarlo.",
              ]
            : [
                "Ningún artículo de Ventas tiene este PLU ni este código comercial.",
              ],
      };
    }

    const reparos: string[] = [];
    if (todos.length > 1) {
      reparos.push(
        "El PLU y el código comercial apuntan a artículos distintos de Ventas. " +
          "Lo resuelve una persona: automáticamente no se vincula ninguno.",
      );
    }

    const unico = todos.length === 1 ? todos[0]! : null;
    const criterio: CriterioDeVinculo | null =
      unico === null
        ? null
        : porNumero.some((a) => a.id === unico.id) &&
            porEan.some((a) => a.id === unico.id)
          ? "PLU_Y_CODIGO"
          : porNumero.some((a) => a.id === unico.id)
            ? "PLU"
            : "CODIGO";

    if (unico && unico.unidad !== l.purchaseUnit) {
      reparos.push(
        `La unidad no coincide: acá está en ${l.purchaseUnit} y en Ventas en ${unico.unidad}. ` +
          "Un costo por kilo publicado como si fuera por unidad es un costo equivocado, " +
          "así que esto se decide a mano.",
      );
    }
    if (unico && !unico.habilitado) {
      reparos.push("El artículo está deshabilitado en Ventas.");
    }

    return {
      ...base,
      candidato: unico,
      candidatos: todos,
      criterio,
      estado:
        reparos.length > 0 ? ("A_REVISAR" as const) : ("CANDIDATO" as const),
      reparos,
    };
  });
}

/**
 * El maestro de Ventas, desde donde se lo pueda leer hoy.
 *
 * Hoy no hay de dónde pedirlo: Ventas no expone una ruta con su maestro de
 * artículos —`/api/v1/catalogo` es el de la caja: pide permiso de vender, va
 * por sucursal y **deja afuera todo artículo sin precio vigente**, así que no
 * sirve para vincular—. Mientras tanto esto lee una exportación: un JSON con
 * la lista, que Ventas puede generar sin cambiar nada de su circuito.
 *
 * El pedido para que esto salga de una ruta está en el documento de la entrega.
 */
export function cargarMaestroDeVentas(ruta?: string): ArticuloDeVentas[] {
  const archivo = (ruta ?? process.env.VENTAS_MAESTRO_SNAPSHOT ?? "").trim();
  if (!archivo) {
    throw new ValidationError(
      "Falta la exportación del maestro de Ventas (VENTAS_MAESTRO_SNAPSHOT). " +
        "Sin el maestro no se puede proponer ningún vínculo, y adivinarlo sería inventarlo.",
    );
  }
  const crudo = JSON.parse(readFileSync(archivo, "utf8")) as unknown;
  const lista = Array.isArray(crudo)
    ? crudo
    : ((crudo as { articulos?: unknown[] }).articulos ?? []);
  return (lista as Record<string, unknown>[]).map((a, i) => {
    const id = typeof a.id === "string" ? a.id : null;
    const plu = typeof a.plu === "number" ? a.plu : Number(a.plu);
    if (!id || !Number.isInteger(plu)) {
      throw new ValidationError(
        `La exportación del maestro trae un artículo sin identificador o sin PLU (posición ${i + 1}).`,
      );
    }
    return {
      id,
      plu,
      descripcion: String(a.descripcion ?? ""),
      unidad: a.unidad === "UNIT" ? "UNIT" : "KG",
      codigos: Array.isArray(a.codigos) ? a.codigos.map(String) : [],
      familiaComercial:
        typeof a.familiaComercial === "string"
          ? a.familiaComercial
          : typeof a.familia_comercial === "string"
            ? a.familia_comercial
            : null,
      habilitado: a.habilitado !== false,
    };
  });
}

/**
 * El maestro pedido a Ventas por su ruta, paginado.
 *
 * Es la ruta nueva de Ventas —`GET /api/v1/articulos`, con la capacidad
 * `catalogo.maestro_consultar`—, separada del catálogo de la caja: trae todos
 * los rubros, los artículos sin precio vigente y los deshabilitados, que son
 * justo los que el catálogo de la caja deja afuera.
 *
 * La autorización va en dos encabezados: el token y el dispositivo. Ninguno se
 * escribe acá ni queda en ningún registro.
 */
export async function pedirMaestroAVentas(
  opciones: {
    url?: string;
    token?: string;
    dispositivo?: string;
    limite?: number;
  } = {},
): Promise<ArticuloDeVentas[]> {
  const base = (opciones.url ?? process.env.VENTAS_MAESTRO_URL ?? "").trim();
  const token = (
    opciones.token ??
    process.env.VENTAS_MAESTRO_TOKEN ??
    ""
  ).trim();
  const dispositivo = (
    opciones.dispositivo ??
    process.env.VENTAS_MAESTRO_DISPOSITIVO ??
    ""
  ).trim();
  if (!base || !token || !dispositivo) {
    throw new ValidationError(
      "Falta la ruta del maestro de Ventas o su autorización " +
        "(VENTAS_MAESTRO_URL, VENTAS_MAESTRO_TOKEN, VENTAS_MAESTRO_DISPOSITIVO).",
    );
  }

  const limite = opciones.limite ?? 200;
  const articulos: ArticuloDeVentas[] = [];
  let cursor: number | null = null;
  /* La paginación termina sola; la vuelta extra es para no colgarse si no. */
  for (let pagina = 0; pagina < 200; pagina += 1) {
    const url = new URL(base);
    url.searchParams.set("limite", String(limite));
    if (cursor !== null) url.searchParams.set("cursor", String(cursor));
    const r = await fetch(url, {
      headers: {
        authorization: `Bearer ${token}`,
        "x-dispositivo": dispositivo,
      },
    });
    if (!r.ok) {
      throw new ValidationError(
        `Ventas devolvió ${r.status} al pedirle el maestro de artículos. No se propuso ningún vínculo.`,
      );
    }
    const cuerpo = (await r.json()) as {
      articulos?: unknown[];
      cursor?: number | null;
    };
    for (const a of cuerpo.articulos ?? []) {
      const o = a as Record<string, unknown>;
      const id = typeof o.id === "string" ? o.id : null;
      const plu = typeof o.plu === "number" ? o.plu : Number(o.plu);
      if (!id || !Number.isInteger(plu)) {
        throw new ValidationError(
          "Ventas devolvió un artículo sin identificador o sin PLU.",
        );
      }
      articulos.push({
        id,
        plu,
        descripcion: String(o.descripcion ?? o.nombre ?? ""),
        unidad: o.unidad === "UNIT" ? "UNIT" : "KG",
        codigos: Array.isArray(o.codigos) ? o.codigos.map(String) : [],
        familiaComercial: typeof o.rubro === "string" ? o.rubro : null,
        habilitado: o.habilitado !== false,
      });
    }
    cursor = typeof cuerpo.cursor === "number" ? cuerpo.cursor : null;
    if (cursor === null) break;
  }
  return articulos;
}

/**
 * **El maestro pedido a Caja con un sobre firmado** (18/12/2026).
 *
 * Caja publica su maestro en `POST /api/v1/compras/maestro`: la misma página que su ruta de
 * administración, sólo lectura y sin precios, pero con la misma credencial con la que se mandan
 * los costos —la firma del sobre con `VENTAS_SECRETO_COMPRAS`—. Así vincular no depende de una
 * sesión de usuario que vence, ni de una exportación que hay que repetir.
 *
 * El sobre es de `compras.catalogo` v1, tipo `CONSULTA_MAESTRO`, con la hora del pedido: Caja
 * rechaza uno de hace más de cinco minutos, y cada página lleva su propia clave y su propia hora.
 */
export function rutaDelMaestroFirmado(): string | null {
  const eventos = process.env.VENTAS_EVENTOS_URL?.trim();
  if (!eventos) return null;
  try {
    return new URL("/api/v1/compras/maestro", eventos).toString();
  } catch {
    return null;
  }
}

export async function pedirMaestroFirmado(
  opciones: {
    url?: string;
    secreto?: string;
    ambiente?: string;
    limite?: number;
    enviar?: (
      url: string,
      cuerpo: string,
    ) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;
  } = {},
): Promise<ArticuloDeVentas[]> {
  const url = opciones.url ?? rutaDelMaestroFirmado();
  const secreto = (
    opciones.secreto ??
    process.env.VENTAS_SECRETO_COMPRAS ??
    ""
  ).trim();
  const ambiente = (opciones.ambiente ?? process.env.VENTAS_AMBIENTE ?? "")
    .trim()
    .toLowerCase();
  if (!url || !secreto || !ambiente) {
    throw new ValidationError(
      "Falta la conexión con Caja para leer su maestro " +
        "(VENTAS_EVENTOS_URL, VENTAS_SECRETO_COMPRAS, VENTAS_AMBIENTE).",
    );
  }
  const enviar =
    opciones.enviar ??
    ((destino: string, cuerpo: string) =>
      fetch(destino, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: cuerpo,
        signal: AbortSignal.timeout(15_000),
      }));
  const limite = opciones.limite ?? 500;
  const articulos: ArticuloDeVentas[] = [];
  let cursor: number | null = null;
  /* La paginación termina sola; el tope es para no colgarse si no. */
  for (let pagina = 0; pagina < 200; pagina += 1) {
    const sobre: SobreDeVentas = {
      contrato: CONTRATO_CATALOGO.nombre,
      version: CONTRATO_CATALOGO.version,
      ambiente,
      sintetico: ambiente !== "produccion",
      clave: randomUUID(),
      tipo: "CONSULTA_MAESTRO",
      emitidoEn: new Date().toISOString(),
      contenido: cursor === null ? { limite } : { limite, cursor },
    };
    const r = await enviar(
      url,
      JSON.stringify({ sobre, firma: firmar(sobre, secreto) }),
    );
    const cuerpo = (await r.json().catch(() => ({}))) as {
      articulos?: unknown[];
      cursor?: number | null;
      codigo?: string;
    };
    if (!r.ok) {
      throw new ValidationError(
        `Caja no devolvió su maestro (${r.status}${cuerpo.codigo ? ` · ${cuerpo.codigo}` : ""}). ` +
          "No se propuso ningún vínculo.",
      );
    }
    for (const a of cuerpo.articulos ?? []) {
      const o = a as Record<string, unknown>;
      const id = typeof o.id === "string" ? o.id : null;
      const plu = typeof o.plu === "number" ? o.plu : Number(o.plu);
      if (!id || !Number.isInteger(plu)) {
        throw new ValidationError(
          "Caja devolvió un artículo sin identificador o sin PLU.",
        );
      }
      articulos.push({
        id,
        plu,
        descripcion: String(o.descripcion ?? ""),
        unidad: o.unidad === "UNIT" ? "UNIT" : "KG",
        codigos: Array.isArray(o.codigos) ? o.codigos.map(String) : [],
        familiaComercial:
          typeof o.familiaComercial === "string" ? o.familiaComercial : null,
        habilitado: o.habilitado !== false,
      });
    }
    cursor = typeof cuerpo.cursor === "number" ? cuerpo.cursor : null;
    if (cursor === null) break;
  }
  return articulos;
}

/**
 * El maestro de Caja desde donde esté configurado: el pedido firmado (lo de producción), la ruta
 * con sesión o, en pruebas, una exportación.
 */
export async function maestroDeVentas(): Promise<ArticuloDeVentas[]> {
  if (rutaDelMaestroFirmado() && process.env.VENTAS_SECRETO_COMPRAS?.trim()) {
    return pedirMaestroFirmado();
  }
  if (process.env.VENTAS_MAESTRO_URL?.trim()) return pedirMaestroAVentas();
  return cargarMaestroDeVentas();
}

export interface RevisionDeVinculo {
  productId: string;
  articulo: string;
  ventasArticuloId: string;
  /** Qué se hizo: nada, se corrigió el PLU, o quedó a revisión. */
  decision: "SIN_CAMBIOS" | "PLU_CORREGIDO" | "A_REVISAR";
  pluAnterior: number | null;
  pluNuevo: number | null;
  motivo: string | null;
}

/**
 * **Revisa cada vínculo contra el maestro, y deja a revisión lo dudoso.**
 *
 * El PLU que guarda el vínculo es una copia del momento en que se vinculó, y
 * el PLU se mueve: Ventas puede cambiárselo a un artículo, o reasignárselo a
 * otro. Un costo publicado con la copia vieja puede llegar al artículo
 * equivocado, y eso no se arregla después: queda un costo ajeno en la ficha de
 * alguien.
 *
 * Qué hace con cada caso, y nada más que eso:
 *
 * - **El artículo sigue y su PLU cambió:** se corrige la copia. La identidad es
 *   el identificador estable, no el número; el número es un atributo suyo.
 * - **El artículo ya no está en el maestro:** queda a revisión. Si además su
 *   PLU viejo hoy lo tiene otro artículo, se dice, porque es el caso peligroso:
 *   publicar por PLU le pondría nuestro costo a ese otro.
 *
 * No fusiona nada, no cambia cantidades y no vincula a nadie. Un artículo a
 * revisión no publica: `publicarUno` lo devuelve como `VINCULO_EN_REVISION`.
 */
export async function revisarVinculosContraElMaestro(
  maestro: readonly ArticuloDeVentas[],
  opciones: { aplicar?: boolean } = {},
): Promise<{
  revisados: number;
  corregidos: number;
  aRevisar: number;
  filas: RevisionDeVinculo[];
}> {
  const aplicar = opciones.aplicar !== false;
  const porId = new Map(maestro.map((a) => [a.id, a]));
  const porPlu = new Map<number, ArticuloDeVentas[]>();
  for (const a of maestro) porPlu.set(a.plu, [...(porPlu.get(a.plu) ?? []), a]);

  const vinculados = await prisma.product.findMany({
    where: { ventasArticuloId: { not: null } },
    orderBy: { internalCode: "asc" },
    select: {
      id: true,
      normalizedName: true,
      ventasArticuloId: true,
      ventasPlu: true,
      ventasVinculo: true,
    },
  });

  const filas: RevisionDeVinculo[] = [];
  for (const p of vinculados) {
    const ventasArticuloId = p.ventasArticuloId!;
    const enMaestro = porId.get(ventasArticuloId);
    const base = {
      productId: p.id,
      articulo: p.normalizedName,
      ventasArticuloId,
    };

    if (!enMaestro) {
      const otro = (
        p.ventasPlu === null ? [] : (porPlu.get(p.ventasPlu) ?? [])
      ).find((a) => a.id !== ventasArticuloId);
      const motivo = otro
        ? `El artículo vinculado no está en el maestro y su PLU ${p.ventasPlu} hoy es de ` +
          `«${otro.descripcion}». Publicar por PLU le pondría este costo a ese otro artículo.`
        : "El artículo vinculado no está en el maestro de Ventas.";
      if (aplicar && p.ventasVinculo !== "EN_REVISION") {
        await prisma.product.update({
          where: { id: p.id },
          data: { ventasVinculo: "EN_REVISION", ventasVinculoNota: motivo },
        });
      }
      filas.push({
        ...base,
        decision: "A_REVISAR",
        pluAnterior: p.ventasPlu,
        pluNuevo: null,
        motivo,
      });
      continue;
    }

    if (enMaestro.plu !== p.ventasPlu) {
      if (aplicar) {
        await prisma.product.update({
          where: { id: p.id },
          data: { ventasPlu: enMaestro.plu },
        });
      }
      filas.push({
        ...base,
        decision: "PLU_CORREGIDO",
        pluAnterior: p.ventasPlu,
        pluNuevo: enMaestro.plu,
        motivo: `En Ventas el PLU de este artículo es ${enMaestro.plu}.`,
      });
      continue;
    }

    filas.push({
      ...base,
      decision: "SIN_CAMBIOS",
      pluAnterior: p.ventasPlu,
      pluNuevo: enMaestro.plu,
      motivo: null,
    });
  }

  return {
    revisados: filas.length,
    corregidos: filas.filter((f) => f.decision === "PLU_CORREGIDO").length,
    aRevisar: filas.filter((f) => f.decision === "A_REVISAR").length,
    filas,
  };
}

export interface VistaPreviaDeVinculos {
  maestro: number;
  locales: number;
  resumen: Record<EstadoDeFila, number>;
  filas: FilaDeVinculo[];
  articulosDeVentas: Pick<
    ArticuloDeVentas,
    "id" | "plu" | "descripcion" | "unidad" | "habilitado"
  >[];
}

/** Qué vínculos se propondrían. **No escribe nada.** */
export async function vistaPreviaDeVinculos(
  opciones: {
    ruta?: string;
    maestro?: ArticuloDeVentas[];
    documentId?: string;
  } = {},
): Promise<VistaPreviaDeVinculos> {
  const deVentas =
    opciones.maestro ??
    (opciones.ruta
      ? cargarMaestroDeVentas(opciones.ruta)
      : await maestroDeVentas());
  /* 18/12/2026: con un comprobante, sólo los artículos de sus renglones (Los Calvos primero). */
  const delComprobante = opciones.documentId
    ? (
        await prisma.documentItem.findMany({
          where: { documentId: opciones.documentId, productId: { not: null } },
          select: { productId: true },
        })
      ).flatMap((i) => (i.productId ? [i.productId] : []))
    : null;
  const locales = (await prisma.product.findMany({
    ...(delComprobante ? { where: { id: { in: delComprobante } } } : {}),
    orderBy: { internalCode: "asc" },
    select: {
      id: true,
      internalCode: true,
      normalizedName: true,
      barcode: true,
      purchaseUnit: true,
      active: true,
      ventasArticuloId: true,
      ventasVinculo: true,
    },
  })) as ArticuloLocal[];

  const filas = emparejar(locales, deVentas);
  const resumen: Record<EstadoDeFila, number> = {
    CANDIDATO: 0,
    A_REVISAR: 0,
    SIN_CANDIDATO: 0,
    VINCULADO: 0,
  };
  for (const f of filas) resumen[f.estado] += 1;

  return {
    maestro: deVentas.length,
    locales: locales.length,
    resumen,
    filas,
    /* Para elegir a mano cuando no hay candidato: sólo lo necesario, sin precios. */
    articulosDeVentas: deVentas.map((a) => ({
      id: a.id,
      plu: a.plu,
      descripcion: a.descripcion,
      unidad: a.unidad,
      habilitado: a.habilitado,
    })),
  };
}

/**
 * Confirma el vínculo de una ficha local con un artículo de Ventas.
 *
 * Lo único que escribe son las columnas del vínculo. El id local, las
 * facturas, los costos y los saldos quedan intactos: no se fusiona nada.
 */
export async function confirmarVinculo(
  user: AuthUser,
  entrada: {
    productId: string;
    ventasArticuloId: string;
    plu: number;
    unidadDeVentas: "KG" | "UNIT";
    criterio?: CriterioDeVinculo;
    /** Para dejarlo a revisión en vez de vincularlo, con su motivo. */
    aRevisar?: string;
  },
) {
  if (!hasPermission(user, PERMISSIONS.PRODUCTOS_GESTIONAR)) {
    throw new ForbiddenError(
      "No tenés permiso para vincular artículos con Ventas.",
    );
  }

  const producto = await prisma.product.findUnique({
    where: { id: entrada.productId },
  });
  if (!producto)
    throw new ValidationError("Ese artículo no existe en Compras.");

  const ocupado = await prisma.product.findFirst({
    where: {
      ventasArticuloId: entrada.ventasArticuloId,
      id: { not: entrada.productId },
    },
    select: { id: true, internalCode: true, normalizedName: true },
  });
  if (ocupado) {
    throw new ValidationError(
      `Ese artículo de Ventas ya está vinculado a «${ocupado.normalizedName}» (PLU ${ocupado.internalCode}). ` +
        "Dos fichas apuntando al mismo maestro publicarían dos costos para el mismo artículo.",
    );
  }

  const unidadDistinta = producto.purchaseUnit !== entrada.unidadDeVentas;
  const nota =
    entrada.aRevisar ??
    (unidadDistinta
      ? `La unidad no coincide: ${producto.purchaseUnit} acá, ${entrada.unidadDeVentas} en Ventas.`
      : null);
  const estado =
    entrada.aRevisar || unidadDistinta ? "EN_REVISION" : "VINCULADO";

  const actualizado = await prisma.product.update({
    where: { id: entrada.productId },
    data: {
      ventasArticuloId: entrada.ventasArticuloId,
      ventasPlu: entrada.plu,
      ventasVinculo: estado,
      ventasVinculoPor: entrada.criterio ?? "MANUAL",
      ventasVinculoEn: ahora(),
      ventasVinculoPorId: user.id,
      ventasVinculoNota: nota,
    },
  });

  await recordAudit({
    userId: user.id,
    action: AUDIT_ACTIONS.ARTICULO_VINCULADO_A_VENTAS,
    entity: "Product",
    entityId: producto.id,
    before: {
      ventasArticuloId: producto.ventasArticuloId,
      estado: producto.ventasVinculo,
    },
    after: {
      ventasArticuloId: actualizado.ventasArticuloId,
      ventasPlu: actualizado.ventasPlu,
      estado: actualizado.ventasVinculo,
      criterio: actualizado.ventasVinculoPor,
      nota,
    },
  });

  return {
    productId: actualizado.id,
    ventasArticuloId: actualizado.ventasArticuloId,
    ventasPlu: actualizado.ventasPlu,
    estado: actualizado.ventasVinculo,
    nota,
  };
}

/** Los que no se pueden publicar todavía, para tenerlos a la vista. */
export async function pendientesDeVinculacion() {
  const filas = await prisma.product.findMany({
    where: { ventasVinculo: { not: "VINCULADO" }, active: true },
    orderBy: { internalCode: "asc" },
    select: {
      id: true,
      internalCode: true,
      normalizedName: true,
      purchaseUnit: true,
      ventasVinculo: true,
      ventasVinculoNota: true,
    },
  });
  return filas.map((f) => ({
    productId: f.id,
    plu: f.internalCode,
    articulo: f.normalizedName,
    unidad: f.purchaseUnit,
    estado: f.ventasVinculo,
    motivo: f.ventasVinculoNota,
  }));
}
