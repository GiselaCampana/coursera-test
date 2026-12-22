import "server-only";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { prisma } from "@/lib/db";
import { Prisma } from "@prisma/client";
import { ForbiddenError, ValidationError } from "@/lib/errors";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { hasPermission, type AuthUser } from "@/lib/auth/session";
import { ahora } from "@/lib/datetime";
import {
  clasificarCodigosDeProveedor,
  clasificarEanPropio,
} from "@/lib/domain/codigo-comercial";
import {
  comoSeLeeLaPresentacion,
  compararPresentaciones,
  leerPresentacion,
} from "@/lib/domain/presentacion";
import {
  parecidoDeNombres,
  sugerirCandidatos,
  type Sugerencia,
} from "@/lib/domain/parecido-de-articulo";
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

export type CriterioDeVinculo =
  | "PLU"
  | "CODIGO"
  | "PLU_Y_CODIGO"
  /**
   * El código con el que un proveedor nombra al artículo coincide con un código
   * comercial del maestro.
   *
   * Pasa cuando el proveedor factura con el EAN, que es bastante común. Es una
   * igualdad exacta, no un parecido: encuentra al candidato y después decide
   * una persona, igual que los otros dos.
   */
  | "CODIGO_PROVEEDOR"
  | "MANUAL";

/**
 * **Por qué una fila quedó a revisar**, en una palabra y no en una frase.
 *
 * «142 pendientes» es un número que no se puede trabajar. Con el tipo son
 * montones que se atacan distinto, y dos de ellos ni siquiera se arreglan del
 * lado de Compras.
 */
export type TipoDeConflicto =
  /**
   * Ningún código comercial verificado confirma el vínculo.
   *
   * Vale para el cruce de números —el código interno de Compras no es la
   * numeración de Caja— y para la numeración interna de un proveedor. Los dos
   * encuentran al candidato; ninguno prueba que sea el mismo artículo.
   */
  | "SIN_CODIGO_COMERCIAL"
  /** El PLU y los códigos apuntan a artículos distintos de Caja. */
  | "CODIGOS"
  /**
   * El código coincide pero las descripciones no comparten ni una palabra.
   *
   * Un EAN válido puede estar mal cargado o haber sido reasignado. Que además
   * los nombres sean ajenos es la señal de que el código está equivocado.
   */
  | "NOMBRE_NO_COINCIDE"
  /** Más de una ficha de Compras reclama el mismo artículo de Caja. */
  | "NO_ES_UNICO"
  /** Acá está en kilos y en Caja por unidad, o al revés. */
  | "UNIDAD"
  /** Caja contra botella: mismo número, distinta presentación. */
  | "PRESENTACION"
  /** El artículo existe en Caja pero está deshabilitado. */
  | "DESHABILITADO"
  /** La ficha de Compras está dada de baja. */
  | "ARTICULO_INACTIVO"
  /** Alguien lo dejó a revisión a mano. */
  | "EN_REVISION"
  /** Vinculado a un artículo que el maestro ya no trae. */
  | "VINCULO_HUERFANO"
  /** Ya vinculado, pero sin código comercial que lo respalde. */
  | "VINCULO_SIN_EVIDENCIA";

export const CONFLICTOS: readonly TipoDeConflicto[] = [
  "SIN_CODIGO_COMERCIAL",
  "CODIGOS",
  "NOMBRE_NO_COINCIDE",
  "NO_ES_UNICO",
  "UNIDAD",
  "PRESENTACION",
  "ARTICULO_INACTIVO",
  "DESHABILITADO",
  "EN_REVISION",
  "VINCULO_HUERFANO",
  "VINCULO_SIN_EVIDENCIA",
] as const;

export const COMO_SE_LLAMA_EL_CONFLICTO: Record<TipoDeConflicto, string> = {
  SIN_CODIGO_COMERCIAL: "Sin código de barras que lo confirme",
  CODIGOS: "Los códigos se contradicen",
  NOMBRE_NO_COINCIDE: "El código coincide pero los nombres no",
  NO_ES_UNICO: "Dos fichas reclaman el mismo artículo de Caja",
  UNIDAD: "La unidad no coincide",
  PRESENTACION: "La presentación no coincide",
  ARTICULO_INACTIVO: "El artículo está dado de baja en Compras",
  DESHABILITADO: "Deshabilitado en Caja",
  EN_REVISION: "Dejado a revisión a mano",
  VINCULO_HUERFANO: "Vinculado a un artículo que ya no está",
  VINCULO_SIN_EVIDENCIA: "Ya vinculado, sin código comercial que lo respalde",
};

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
  /** El PLU que quedó copiado al vincular. Nulo mientras no haya vínculo. */
  ventasPlu?: number | null;
  /**
   * Cómo nombra cada proveedor a este artículo.
   *
   * Dos cosas a la vez: un criterio más para encontrar al candidato, y el dato
   * que hace falta para no confundir tres números distintos en la pantalla.
   * «ART-00228 en Errecalde» no es el PLU ni el código interno.
   */
  codigosDeProveedor?: { proveedor: string; codigo: string }[];
}

