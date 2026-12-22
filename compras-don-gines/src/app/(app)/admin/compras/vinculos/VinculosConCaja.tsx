"use client";

import { useCallback, useEffect, useState } from "react";

import { leerJson } from "@/lib/cliente/red";

interface ArticuloDeCaja {
  id: string;
  plu: number;
  descripcion: string;
  unidad: "KG" | "UNIT";
  habilitado?: boolean;
}

interface Fila {
  productId: string;
  /** El PLU de Caja. Nulo mientras no haya vínculo confirmado. */
  plu: string | null;
  /** El código interno de Compras. Nunca es el PLU. */
  codigoInterno: string;
  /** Y cómo lo nombra cada proveedor. Tampoco son el PLU. */
  codigosDeProveedor: { proveedor: string; codigo: string }[];
  articulo: string;
  unidadLocal: "KG" | "UNIT";
  candidato: ArticuloDeCaja | null;
  candidatos: ArticuloDeCaja[];
  criterio: "PLU" | "CODIGO" | "PLU_Y_CODIGO" | "MANUAL" | null;
  estado: "CANDIDATO" | "A_REVISAR" | "SIN_CANDIDATO" | "VINCULADO";
  reparos: string[];
  conflictos: TipoDeConflicto[];
  /** ¿La ficha de Compras está activa? Una dada de baja no entra en tandas. */
  activo: boolean;
  /** Propuestas por parecido, cuando ningún código encontró nada. */
  sugerencias: {
    id: string;
    plu: number;
    descripcion: string;
    unidad: "KG" | "UNIT";
    puntaje: number;
    porque: string[];
  }[];
}

type TipoDeConflicto =
  | "SIN_CODIGO_COMERCIAL"
  | "CODIGOS"
  | "UNIDAD"
  | "PRESENTACION"
  | "ARTICULO_INACTIVO"
  | "DESHABILITADO"
  | "EN_REVISION"
  | "VINCULO_HUERFANO";

/* En el orden en que conviene atacarlos: arriba lo que se arregla acá. */
const CONFLICTOS: { tipo: TipoDeConflicto; titulo: string; queHacer: string }[] = [
  {
    tipo: "SIN_CODIGO_COMERCIAL",
    titulo: "Sin código de barras que lo confirme",
    queHacer:
      "El candidato se encontró por un número —el código interno de Compras o la numeración de " +
      "un proveedor— y ninguno de los dos identifica mercadería fuera de su propio sistema. " +
      "Mirá el candidato propuesto: si es el correcto, vinculalo; si no, elegí otro.",
  },
  {
    tipo: "ARTICULO_INACTIVO",
    titulo: "El artículo está dado de baja en Compras",
    queHacer:
      "Si ya no se compra, no hace falta vincularlo. Si se compra, reactivá la ficha primero.",
  },
  {
    tipo: "PRESENTACION",
    titulo: "La presentación no coincide",
    queHacer:
      "Acá viene en caja y allá suelto, o al revés. Vincularlos publicaría el costo de la caja " +
      "como costo de la unidad.",
  },
  {
    tipo: "UNIDAD",
    titulo: "La unidad no coincide",
    queHacer:
      "Acá está en kilos y en Caja por unidad, o al revés. Hay que decidir cuál es la correcta " +
      "antes de vincular.",
  },
  {
    tipo: "CODIGOS",
    titulo: "Los códigos se contradicen",
    queHacer:
      "El número apunta a un artículo y el código de barras a otro. Hay un dato mal cargado de " +
      "este lado.",
  },
  {
    tipo: "DESHABILITADO",
    titulo: "Deshabilitado en Caja",
    queHacer:
      "El artículo existe en el maestro pero está dado de baja. Se decide entre las dos puntas.",
  },
  {
    tipo: "EN_REVISION",
    titulo: "Dejado a revisión a mano",
    queHacer: "Alguien lo marcó. No publica costos hasta que se confirme.",
  },
  {
    tipo: "VINCULO_HUERFANO",
    titulo: "Vinculado a un artículo que ya no está",
    queHacer: "Quedó atado a algo que el maestro no trae. Puede ser una exportación vieja.",
  },
];

