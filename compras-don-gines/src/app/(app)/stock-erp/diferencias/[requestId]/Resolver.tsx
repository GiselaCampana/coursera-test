'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import Link from 'next/link';
import { resolverLaDiferencia, type Resultado } from '../acciones';

export interface LineaEnPantalla {
  lineaId: string;
  productId: string;
  plu: string;
  articulo: string;
  unidad: string;
  esperado: string;
  contado: string;
  diferencia: string;
  diferenciaPct: string | null;
  clase: string;
  margen: string | null;
  toleranciaAlcance: string | null;
  valorAlCosto: string | null;
  valorDeVenta: string | null;
  contadoPor: string | null;
  observaciones: string | null;
  resuelta: { decision: string; causa: string | null; nota: string | null; quien: string | null } | null;
}

const COMO_SE_LEE: Record<string, { texto: string; clase: string }> = {
  DENTRO_DE_TOLERANCIA: { texto: 'Dentro de lo tolerado', clase: 'estado-ok' },
  FALTANTE_FUERA_DE_TOLERANCIA: { texto: 'Faltante fuera de tolerancia', clase: 'estado-error' },
  SOBRANTE_ANORMAL: { texto: 'Sobrante anormal', clase: 'estado-error' },
  SIN_TOLERANCIA: { texto: 'Sin tolerancia definida', clase: 'estado-aviso' },
};

/** El alcance de la tolerancia, escrito como se lee. */
const DE_DONDE_SALE: Record<string, string> = {
  ARTICULO: 'por artículo',
  FAMILIA: 'por familia',
  RUBRO: 'por rubro',
};

const DECISIONES: Record<string, string> = {
  ACEPTADA: 'Aceptada',
  AJUSTE_APROBADO: 'Ajuste aprobado',
  RECUENTO_NUEVO: 'Se pidió contar de nuevo',
  EN_INVESTIGACION: 'En investigación',
};

/**
 * **Resolver una diferencia.** La pantalla de los propietarios.
 *
 * Es el lado opuesto de la de contar, y por eso acá sí está todo: lo que el
 * libro decía, lo que se contó, la diferencia con su porcentaje, la tolerancia
 * que se aplicó y qué vale esa diferencia al costo y a precio de venta.
 *
 * Las cuatro decisiones están siempre a la vista y ninguna es la obvia, a
 * propósito: aprobar el ajuste es la única que cambia el libro, y tenerla
 * preseleccionada haría que «resolver» significara «ajustar», que es
 * exactamente el atajo que convierte toda diferencia en una merma.
 */
