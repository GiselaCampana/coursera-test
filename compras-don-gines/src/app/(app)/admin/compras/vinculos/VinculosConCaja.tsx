"use client";

import { useCallback, useEffect, useState } from "react";

interface ArticuloDeCaja {
  id: string;
  plu: number;
  descripcion: string;
  unidad: "KG" | "UNIT";
  habilitado?: boolean;
}

interface Fila {
  productId: string;
  plu: string;
  articulo: string;
  unidadLocal: "KG" | "UNIT";
  candidato: ArticuloDeCaja | null;
  candidatos: ArticuloDeCaja[];
  criterio: "PLU" | "CODIGO" | "PLU_Y_CODIGO" | "MANUAL" | null;
  estado: "CANDIDATO" | "A_REVISAR" | "SIN_CANDIDATO" | "VINCULADO";
  reparos: string[];
}

interface Vista {
  maestro: number;
  locales: number;
  resumen: Record<Fila["estado"], number>;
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
  const [vista, setVista] = useState<Vista | null>(null);
  const [error, setError] = useState("");
  const [mensaje, setMensaje] = useState("");
  const [elegidos, setElegidos] = useState<Record<string, string>>({});
  const [ocupado, setOcupado] = useState<string | null>(null);

  const cargar = useCallback(async () => {
    setError("");
    try {
      const r = await fetch(
        `/api/ventas/vinculos${documento ? `?documento=${encodeURIComponent(documento)}` : ""}`,
        { cache: "no-store" },
      );
      const cuerpo = (await r.json()) as Vista & { error?: string };
      if (!r.ok) throw new Error(cuerpo.error ?? `Error ${r.status}`);
      setVista(cuerpo);
    } catch (e) {
      setVista(null);
      setError(
        e instanceof Error ? e.message : "No se pudo leer el maestro de Caja.",
      );
    }
  }, [documento]);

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
                    <span className="fila-dato-titulo">
                      {f.articulo}{" "}
                      <span className="chico">
                        (PLU {f.plu || "—"} · {unidad(f.unidadLocal)})
                      </span>
                    </span>
                    <span className="chico" data-prueba="vinculo-estado">
                      {ESTADO[f.estado]}
                    </span>
                  </div>
                  {f.estado !== "VINCULADO" ? (
                    <div className="fila-dato-meta">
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