interface Vista {
  maestro: number;
  locales: number;
  resumen: Record<Fila["estado"], number>;
  resumenDelCatalogo: Record<Fila["estado"], number>;
  conflictos: Record<TipoDeConflicto, number>;
  conflictosDelCatalogo: Record<TipoDeConflicto, number>;
  proveedores: { id: string; nombre: string; articulos: number }[];
  filas: Fila[];
  articulosDeVentas: ArticuloDeCaja[];
  diagnostico?: {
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
  };
}

const ORIGEN: Record<string, string> = {
  FIRMADO: "pedido firmado a Caja (en vivo)",
  CON_SESION: "consulta a Caja con sesión",
  EXPORTACION: "exportación guardada (no es en vivo)",
};

/** 22/12/2026: el estado del maestro único, con lo que no cierra a la vista. */
function Diagnostico({ d }: { d: NonNullable<Vista["diagnostico"]> }) {
  return (
    <section className="card card-compacta" data-prueba="vinculos-diagnostico">
      <h2>Diagnóstico del maestro único</h2>
      <p className="chico" data-prueba="vinculos-origen">
        Maestro de Caja leído por {ORIGEN[d.origen]} ·{" "}
        {new Date(d.consultadoEn).toLocaleString("es-AR", {
          timeZone: "America/Argentina/Buenos_Aires",
        })}
      </p>
      <ul className="lista-simple chico">
        <li data-prueba="diag-vinculados">
          Vinculados: <strong>{d.vinculados}</strong> de {d.activos} artículos activos
        </li>
        <li data-prueba="diag-pendientes">
          Pendientes de vincular: <strong>{d.pendientes}</strong>
        </li>
        <li data-prueba="diag-duplicados">
          Duplicados: <strong>{d.duplicados.length}</strong>
        </li>
        <li data-prueba="diag-incompatibles">
          Incompatibles: <strong>{d.incompatibles.length}</strong>
        </li>
      </ul>
      {d.duplicados.length > 0 ? (
        <details>
          <summary>Ver duplicados</summary>
          <ul className="lista-simple chico">
            {d.duplicados.map((x) => (
              <li key={x.clave}>
                {x.motivo}{" "}
                {x.locales.map((l) => `${l.articulo} (cód. interno ${l.codigoInterno})`).join(" · ")}
              </li>
            ))}
          </ul>
        </details>
      ) : null}
      {d.incompatibles.length > 0 ? (
        <details>
          <summary>Ver incompatibles</summary>
          <ul className="lista-simple chico">
            {d.incompatibles.map((x, i) => (
              <li key={`${x.codigoInterno}-${i}`}>
                {x.articulo} (PLU {x.plu ?? "—"}, cód. interno {x.codigoInterno}): {x.motivo}
              </li>
            ))}
          </ul>
        </details>
      ) : null}
    </section>
  );
}

const ESTADO: Record<Fila["estado"], string> = {
  CANDIDATO: "Candidato listo",
  A_REVISAR: "A revisar",
  SIN_CANDIDATO: "Sin candidato",
  VINCULADO: "Vinculado",
};

const unidad = (u: string) => (u === "UNIT" ? "unidad" : "kg");

const CRITERIO: Record<string, string> = {
  PLU: "coincide el PLU",
  CODIGO: "coincide el código de barras",
  PLU_Y_CODIGO: "coinciden el PLU y el código de barras",
  CODIGO_PROVEEDOR: "coincide el código del proveedor",
  MANUAL: "elegido a mano",
};

/**
 * La lista de vínculos. Con la factura autorizada, muestra sólo sus artículos; «Todos» muestra el
 * resto. Confirmar escribe sólo el vínculo (no toca costos, facturas ni saldos) y queda auditado.
 */