export function Resolver({
  requestId,
  branchId,
  lineas,
  causas,
  puedeAjustar,
}: {
  requestId: string;
  branchId: string;
  lineas: LineaEnPantalla[];
  causas: { valor: string; etiqueta: string }[];
  puedeAjustar: boolean;
}) {
  const router = useRouter();
  const [abierta, setAbierta] = useState<string | null>(null);
  const [decision, setDecision] = useState<string>('');
  const [r, setR] = useState<Resultado | null>(null);
  const [enviando, setEnviando] = useState(false);

  async function enviar(f: FormData) {
    setEnviando(true);
    const res = await resolverLaDiferencia(null, f);
    setR(res);
    setEnviando(false);
    if (res.ok) {
      setAbierta(null);
      setDecision('');
      router.refresh();
    }
  }

  return (
    <>
      {r && (
        <p
          className={`mensaje ${r.ok ? 'mensaje-ok' : 'mensaje-error'}`}
          data-prueba={r.ok ? 'diferencia-resuelta' : 'error-al-resolver'}
        >
          {r.mensaje}
          {r.nuevaAuditoriaId && ' El colaborador va a ver la tarea nueva sin saber por qué.'}
        </p>
      )}

      <ul className="lista" data-prueba="lineas">
        {lineas.map((l) => {
          const lectura = COMO_SE_LEE[l.clase] ?? { texto: l.clase, clase: 'estado-neutro' };
          const falta = l.diferencia.startsWith('-');
          return (
            <li key={l.lineaId} className="fila-dato" data-prueba="linea">
              <div className="fila-dato-cabecera">
                <span className="fila-dato-titulo">
                  {l.plu} · {l.articulo}
                </span>
                <span className={`etiqueta-estado ${lectura.clase}`} data-prueba="clase">
                  {lectura.texto}
                </span>
              </div>

              <div className="fila-dato-meta">
                <span data-prueba="esperado">Libro: {l.esperado}</span>
                <span data-prueba="contado">Contado: {l.contado}</span>
                <span data-prueba="diferencia">
                  {falta ? 'Falta' : 'Sobra'} {l.diferencia.replace('-', '')} {l.unidad}
                  {l.diferenciaPct && ` (${l.diferenciaPct.replace('-', '')} %)`}
                </span>
                {l.margen ? (
                  <span data-prueba="margen">
                    Se toleran {l.margen} {l.unidad}
                    {l.toleranciaAlcance &&
                      ` (${DE_DONDE_SALE[l.toleranciaAlcance] ?? l.toleranciaAlcance})`}
                  </span>
                ) : (
                  <span data-prueba="sin-margen">Nadie fijó todavía qué desvío es normal acá</span>
                )}
                {l.valorAlCosto && <span data-prueba="al-costo">Al costo: {l.valorAlCosto}</span>}
                {l.valorDeVenta && <span data-prueba="a-venta">A precio de venta: {l.valorDeVenta}</span>}
                {l.contadoPor && <span>Contó {l.contadoPor}</span>}
              </div>

              {l.observaciones && (
                <p className="ayuda" data-prueba="observaciones">
                  «{l.observaciones}»
                </p>
              )}

              {l.resuelta ? (
                <p className="mensaje" data-prueba="ya-resuelta">
                  {DECISIONES[l.resuelta.decision] ?? l.resuelta.decision}
                  {l.resuelta.quien && ` · ${l.resuelta.quien}`}
                  {l.resuelta.nota && ` · «${l.resuelta.nota}»`}
                </p>
              ) : abierta === l.lineaId ? (
                <form action={enviar} data-prueba="formulario-resolucion">
                  <input type="hidden" name="lineaId" value={l.lineaId} />
                  <input type="hidden" name="requestId" value={requestId} />

                  <div className="campo">
                    <label htmlFor={`decision-${l.lineaId}`}>Qué se hace</label>
                    <select
                      id={`decision-${l.lineaId}`}
                      name="decision"
                      required
                      value={decision}
                      onChange={(e) => setDecision(e.target.value)}
                    >
                      <option value="">Elegí</option>
                      <option value="ACEPTADA">Aceptar la diferencia, sin tocar el libro</option>
                      <option value="RECUENTO_NUEVO">Pedir que lo cuenten de nuevo</option>
                      <option value="EN_INVESTIGACION">Dejarla en investigación</option>
                      <option value="AJUSTE_APROBADO" disabled={!puedeAjustar}>
                        Aprobar el ajuste: la cantidad contada pasa a ser la del libro
                        {!puedeAjustar && ' (necesitás el permiso de ajuste)'}
                      </option>
                    </select>
                  </div>

                  <div className="campo">
                    <label htmlFor={`causa-${l.lineaId}`}>Qué se cree que pasó (opcional)</label>
                    <select id={`causa-${l.lineaId}`} name="causa">
                      <option value="">Sin clasificar</option>
                      {causas.map((c) => (
                        <option key={c.valor} value={c.valor}>
                          {c.etiqueta}
                        </option>
                      ))}
                    </select>
                    <p className="ayuda">
                      Una diferencia no es una merma hasta que alguien dice que lo es. Si no se sabe,
                      dejalo sin clasificar.
                    </p>
                  </div>

                  <div className="campo">
                    <label htmlFor={`nota-${l.lineaId}`}>
                      Por qué
                      {decision === 'AJUSTE_APROBADO' || l.clase !== 'DENTRO_DE_TOLERANCIA'
                        ? ''
                        : ' (opcional)'}
                    </label>
                    <input
                      id={`nota-${l.lineaId}`}
                      name="nota"
                      data-prueba="nota"
                      placeholder="Se rompió una caja en la cámara."
                    />
                  </div>

                  <button type="submit" className="boton boton-principal" disabled={enviando}>
                    {enviando ? 'Guardando…' : 'Resolver'}
                  </button>
                  <button
                    type="button"
                    className="boton boton-secundario"
                    onClick={() => setAbierta(null)}
                  >
                    Cancelar
                  </button>
                </form>
              ) : (
                <div className="fila-dato-acciones">
                  <button
                    type="button"
                    className="boton boton-secundario"
                    data-prueba="abrir-resolucion"
                    onClick={() => {
                      setAbierta(l.lineaId);
                      setDecision('');
                    }}
                  >
                    Resolver
                  </button>
                  <Link
                    href={`/stock-erp/movimientos?producto=${l.productId}&sucursal=${branchId}`}
                    className="boton boton-secundario"
                    data-prueba="ver-movimientos"
                  >
                    Ver todos sus movimientos
                  </Link>
                </div>
              )}
            </li>
          );
        })}
      </ul>
    </>
  );
}