export interface FilaDeVinculo {
  productId: string;
  /**
   * El PLU de Ventas y Caja, o null mientras no haya vínculo confirmado.
   *
   * Era el código interno de Compras mostrado con la etiqueta «PLU», que es
   * justamente la confusión que esta pantalla existe para resolver.
   */
  plu: string | null;
  /** El código con el que Compras conoce al artículo. Nunca es el PLU. */
  codigoInterno: string;
  /** Y cómo lo nombra cada proveedor. Tampoco son el PLU. */
  codigosDeProveedor: { proveedor: string; codigo: string }[];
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
  /** Lo mismo, clasificado, para poder contarlo y filtrarlo. */
  conflictos: TipoDeConflicto[];
  /** ¿La ficha de Compras está activa? Una dada de baja no entra en tandas. */
  activo: boolean;
  /**
   * Candidatos propuestos por parecido, cuando ningún código encontró nada.
   *
   * Son una ayuda para la revisión manual: ordenan mil ciento cuarenta
   * artículos en cinco. **No vinculan.**
   */
  sugerencias: Sugerencia[];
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

  /*
   * **Unicidad: una pasada previa, antes de decidir nada.**
   *
   * Un código comercial que resuelve a un solo artículo de Caja todavía puede
   * no ser único del otro lado: dos fichas de Compras pueden reclamar el mismo
   * artículo —el mismo EAN cargado dos veces, o un artículo duplicado en el
   * catálogo—. Vincular las dos publicaría dos costos para el mismo producto,
   * y el último en llegar pisaría al anterior sin que nadie lo note.
   *
   * No se puede saber mirando una fila sola, así que se cuenta antes: a qué
   * artículo de Caja apuntaría cada ficha, y cuántas apuntan a cada uno.
   */
  const reclamos = new Map<string, number>();
  for (const l of locales) {
    if (l.ventasArticuloId) continue;
    const plu = pluNumerico(l.internalCode);
    const candidatos = new Set<string>();
    for (const a of plu === null ? [] : (porPlu.get(plu) ?? [])) candidatos.add(a.id);
    const propio = clasificarEanPropio(l.barcode);
    for (const c of [
      ...(propio ? [propio] : []),
      ...clasificarCodigosDeProveedor(l.codigosDeProveedor),
    ]) {
      for (const a of porCodigo.get(c.codigo) ?? []) candidatos.add(a.id);
    }
    /* Sólo cuenta cuando hay un único candidato: si hay dos, ya va a revisión. */
    if (candidatos.size === 1) {
      const id = [...candidatos][0]!;
      reclamos.set(id, (reclamos.get(id) ?? 0) + 1);
    }
  }

