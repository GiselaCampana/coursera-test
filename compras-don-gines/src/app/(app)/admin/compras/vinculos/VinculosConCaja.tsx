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
  /** Lo que declara cada lado, para comparar a ojo sin abrir nada. */
  presentacionLocal: string | null;
  presentacionDeVentas: string | null;
}

type TipoDeConflicto =
  | "VARIOS_CANDIDATOS"
  | "CODIGOS"
  | "UNIDAD"
  | "PRESENTACION"
  | "SOLO_NUMERICO"
  | "DESHABILITADO"
  | "EN_REVISION"
  | "VINCULO_HUERFANO";

/*
 * El orden importa: es el que se muestra, y está puesto por quién lo resuelve.
 * Arriba lo que se arregla acá; abajo lo que hay que pedirle a Caja.
 */
const CONFLICTOS: { tipo: TipoDeConflicto; titulo: string; queHacer: string }[] = [
  {
    tipo: "PRESENTACION",
    titulo: "La presentación no coincide",
    queHacer:
      "Acá viene en caja y allá suelto, o al revés. Vincularlos publica el costo de la caja " +
      "como costo de la unidad. Se revisa de a uno y se corrige la descripción del lado que esté mal.",
  },
  {
    tipo: "UNIDAD",
    titulo: "La unidad no coincide",
    queHacer:
      "Acá está en kilos y en Caja por unidad, o al revés. Hay que decidir cuál es la correcta " +
      "antes de vincular: un costo por kilo publicado como si fuera por unidad es un costo equivocado.",
  },
  {
    tipo: "CODIGOS",
    titulo: "Los códigos se contradicen",
    queHacer:
      "El PLU apunta a un artículo y el código de barras a otro. Hay un número mal cargado de " +
      "este lado: mirá cuál de los dos corresponde y corregí el otro.",
  },
  {
    tipo: "SOLO_NUMERICO",
    titulo: "Sólo coincide el número, sin código comercial",
    queHacer:
      "El código interno de Compras viene del Control de Stock anterior y no es la numeración de " +
      "Caja: que los números den igual puede ser casualidad. Mirá el candidato propuesto y, si es " +
      "el artículo correcto, vinculalo; si no, elegí el que corresponde.",
  },
  {
    tipo: "DESHABILITADO",
    titulo: "Deshabilitado en Caja",
    queHacer:
      "El artículo existe en el maestro pero está dado de baja. Si ya no se vende, acá también " +
      "habría que desactivarlo; si se vende, hay que reactivarlo en Caja.",
  },
  {
    tipo: "EN_REVISION",
    titulo: "Dejado a revisión a mano",
    queHacer: "Alguien lo marcó para mirarlo. No publica costos hasta que se confirme.",
  },
  {
    tipo: "VARIOS_CANDIDATOS",
    titulo: "El maestro de Caja repite el número",
    queHacer:
      "Dos artículos de Caja tienen el mismo PLU o el mismo código de barras. Esto NO se arregla " +
      "desde acá: hay que corregirlo en Ventas y Caja y volver a mirar.",
  },
  {
    tipo: "VINCULO_HUERFANO",
    titulo: "Vinculado a un artículo que ya no está",
    queHacer:
      "Quedó atado a un artículo que el maestro no trae. Puede ser que lo hayan borrado en Caja, " +
      "o que esta exportación del maestro sea vieja.",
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
  const [conflicto, setConflicto] = useState("");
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
      if (conflicto) q.set("conflicto", conflicto);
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
  }, [documento, proveedor, estado, conflicto, buscado]);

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
  const inequivocas = (vista?.filas ?? []).filter((f) => f.estado === "CANDIDATO");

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
          Conflicto{" "}
          <select
            data-prueba="vinculos-conflicto"
            value={conflicto}
            onChange={(ev) => {
              setConflicto(ev.target.value);
              setTanda(new Set());
            }}
          >
            <option value="">Todos</option>
            {CONFLICTOS.map((c) => (
              <option key={c.tipo} value={c.tipo}>
                {c.titulo}
                {vista ? ` (${vista.conflictosDelCatalogo[c.tipo] ?? 0})` : ""}
              </option>
            ))}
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
            Y por qué quedan a revisar, que es la cuenta que convierte un
            número en trabajo. «340 a revisar» no dice nada; «280 por
            presentación, 40 por unidad, 20 porque el maestro repite el
            número» son tres montones, se atacan distinto, y dos de ellos ni
            siquiera se arreglan de este lado.

            Los montones se superponen a propósito: una fila con la unidad
            distinta Y el artículo deshabilitado cuenta en los dos. Cada
            número dice cuántas filas destraba resolver ESE problema.
          */}
          {CONFLICTOS.some((c) => (vista.conflictosDelCatalogo[c.tipo] ?? 0) > 0) ? (
            <details className="chico" data-prueba="vinculos-conflictos">
              <summary>
                Por qué quedan a revisar ({vista.resumenDelCatalogo.A_REVISAR} en todo el
                catálogo)
              </summary>
              <ul className="lista-simple">
                {CONFLICTOS.filter(
                  (c) => (vista.conflictosDelCatalogo[c.tipo] ?? 0) > 0,
                ).map((c) => (
                  <li key={c.tipo} data-prueba={`vinculos-conflicto-${c.tipo}`}>
                    <button
                      type="button"
                      className="boton boton-chico boton-secundario"
                      onClick={() => {
                        setConflicto(c.tipo);
                        setEstado("");
                        setTanda(new Set());
                      }}
                    >
                      {vista.conflictosDelCatalogo[c.tipo]} · {c.titulo}
                    </button>{" "}
                    {c.queHacer}
                  </li>
                ))}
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
                      {/*
                        Cuando el conflicto es de presentación, la frase sola
                        no alcanza: hay que poder ver los dos lados y decidir
                        cuál está mal escrito. Es el único conflicto que se
                        resuelve mirando, no consultando.
                      */}
                      {f.conflictos.includes("PRESENTACION") ? (
                        <span data-prueba="vinculo-presentacion">
                          Acá: {f.presentacionLocal ?? "sin declarar"} · En Caja:{" "}
                          {f.presentacionDeVentas ?? "sin declarar"}
                        </span>
                      ) : null}
                      {f.reparos.length > 0 ? (
                        <span>{f.reparos.join(" · ")}</span>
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