export function VinculosConCaja({
  autorizada,
}: {
  autorizada: { id: string; titulo: string } | null;
}) {
  const [documento, setDocumento] = useState<string | null>(
    autorizada?.id ?? null,
  );
  const [proveedor, setProveedor] = useState("");
  const [estado, setEstado] = useState("");
  const [texto, setTexto] = useState("");
  const [buscado, setBuscado] = useState("");
  const [vista, setVista] = useState<Vista | null>(null);
  const [error, setError] = useState("");
  const [mensaje, setMensaje] = useState("");
  const [elegidos, setElegidos] = useState<Record<string, string>>({});
  const [ocupado, setOcupado] = useState<string | null>(null);
  const [tanda, setTanda] = useState<Set<string>>(new Set());

  const cargar = useCallback(async () => {
    setError("");
    try {
      const q = new URLSearchParams();
      if (documento) q.set("documento", documento);
      if (proveedor) q.set("proveedor", proveedor);
      if (estado) q.set("estado", estado);
      if (buscado) q.set("q", buscado);
      const r = await fetch(
        `/api/ventas/vinculos${q.size > 0 ? `?${q.toString()}` : ""}`,
        { cache: "no-store" },
      );
      const cuerpo = await leerJson<Vista>(r, 'No pudimos traer la lista de vínculos');
      setVista(cuerpo);
    } catch (e) {
      setVista(null);
      setError(
        e instanceof Error ? e.message : "No se pudo leer el maestro de Caja.",
      );
    }
  }, [documento, proveedor, estado, buscado]);

  useEffect(() => {
    void cargar();
  }, [cargar]);

  const confirmar = async (
    f: Fila,
    articulo: ArticuloDeCaja,
    aRevisar?: string,
  ) => {
    setMensaje("");
    setError("");
    setOcupado(f.productId);
    try {
      const r = await fetch("/api/ventas/vinculos", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          productId: f.productId,
          ventasArticuloId: articulo.id,
          plu: articulo.plu,
          unidadDeVentas: articulo.unidad,
          criterio:
            f.candidato?.id === articulo.id && f.criterio
              ? f.criterio
              : "MANUAL",
          ...(aRevisar ? { aRevisar } : {}),
        }),
      });
      const cuerpo = (await r.json()) as {
        estado?: string;
        nota?: string | null;
        error?: string;
      };
      if (!r.ok) throw new Error(cuerpo.error ?? `Error ${r.status}`);
      setMensaje(
        cuerpo.estado === "VINCULADO"
          ? `«${f.articulo}» quedó vinculado a ${articulo.plu} · ${articulo.descripcion}.`
          : `«${f.articulo}» quedó a revisión: ${cuerpo.nota ?? ""}`,
      );
      await cargar();
    } catch (e) {
      setError(
        e instanceof Error ? e.message : "No se pudo guardar el vínculo.",
      );
    } finally {
      setOcupado(null);
    }
  };

  /** Las filas inequívocas de lo que se está mirando. */
  /* Una ficha dada de baja no entra en una tanda, aunque sea inequívoca. */
  const inequivocas = (vista?.filas ?? []).filter(
    (f) => f.estado === "CANDIDATO" && f.activo,
  );

  const confirmarTanda = async () => {
    const elegidas = inequivocas.filter((f) => tanda.has(f.productId));
    if (elegidas.length === 0) return;
    if (
      !window.confirm(
        `Van a quedar vinculados ${elegidas.length} artículos con el artículo de Caja que ` +
          "propone cada uno. Los que no son inequívocos no entran. ¿Confirmás?",
      )
    ) {
      return;
    }
    setMensaje("");
    setError("");
    setOcupado("tanda");
    try {
      const r = await fetch("/api/ventas/vinculos", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          productIds: elegidas.map((f) => f.productId),
          /* La cuenta que vio la persona: si cambió, el servidor no escribe nada. */
          esperado: elegidas.length,
          ...(proveedor ? { supplierId: proveedor } : {}),
        }),
      });
      const cuerpo = (await r.json()) as {
        vinculados?: number;
        salteados?: { motivo: string }[];
        error?: string;
      };
      if (!r.ok) throw new Error(cuerpo.error ?? `Error ${r.status}`);
      const salteados = cuerpo.salteados?.length ?? 0;
      setMensaje(
        `Quedaron vinculados ${cuerpo.vinculados ?? 0} artículos` +
          (salteados > 0 ? `; ${salteados} se saltearon y siguen en la lista.` : "."),
      );
      setTanda(new Set());
      await cargar();
    } catch (e) {
      setError(e instanceof Error ? e.message : "No se pudo vincular la tanda.");
    } finally {
      setOcupado(null);
    }
  };

  const articuloElegido = (f: Fila): ArticuloDeCaja | null => {
    const id = elegidos[f.productId];
    if (id) return vista?.articulosDeVentas.find((a) => a.id === id) ?? null;
    return f.candidato;
  };

  return (
    <div data-prueba="vinculos-con-caja">
      <div className="acciones">
        {autorizada ? (
          <button
            type="button"
            className={
              documento === autorizada.id
                ? "boton boton-chico"
                : "boton boton-chico boton-secundario"
            }
            data-prueba="vinculos-factura-autorizada"
            onClick={() => setDocumento(autorizada.id)}
          >
            Factura autorizada: {autorizada.titulo}
          </button>
        ) : null}
        <button
          type="button"
          className={
            documento === null
              ? "boton boton-chico"
              : "boton boton-chico boton-secundario"
          }
          data-prueba="vinculos-todos"
          onClick={() => setDocumento(null)}
        >
          Todos los artículos
        </button>
      </div>

      {/*
        Los filtros. Esta pantalla arrancó siendo la de una factura de un
        proveedor; el catálogo entero no se revisa así. Proveedor, estado y
        buscador son lo que hace falta para trabajar de a tandas: «los
        inequívocos de Errecalde», «los que no tienen candidato».
      */}
      <form
        className="filtros"
        data-prueba="vinculos-filtros"
        onSubmit={(ev) => {
          ev.preventDefault();
          setBuscado(texto.trim());
        }}
      >
        <label className="chico">
          Proveedor{" "}
          <select
            data-prueba="vinculos-proveedor"
            value={proveedor}
            onChange={(ev) => {
              setProveedor(ev.target.value);
              setTanda(new Set());
            }}
          >
            <option value="">Todos</option>
            {(vista?.proveedores ?? []).map((p) => (
              <option key={p.id} value={p.id}>
                {p.nombre} ({p.articulos})
              </option>
            ))}
          </select>
        </label>
        <label className="chico">
          Estado{" "}
          <select
            data-prueba="vinculos-estado"
            value={estado}
            onChange={(ev) => {
              setEstado(ev.target.value);
              setTanda(new Set());
            }}
          >
            <option value="">Todos</option>
            <option value="CANDIDATO">Candidato listo</option>
            <option value="A_REVISAR">A revisar</option>
            <option value="SIN_CANDIDATO">Sin candidato</option>
            <option value="VINCULADO">Vinculado</option>
          </select>
        </label>
        <label className="chico">
          Buscar{" "}
          <input
            type="search"
            data-prueba="vinculos-buscar"
            value={texto}
            placeholder="Nombre, código interno o del proveedor"
            onChange={(ev) => setTexto(ev.target.value)}
          />
        </label>
        <button type="submit" className="boton boton-chico boton-secundario">
          Buscar
        </button>
      </form>

      {error ? (
        <p className="chico negativo" role="alert" data-prueba="vinculos-error">
          {error}
        </p>
      ) : null}
      {mensaje ? (
        <p className="chico" role="status" data-prueba="vinculos-mensaje">
          {mensaje}
        </p>
      ) : null}
      {!vista && !error ? (
        <p className="chico">Leyendo el maestro de Caja…</p>
      ) : null}

      {vista ? (
        <>
          {vista.diagnostico ? <Diagnostico d={vista.diagnostico} /> : null}
          <p className="chico" data-prueba="vinculos-resumen">
            Maestro de Caja: {vista.maestro} artículos · acá: {vista.locales} ·
            vinculados {vista.resumen.VINCULADO} · listos{" "}
            {vista.resumen.CANDIDATO} · a revisar {vista.resumen.A_REVISAR} ·
            sin candidato {vista.resumen.SIN_CANDIDATO}
          </p>
          {/*
            Y la cuenta del catálogo entero, que es la que dice cuánto falta.
            Sin esto, filtrar por un proveedor hace parecer que quedan tres
            pendientes cuando quedan trescientos.
          */}
          <p className="chico" data-prueba="vinculos-resumen-catalogo">
            En todo el catálogo: {vista.resumenDelCatalogo.VINCULADO} vinculados
            de{" "}
            {vista.resumenDelCatalogo.VINCULADO +
              vista.resumenDelCatalogo.CANDIDATO +
              vista.resumenDelCatalogo.A_REVISAR +
              vista.resumenDelCatalogo.SIN_CANDIDATO}
            .
          </p>

          {/*
            Por qué quedan a revisar. «142 pendientes» no dice por dónde
            empezar; «80 sin código de barras, 20 por unidad, 3 dados de baja»
            son tres montones que se atacan distinto. Se superponen a
            propósito: una fila con dos conflictos cuenta en los dos, porque
            cada número contesta cuántas filas destraba resolver ESE problema.
          */}
          {CONFLICTOS.some((c) => (vista.conflictosDelCatalogo[c.tipo] ?? 0) > 0) ? (
            <details className="chico" data-prueba="vinculos-conflictos">
              <summary>
                Por qué quedan a revisar ({vista.resumenDelCatalogo.A_REVISAR} en todo el
                catálogo)
              </summary>
              <ul className="lista-simple">
                {CONFLICTOS.filter((c) => (vista.conflictosDelCatalogo[c.tipo] ?? 0) > 0).map(
                  (c) => (
                    <li key={c.tipo} data-prueba={`vinculos-conflicto-${c.tipo}`}>
                      <strong>{vista.conflictosDelCatalogo[c.tipo]}</strong> · {c.titulo} —{" "}
                      {c.queHacer}
                    </li>
                  ),
                )}
              </ul>
            </details>
          ) : null}

          {inequivocas.length > 0 ? (
            <div className="acciones" data-prueba="vinculos-tanda">
              <button
                type="button"
                className="boton boton-chico boton-secundario"
                data-prueba="vinculos-tanda-todos"
                onClick={() =>
                  setTanda((t) =>
                    t.size === inequivocas.length
                      ? new Set()
                      : new Set(inequivocas.map((f) => f.productId)),
                  )
                }
              >
                {tanda.size === inequivocas.length
                  ? "Ninguno"
                  : `Marcar los ${inequivocas.length} inequívocos`}
              </button>
              <button
                type="button"
                className="boton boton-chico"
                data-prueba="vinculos-tanda-confirmar"
                disabled={tanda.size === 0 || ocupado === "tanda"}
                onClick={() => void confirmarTanda()}
              >
                Vincular los {tanda.size} marcados
              </button>
              <span className="chico">
                Sólo entran los inequívocos: un candidato único, con la unidad
                que coincide y el artículo habilitado en Caja. Lo dudoso se
                revisa de a uno.
              </span>
            </div>
          ) : null}
          <ul className="lista">
            {vista.filas.map((f) => {
              const elegido = articuloElegido(f);
              const opciones =
                f.candidatos.length > 0
                  ? f.candidatos
                  : vista.articulosDeVentas;
              return (
                <li
                  key={f.productId}
                  className="fila-dato"
                  data-prueba="vinculo-fila"
                >
                  <div className="fila-dato-cabecera">
                    {f.estado === "CANDIDATO" ? (
                      <input
                        type="checkbox"
                        data-prueba="vinculo-en-tanda"
                        aria-label={`Incluir ${f.articulo} en la tanda`}
                        checked={tanda.has(f.productId)}
                        onChange={(ev) =>
                          setTanda((t) => {
                            const x = new Set(t);
                            if (ev.target.checked) x.add(f.productId);
                            else x.delete(f.productId);
                            return x;
                          })
                        }
                      />
                    ) : null}
                    <span className="fila-dato-titulo">
                      {f.articulo}{" "}
                      {/*
                        Los tres números, cada uno con su nombre. Llamarlos a
                        todos «PLU» es lo que hacía que nadie supiera cuál
                        buscar en la balanza.
                      */}
                      <span className="chico" data-prueba="vinculo-numeros">
                        {f.plu ? `PLU ${f.plu} · ` : ""}
                        código interno {f.codigoInterno}
                        {f.codigosDeProveedor.length > 0
                          ? ` · ${f.codigosDeProveedor
                              .map((c) => `${c.codigo} en ${c.proveedor}`)
                              .join(", ")}`
                          : ""}{" "}
                        · {unidad(f.unidadLocal)}
                      </span>
                    </span>
                    <span className="chico" data-prueba="vinculo-estado">
                      {ESTADO[f.estado]}
                      {f.criterio && f.estado === "CANDIDATO"
                        ? ` · ${CRITERIO[f.criterio] ?? f.criterio}`
                        : ""}
                    </span>
                  </div>
                  {f.estado !== "VINCULADO" ? (
                    <div className="fila-dato-meta">
                      {!f.activo ? (
                        <span
                          className="etiqueta-estado estado-aviso"
                          data-prueba="vinculo-inactivo"
                        >
                          Dado de baja en Compras
                        </span>
                      ) : null}
                      {f.reparos.length > 0 ? (
                        <span>{f.reparos.join(" · ")}</span>
                      ) : null}
                      {/*
                        Las sugerencias por parecido: acortan mil ciento
                        cuarenta artículos a cinco para poder revisar a mano.
                        No vinculan nada; el desplegable de abajo sigue siendo
                        el que decide.
                      */}
                      {f.sugerencias.length > 0 ? (
                        <details data-prueba="vinculo-sugerencias">
                          <summary>
                            {f.sugerencias.length} posible
                            {f.sugerencias.length === 1 ? "" : "s"} en Caja, por parecido
                          </summary>
                          <ul className="lista-simple">
                            {f.sugerencias.map((g) => (
                              <li key={g.id}>
                                <button
                                  type="button"
                                  className="boton boton-chico boton-secundario"
                                  onClick={() =>
                                    setElegidos((e) => ({ ...e, [f.productId]: g.id }))
                                  }
                                >
                                  PLU {g.plu} · {g.descripcion}
                                </button>{" "}
                                {g.porque.join(" · ")}
                              </li>
                            ))}
                          </ul>
                          Elegir uno sólo lo propone en el desplegable: vincular sigue
                          siendo un acto aparte.
                        </details>
                      ) : null}
                      <label className="chico">
                        Artículo de Caja{" "}
                        <select
                          data-prueba="vinculo-eleccion"
                          value={elegido?.id ?? ""}
                          onChange={(ev) =>
                            setElegidos((x) => ({
                              ...x,
                              [f.productId]: ev.target.value,
                            }))
                          }
                        >
                          <option value="">Elegí…</option>
                          {opciones.map((a) => (
                            <option key={a.id} value={a.id}>
                              {a.plu} · {a.descripcion} ({unidad(a.unidad)})
                              {a.habilitado === false ? " · deshabilitado" : ""}
                            </option>
                          ))}
                        </select>
                      </label>
                      <button
                        type="button"
                        className="boton boton-chico"
                        data-prueba="vinculo-confirmar"
                        disabled={!elegido || ocupado === f.productId}
                        onClick={() => elegido && void confirmar(f, elegido)}
                      >
                        Vincular
                      </button>
                      <button
                        type="button"
                        className="boton boton-chico boton-secundario"
                        data-prueba="vinculo-a-revisar"
                        disabled={!elegido || ocupado === f.productId}
                        onClick={() => {
                          const motivo = window
                            .prompt("¿Por qué queda a revisión?")
                            ?.trim();
                          if (elegido && motivo && motivo.length >= 5)
                            void confirmar(f, elegido, motivo);
                        }}
                      >
                        A revisar
                      </button>
                    </div>
                  ) : (
                    <div className="fila-dato-meta">
                      <span>
                        {f.candidato
                          ? `${f.candidato.plu} · ${f.candidato.descripcion}`
                          : "Vinculado"}
                      </span>
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
          {vista.filas.length === 0 ? (
            <p className="chico">
              {documento
                ? "Esta factura no tiene renglones asociados a artículos de Compras todavía."
                : "No hay artículos."}
            </p>
          ) : null}
        </>
      ) : null}
    </div>
  );
}