  return locales.map((l) => {
    const presentacionLocal = leerPresentacion(l.normalizedName);
    const base = {
      productId: l.id,
      plu:
        l.ventasVinculo === "VINCULADO" && l.ventasPlu != null
          ? String(l.ventasPlu)
          : null,
      codigoInterno: l.internalCode,
      codigosDeProveedor: l.codigosDeProveedor ?? [],
      articulo: l.normalizedName,
      unidadLocal: l.purchaseUnit,
      activo: l.active,
    };

    if (l.ventasArticuloId) {
      const ya = porId.get(l.ventasArticuloId) ?? null;

      /*
       * **Auditar lo que ya está vinculado, sin tocarlo.**
       *
       * Los vínculos que existen hoy se hicieron con la regla vieja, cuando un
       * cruce de números alcanzaba. Rehacerlos automáticamente sería peor que
       * el problema: se perdería una decisión que alguien pudo haber tomado
       * bien. Así que se los mide con la regla de hoy y se dice lo que falta,
       * sin cambiar una fila.
       */
      const confirmaElVinculo =
        ya !== null &&
        [
          ...(clasificarEanPropio(l.barcode) ? [clasificarEanPropio(l.barcode)!] : []),
          ...clasificarCodigosDeProveedor(l.codigosDeProveedor),
        ].some(
          (c) => c.confirma && (porCodigo.get(c.codigo) ?? []).some((a) => a.id === ya.id),
        );
      const reparosDelVinculo: string[] = [];
      const conflictosDelVinculo = new Set<TipoDeConflicto>();
      if (ya && !confirmaElVinculo) {
        conflictosDelVinculo.add("VINCULO_SIN_EVIDENCIA");
        reparosDelVinculo.push(
          "Este vínculo no tiene ningún código comercial que lo confirme. Se hizo con la regla " +
            "anterior. No se cambió nada: conviene mirarlo y, si es correcto, dejarlo como está.",
        );
      }
      if (!l.active) {
        conflictosDelVinculo.add("ARTICULO_INACTIVO");
        reparosDelVinculo.push("Además, la ficha está dada de baja en Compras.");
      }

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
              ? reparosDelVinculo
              : [
                  "Está vinculado a un artículo que el maestro no trae. Puede ser una " +
                    "exportación vieja, o el artículo dejó de existir en Ventas.",
                ],
        sugerencias: [] as Sugerencia[],
        conflictos:
          l.ventasVinculo === "EN_REVISION"
            ? (["EN_REVISION"] as TipoDeConflicto[])
            : ya
              ? CONFLICTOS.filter((c) => conflictosDelVinculo.has(c))
              : (["VINCULO_HUERFANO"] as TipoDeConflicto[]),
      };
    }

    const plu = pluNumerico(l.internalCode);
    const porNumero = plu === null ? [] : (porPlu.get(plu) ?? []);

    /*
     * **Qué código es evidencia y qué código es el número de alguien.**
     *
     * 22/12/2026. Antes cualquier coincidencia alcanzaba para vincular sola.
     * Dos cosas mostraron que no:
     *
     *  - El **código interno** de Compras viene del Control de Stock anterior
     *    y no es la numeración de Caja: el 1004 es el PLU 2612, el 1005 el
     *    2133, el 1006 el 2112. Que alguno cruce es azar.
     *  - El **código de un proveedor** identifica mercadería adentro de ese
     *    proveedor y en ningún otro lado. «ART-00228» de Errecalde no dice
     *    nada sobre el maestro de Caja.
     *
     * Lo único que identifica mercadería en todo el mundo es un EAN/GTIN con
     * su dígito verificador. Así que los códigos se clasifican por su forma, no
     * por el campo del que salen: un proveedor que factura con el EAN aporta
     * evidencia, y uno que factura con su numeración interna aporta una pista.
     *
     * Todos sirven para **encontrar** candidatos. Sólo los verificados
     * **confirman**.
     */
    const codigos = [
      ...(clasificarEanPropio(l.barcode) ? [clasificarEanPropio(l.barcode)!] : []),
      ...clasificarCodigosDeProveedor(l.codigosDeProveedor),
    ];
    const hallados = codigos.map((c) => ({ c, articulos: porCodigo.get(c.codigo) ?? [] }));
    const porCodigoComercial = hallados.flatMap((h) => (h.c.confirma ? h.articulos : []));
    const porNumeroDeProveedor = hallados.flatMap((h) => (h.c.confirma ? [] : h.articulos));
    /* Para nombrar el criterio: no es lo mismo el código de la ficha que el del proveedor. */
    const porEanPropio = hallados.flatMap((h) =>
      h.c.origen === "EAN_PROPIO" ? h.articulos : [],
    );

    const todos = [...porNumero];
    for (const a of [...porCodigoComercial, ...porNumeroDeProveedor])
      if (!todos.some((x) => x.id === a.id)) todos.push(a);

    /*
     * Las sugerencias por parecido, para lo que no tiene candidato.
     *
     * Acortan una lista de mil ciento cuarenta a cinco. No vinculan ni
     * proponen un ganador: ordenan para que la revisión manual sea posible.
     */
    const sugerencias =
      todos.length === 0
        ? sugerirCandidatos(
            {
              descripcion: l.normalizedName,
              unidad: l.purchaseUnit,
              presentacion: presentacionLocal,
            },
            deVentas,
          )
        : [];

    if (todos.length === 0) {
      return {
        ...base,
        candidato: null,
        candidatos: [],
        criterio: null,
        estado: "SIN_CANDIDATO" as const,
        sugerencias,
        conflictos: [] as TipoDeConflicto[],
        reparos:
          plu === null
            ? [
                "El código interno no es un número de PLU, y no hay código comercial ni " +
                  "código de proveedor que coincida: no hay por dónde buscarlo. Puede ser " +
                  "un insumo interno, que no lleva PLU.",
              ]
            : [
                "Ningún artículo de Ventas tiene este número ni estos códigos comerciales.",
              ],
      };
    }

    const reparos: string[] = [];
    const conflictos = new Set<TipoDeConflicto>();
    if (todos.length > 1) {
      conflictos.add("CODIGOS");
      reparos.push(
        "El PLU y los códigos comerciales apuntan a artículos distintos de Ventas. " +
          "Lo resuelve una persona: automáticamente no se vincula ninguno.",
      );
    }

    const unico = todos.length === 1 ? todos[0]! : null;
    const porNumeroSolo = unico !== null && porNumero.some((a) => a.id === unico.id);
    const confirmado = unico !== null && porCodigoComercial.some((a) => a.id === unico.id);
    const porProveedorSinVerificar =
      unico !== null && porNumeroDeProveedor.some((a) => a.id === unico.id);

    const criterio: CriterioDeVinculo | null =
      unico === null
        ? null
        : porNumeroSolo && confirmado
          ? "PLU_Y_CODIGO"
          : porNumeroSolo
            ? "PLU"
            : porEanPropio.some((a) => a.id === unico.id)
              ? "CODIGO"
              : "CODIGO_PROVEEDOR";

    /*
     * **Sin un código comercial verificado, no se vincula solo.**
     *
     * Vale igual para el cruce de números y para el código interno de un
     * proveedor: los dos encuentran, ninguno prueba. La fila va a revisión
     * CON su candidato propuesto, así que el trabajo no se pierde: una persona
     * lo acepta o lo cambia.
     */
    if (unico && !confirmado) {
      conflictos.add("SIN_CODIGO_COMERCIAL");
      reparos.push(
        porNumeroSolo
          ? `El único indicio es que el código interno ${l.internalCode} coincide con el PLU ` +
              `${unico.plu} de Caja, y las dos numeraciones no son la misma: la de Compras viene ` +
              "del Control de Stock anterior. Ningún código de barras lo confirma."
          : "El único indicio es la numeración interna de un proveedor, que identifica " +
              "mercadería adentro de ese proveedor y en ningún otro lado. Ningún código de " +
              "barras lo confirma.",
      );
    }
    if (porProveedorSinVerificar && !porNumeroSolo && !confirmado) {
      /* Ya quedó dicho arriba; el criterio lo nombra igual para la pantalla. */
    }

    /*
     * **Que el código coincida no prueba que sea el mismo producto.**
     *
     * Un EAN con el dígito verificador correcto puede estar mal cargado de
     * cualquiera de los dos lados, o haber sido reasignado por el proveedor
     * cuando dio de baja un artículo. Si además de cruzar el código las dos
     * descripciones no comparten **una sola palabra**, lo más probable es que
     * el código esté equivocado y no que la bondiola se llame aceite.
     *
     * No se pide parecido: se pide que no sean completamente ajenas. «BONDIOLA
     * AL PAPEL» y «Bondiola Los Calvos» comparten BONDIOLA y pasan.
     */
    if (unico && parecidoDeNombres(l.normalizedName, unico.descripcion) === 0) {
      conflictos.add("NOMBRE_NO_COINCIDE");
      reparos.push(
        `El código coincide pero las descripciones no comparten ninguna palabra: acá ` +
          `«${l.normalizedName}» y en Caja «${unico.descripcion}». Puede ser un código mal ` +
          "cargado de alguno de los dos lados.",
      );
    }

    /* Y la unicidad, que se contó en la pasada previa. */
    if (unico && (reclamos.get(unico.id) ?? 0) > 1) {
      conflictos.add("NO_ES_UNICO");
      reparos.push(
        `Más de una ficha de Compras apunta a «${unico.descripcion}» (PLU ${unico.plu}). ` +
          "Vincular las dos publicaría dos costos para el mismo artículo de Caja y el último " +
          "pisaría al anterior. Hay que decidir cuál corresponde.",
      );
    }

    if (unico && unico.unidad !== l.purchaseUnit) {
      conflictos.add("UNIDAD");
      reparos.push(
        `La unidad no coincide: acá está en ${l.purchaseUnit} y en Ventas en ${unico.unidad}. ` +
          "Un costo por kilo publicado como si fuera por unidad es un costo equivocado, " +
          "así que esto se decide a mano.",
      );
    }

    /*
     * La presentación: el conflicto que no se ve. Mismo PLU, misma unidad, y
     * uno es la caja de doce y el otro la botella.
     */
    const presentacionDelCandidato = unico ? leerPresentacion(unico.descripcion) : null;
    if (
      presentacionDelCandidato &&
      compararPresentaciones(presentacionLocal, presentacionDelCandidato) === "DISTINTA"
    ) {
      conflictos.add("PRESENTACION");
      reparos.push(
        `La presentación no coincide: acá ${comoSeLeeLaPresentacion(presentacionLocal) ?? "sin declarar"} ` +
          `y en Caja ${comoSeLeeLaPresentacion(presentacionDelCandidato) ?? "sin declarar"}. ` +
          "Vincular la caja con la botella publica el costo de la caja como costo de la botella.",
      );
    }

    if (unico && !unico.habilitado) {
      conflictos.add("DESHABILITADO");
      reparos.push("El artículo está deshabilitado en Ventas.");
    }

    /*
     * **Una ficha dada de baja no entra en una tanda.**
     *
     * 22/12/2026: de los primeros vínculos reales, los tres cayeron sobre
     * artículos inactivos. No es casualidad: esta lista muestra las fichas
     * activas y las dadas de baja mezcladas, ordenadas por código interno, y
     * nada en la pantalla las distinguía. Vincular una baja no rompe nada
     * —no publica costos ni participa del stock— pero es trabajo perdido y
     * ensucia la cuenta de lo que falta.
     */
    if (!l.active) {
      conflictos.add("ARTICULO_INACTIVO");
      reparos.push(
        "La ficha de este artículo está dada de baja en Compras. Si ya no se compra, no hace " +
          "falta vincularlo; si se compra, hay que reactivarlo primero.",
      );
    }

    return {
      ...base,
      candidato: unico,
      candidatos: todos,
      criterio,
      estado:
        reparos.length > 0 ? ("A_REVISAR" as const) : ("CANDIDATO" as const),
      sugerencias,
      conflictos: CONFLICTOS.filter((c) => conflictos.has(c)),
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
  /**
   * El resumen de TODO el catálogo, no sólo de lo que pasó el filtro.
   *
   * Los dos números hacen falta: el del filtro dice qué estoy mirando, y el del
   * total dice cuánto falta. Sin el segundo, filtrar por un proveedor hace
   * parecer que quedan tres artículos pendientes cuando quedan trescientos.
   */
  resumenDelCatalogo: Record<EstadoDeFila, number>;
  /**
   * De todo el catálogo, cuántas filas tiene cada conflicto.
   *
   * No suma `A_REVISAR`: una fila puede tener dos a la vez y cuenta en los dos
   * montones. Cada número contesta «¿cuántas filas destrabo si resuelvo
   * ESTO?», que es la pregunta con la que se reparte el trabajo.
   */
  conflictosDelCatalogo: Record<TipoDeConflicto, number>;
  /** Lo mismo, de lo que pasó el filtro. */
  conflictos: Record<TipoDeConflicto, number>;
  /** Los proveedores que tienen artículos, para el filtro. */
  proveedores: { id: string; nombre: string; articulos: number }[];
  filas: FilaDeVinculo[];
  articulosDeVentas: Pick<
    ArticuloDeVentas,
    "id" | "plu" | "descripcion" | "unidad" | "habilitado"
  >[];
  diagnostico: DiagnosticoDeVinculos;
}

/**
 * 22/12/2026: el estado del maestro único, para saber si se puede confiar.
 *
 * Vinculados, pendientes, duplicados (dos fichas de Compras atadas al mismo
 * artículo de Caja, o al mismo PLU) e incompatibles (el artículo ya no está en
 * el maestro, cambió su PLU, está deshabilitado o su unidad no es la de
 * existencia). Y de dónde salió el maestro: el pedido firmado a Caja o una
 * exportación.
 */
export interface DiagnosticoDeVinculos {
  origen: "FIRMADO" | "CON_SESION" | "EXPORTACION";
  consultadoEn: string;
  maestro: number;
  activos: number;
  vinculados: number;
  pendientes: number;
  duplicados: {
    clave: string;
    motivo: string;
    locales: { codigoInterno: string; articulo: string }[];
  }[];
  incompatibles: {
    codigoInterno: string;
    articulo: string;
    plu: number | null;
    motivo: string;
  }[];
}

export function origenDelMaestro(): DiagnosticoDeVinculos["origen"] {
  if (rutaDelMaestroFirmado() && process.env.VENTAS_SECRETO_COMPRAS?.trim()) return "FIRMADO";
  if (process.env.VENTAS_MAESTRO_URL?.trim()) return "CON_SESION";
  return "EXPORTACION";
}

/** **Puro**: cruza las fichas locales con el maestro y dice qué no cierra. */
export function diagnosticar(
  locales: (ArticuloLocal & { unidadDeExistencia?: "KG" | "UNIT" | null })[],
  maestro: ArticuloDeVentas[],
  origen: DiagnosticoDeVinculos["origen"],
  ahora: Date,
): DiagnosticoDeVinculos {
  const porId = new Map(maestro.map((a) => [a.id, a]));
  const activos = locales.filter((l) => l.active);
  const vinculados = activos.filter((l) => l.ventasVinculo === "VINCULADO" && l.ventasArticuloId);
  const agrupar = (clave: (l: ArticuloLocal) => string | null) => {
    const m = new Map<string, ArticuloLocal[]>();
    for (const l of vinculados) {
      const k = clave(l);
      if (!k) continue;
      m.set(k, [...(m.get(k) ?? []), l]);
    }
    return [...m.entries()].filter(([, ls]) => ls.length > 1);
  };
  const comoLocal = (l: ArticuloLocal) => ({
    codigoInterno: l.internalCode,
    articulo: l.normalizedName,
  });
  const duplicados = [
    ...agrupar((l) => l.ventasArticuloId).map(([id, ls]) => ({
      clave: `articulo:${id}`,
      motivo: `${ls.length} fichas de Compras atadas al mismo artículo de Caja (PLU ${
        porId.get(id)?.plu ?? ls[0]?.ventasPlu ?? "?"
      }).`,
      locales: ls.map(comoLocal),
    })),
    ...agrupar((l) => (l.ventasPlu ? String(l.ventasPlu) : null))
      .filter(([, ls]) => new Set(ls.map((l) => l.ventasArticuloId)).size > 1)
      .map(([plu, ls]) => ({
        clave: `plu:${plu}`,
        motivo: `El PLU ${plu} quedó copiado en fichas atadas a artículos distintos de Caja.`,
        locales: ls.map(comoLocal),
      })),
  ];
  const incompatibles: DiagnosticoDeVinculos["incompatibles"] = [];
  for (const l of vinculados) {
    const a = porId.get(l.ventasArticuloId!);
    const fila = (motivo: string) =>
      incompatibles.push({ ...comoLocal(l), plu: l.ventasPlu ?? null, motivo });
    if (!a) {
      fila("El artículo de Caja ya no está en el maestro.");
      continue;
    }
    if (l.ventasPlu != null && a.plu !== l.ventasPlu) {
      fila(`El PLU cambió en Caja: ${l.ventasPlu} → ${a.plu}.`);
    }
    if (!a.habilitado) fila("Está deshabilitado en Caja.");
    if (l.unidadDeExistencia && l.unidadDeExistencia !== a.unidad) {
      fila(
        `Caja lo vende por ${a.unidad === "KG" ? "kilo" : "unidad"} y la existencia de Compras va por ${
          l.unidadDeExistencia === "KG" ? "kilo" : "unidad"
        }.`,
      );
    }
  }
  return {
    origen,
    consultadoEn: ahora.toISOString(),
    maestro: maestro.length,
    activos: activos.length,
    vinculados: vinculados.length,
    pendientes: activos.length - vinculados.length,
    duplicados,
    incompatibles,
  };
}

export interface FiltroDeVinculos {
  ruta?: string;
  maestro?: ArticuloDeVentas[];
  /** Sólo los artículos de ese comprobante. */
  documentId?: string;
  /**
   * Sólo los artículos de ese proveedor.
   *
   * «De ese proveedor» quiere decir dos cosas, y las dos cuentan: que sea su
   * proveedor habitual, o que ese proveedor le haya puesto un código alguna
   * vez. Lo segundo es lo que hace que la lista sirva para trabajar factura por
   * factura: el artículo aparece bajo el proveedor que lo factura, aunque su
   * proveedor habitual sea otro.
   */
  supplierId?: string;
  estado?: EstadoDeFila;
  /** Busca en el nombre, el código interno y los códigos de proveedor. */
  texto?: string;
  /** Tope de filas devueltas. El resumen sigue contando todo. */
  limite?: number;
}

/** Qué vínculos se propondrían. **No escribe nada.** */
export async function vistaPreviaDeVinculos(
  opciones: FiltroDeVinculos = {},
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
  const texto = opciones.texto?.trim();
  const where: Prisma.ProductWhereInput = {
    ...(delComprobante ? { id: { in: delComprobante } } : {}),
    ...(opciones.supplierId
      ? {
          OR: [
            { defaultSupplierId: opciones.supplierId },
            { aliases: { some: { supplierId: opciones.supplierId } } },
          ],
        }
      : {}),
    ...(texto
      ? {
          AND: [
            {
              OR: [
                { normalizedName: { contains: texto, mode: "insensitive" } },
                { internalCode: { contains: texto, mode: "insensitive" } },
                { barcode: { contains: texto, mode: "insensitive" } },
                {
                  aliases: {
                    some: {
                      supplierCode: { contains: texto, mode: "insensitive" },
                    },
                  },
                },
              ],
            },
          ],
        }
      : {}),
  };

  const SELECCION = {
    id: true,
    internalCode: true,
    normalizedName: true,
    barcode: true,
    purchaseUnit: true,
    active: true,
    ventasArticuloId: true,
    ventasVinculo: true,
    ventasPlu: true,
    stockConfig: { select: { stockUnit: true, status: true } },
    aliases: {
      where: { supplierCode: { not: null } },
      select: {
        supplierCode: true,
        supplier: { select: { tradeName: true } },
      },
    },
  } satisfies Prisma.ProductSelect;

  const comoLocal = (p: Prisma.ProductGetPayload<{ select: typeof SELECCION }>) =>
    ({
      id: p.id,
      internalCode: p.internalCode,
      normalizedName: p.normalizedName,
      barcode: p.barcode,
      purchaseUnit: p.purchaseUnit,
      active: p.active,
      ventasArticuloId: p.ventasArticuloId,
      ventasVinculo: p.ventasVinculo,
      ventasPlu: p.ventasPlu,
      codigosDeProveedor: p.aliases.flatMap((a) =>
        a.supplierCode
          ? [
              {
                proveedor: a.supplier?.tradeName ?? "Proveedor",
                codigo: a.supplierCode,
              },
            ]
          : [],
      ),
    }) satisfies ArticuloLocal;

  /*
   * Dos consultas y no una: el resumen del catálogo entero tiene que seguir
   * siendo del catálogo entero aunque la lista esté filtrada. Sin eso, filtrar
   * por un proveedor hace parecer que quedan tres pendientes cuando quedan
   * trescientos.
   */
  const [filtrados, todosLosLocales, proveedores] = await Promise.all([
    prisma.product.findMany({
      where,
      orderBy: { internalCode: "asc" },
      select: SELECCION,
    }),
    prisma.product.findMany({ orderBy: { internalCode: "asc" }, select: SELECCION }),
    prisma.supplier.findMany({
      select: {
        id: true,
        tradeName: true,
        _count: { select: { products: true, productAliases: true } },
      },
      orderBy: { tradeName: "asc" },
    }),
  ]);

  const locales = filtrados.map(comoLocal);
  const vacio = (): Record<EstadoDeFila, number> => ({
    CANDIDATO: 0,
    A_REVISAR: 0,
    SIN_CANDIDATO: 0,
    VINCULADO: 0,
  });

  const sinConflictos = (): Record<TipoDeConflicto, number> =>
    Object.fromEntries(CONFLICTOS.map((c) => [c, 0])) as Record<TipoDeConflicto, number>;

  const resumenDelCatalogo = vacio();
  const conflictosDelCatalogo = sinConflictos();
  for (const f of emparejar(todosLosLocales.map(comoLocal), deVentas)) {
    resumenDelCatalogo[f.estado] += 1;
    for (const c of f.conflictos) conflictosDelCatalogo[c] += 1;
  }

  const todasLasFilas = emparejar(locales, deVentas);
  const resumen = vacio();
  const conflictos = sinConflictos();
  for (const f of todasLasFilas) {
    resumen[f.estado] += 1;
    for (const c of f.conflictos) conflictos[c] += 1;
  }

  const porEstado = opciones.estado
    ? todasLasFilas.filter((f) => f.estado === opciones.estado)
    : todasLasFilas;
  const filas = porEstado.slice(0, Math.min(opciones.limite ?? 300, 1000));

  return {
    maestro: deVentas.length,
    locales: locales.length,
    resumen,
    resumenDelCatalogo,
    conflictos,
    conflictosDelCatalogo,
    proveedores: proveedores
      .map((p) => ({
        id: p.id,
        nombre: p.tradeName,
        articulos: p._count.products + p._count.productAliases,
      }))
      .filter((p) => p.articulos > 0),
    filas,
    diagnostico: diagnosticar(
      todosLosLocales.map((p) => ({
        ...comoLocal(p),
        unidadDeExistencia:
          p.stockConfig?.status === "APROBADA" ? (p.stockConfig.stockUnit ?? null) : null,
      })),
      deVentas,
      opciones.maestro || opciones.ruta ? "EXPORTACION" : origenDelMaestro(),
      new Date(),
    ),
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
      `Ese artículo de Ventas ya está vinculado a «${ocupado.normalizedName}» ` +
        `(código interno ${ocupado.internalCode}). ` +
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

/**
 * Cuántos vínculos entran en una tanda.
 *
 * El tope no es por rendimiento: es porque a partir de cierto número dejar de
 * ser una decisión. Confirmar doscientos vínculos de una es revisar doscientos;
 * confirmar dos mil es apretar un botón.
 */
export const TOPE_DE_LA_TANDA = 200;

export interface ResultadoDeLaTanda {
  vinculados: number;
  salteados: { productId: string; motivo: string }[];
  /** Los códigos internos de lo que se vinculó, para el aviso. */
  codigos: string[];
}

/**
 * **Confirma de una tanda los vínculos inequívocos.**
 *
 * Inequívoco quiere decir lo que ya decía la vista previa: un solo candidato,
 * por PLU o por código comercial, con la unidad coincidente y el artículo
 * habilitado en Ventas. Todo lo demás —dos candidatos, unidad distinta,
 * deshabilitado— queda afuera y se revisa de a uno. Eso es lo que separa esto
 * de vincular por parecido, que es lo que no se hace nunca.
 *
 * Tres recaudos, y los tres tienen una razón concreta:
 *
 *  - **Se recalcula acá.** No se confía en lo que manda la pantalla: entre que
 *    se dibujó la lista y se apretó el botón alguien pudo vincular uno de esos
 *    artículos desde otro lado.
 *  - **`esperado` tiene que coincidir.** Si la cuenta cambió entre mirar y
 *    confirmar, no se escribe NADA. Una tanda que vincula más de lo que la
 *    persona vio es una tanda que nadie revisó.
 *  - **Una sola entrada de auditoría**, con los códigos. Doscientas entradas
 *    sueltas no dicen que fue una decisión; una con la lista, sí.
 */
export async function confirmarVinculosEnBloque(
  user: AuthUser,
  entrada: {
    productIds: string[];
    /** Cuántos esperaba vincular quien apretó el botón. */
    esperado: number;
    /** El filtro con el que se armó la lista, para recalcular lo mismo. */
    supplierId?: string;
    /** El maestro, cuando no se lo lee de la exportación. Para las pruebas. */
    maestro?: ArticuloDeVentas[];
  },
): Promise<ResultadoDeLaTanda> {
  if (!hasPermission(user, PERMISSIONS.PRODUCTOS_GESTIONAR)) {
    throw new ForbiddenError(
      "No tenés permiso para vincular artículos con Ventas.",
    );
  }
  const pedidos = [...new Set(entrada.productIds)];
  if (pedidos.length === 0) {
    throw new ValidationError("No viene ningún artículo para vincular.");
  }
  if (pedidos.length > TOPE_DE_LA_TANDA) {
    throw new ValidationError(
      `Una tanda admite hasta ${TOPE_DE_LA_TANDA} artículos. Vinieron ${pedidos.length}: ` +
        "por encima de eso deja de ser una decisión revisada.",
    );
  }

  /* Se vuelve a emparejar acá: lo que manda la pantalla puede estar vencido. */
  const vista = await vistaPreviaDeVinculos({
    ...(entrada.supplierId ? { supplierId: entrada.supplierId } : {}),
    ...(entrada.maestro ? { maestro: entrada.maestro } : {}),
    limite: 1000,
  });
  const porId = new Map(vista.filas.map((f) => [f.productId, f]));

  const aVincular: FilaDeVinculo[] = [];
  const salteados: { productId: string; motivo: string }[] = [];
  for (const id of pedidos) {
    const fila = porId.get(id);
    if (!fila) {
      salteados.push({ productId: id, motivo: "Ya no está en la lista." });
    } else if (fila.estado === "VINCULADO") {
      salteados.push({ productId: id, motivo: "Alguien ya lo vinculó." });
    } else if (!fila.activo) {
      salteados.push({
        productId: id,
        motivo: "La ficha está dada de baja en Compras.",
      });
    } else if (fila.estado !== "CANDIDATO" || !fila.candidato) {
      salteados.push({
        productId: id,
        motivo: "Dejó de ser inequívoco: se revisa de a uno.",
      });
    } else {
      aVincular.push(fila);
    }
  }

  if (aVincular.length !== entrada.esperado) {
    throw new ValidationError(
      `La cuenta cambió entre mirar y confirmar: ibas a vincular ${entrada.esperado} y ahora ` +
        `son ${aVincular.length}. No se escribió nada. Volvé a mirar la lista.`,
    );
  }

  /*
   * Y el último recaudo, dentro de la transacción: dos fichas no pueden
   * apuntar al mismo artículo de Ventas, ni siquiera dentro de la misma tanda.
   * Publicarían dos costos para el mismo artículo.
   */
  const codigos: string[] = [];
  await prisma.$transaction(async (tx) => {
    const vistos = new Set<string>();
    for (const f of aVincular) {
      const destino = f.candidato!.id;
      if (vistos.has(destino)) {
        throw new ValidationError(
          "Dos artículos de la tanda apuntan al mismo artículo de Ventas. No se escribió nada.",
        );
      }
      vistos.add(destino);

      const ocupado = await tx.product.findFirst({
        where: { ventasArticuloId: destino, id: { not: f.productId } },
        select: { internalCode: true, normalizedName: true },
      });
      if (ocupado) {
        throw new ValidationError(
          `«${f.articulo}» apunta a un artículo de Ventas que ya tiene a «${ocupado.normalizedName}» ` +
            `(código interno ${ocupado.internalCode}). No se escribió nada.`,
        );
      }

      await tx.product.update({
        where: { id: f.productId },
        data: {
          ventasArticuloId: destino,
          ventasPlu: f.candidato!.plu,
          ventasVinculo: "VINCULADO",
          ventasVinculoPor: f.criterio ?? "MANUAL",
          ventasVinculoEn: ahora(),
          ventasVinculoPorId: user.id,
          ventasVinculoNota: null,
        },
      });
      codigos.push(f.codigoInterno);
    }

    await recordAudit(
      {
        userId: user.id,
        action: AUDIT_ACTIONS.ARTICULO_VINCULADO_A_VENTAS,
        entity: "Product",
        after: {
          tanda: true,
          vinculados: aVincular.length,
          salteados: salteados.length,
          /* Los códigos, para que la entrada diga QUÉ se vinculó y no cuántos. */
          codigosInternos: codigos,
          plus: aVincular.map((f) => f.candidato!.plu),
          proveedor: entrada.supplierId ?? null,
        },
      },
      tx,
    );
  });

  return { vinculados: aVincular.length, salteados, codigos };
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
