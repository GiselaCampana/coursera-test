'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { fijarLaTolerancia, darDeBajaLaTolerancia, type Resultado } from './acciones';

export interface ToleranciaEnPantalla {
  id: string;
  alcance: 'ARTICULO' | 'FAMILIA' | 'RUBRO';
  sobre: string;
  porcentaje: string | null;
  absoluta: string | null;
  activa: boolean;
  nota: string | null;
  fijadaPor: string | null;
}

const COMO_SE_LLAMA: Record<string, string> = {
  ARTICULO: 'Artículo',
  FAMILIA: 'Familia',
  RUBRO: 'Rubro',
};

/**
 * **Qué desvío es normal.** La pantalla de los propietarios.
 *
 * Las dos cosas que la pantalla tiene que dejar claras, porque son las dos que
 * se malentienden:
 *
 * - **No hay una tolerancia general y no se puede poner una.** La lista arranca
 *   vacía y cada artículo sin tolerancia aparece en las diferencias como «sin
 *   tolerancia definida», que es un pendiente, no un visto bueno.
 * - **Cuando se cargan las dos formas, se aplica la mayor.** Está escrito en la
 *   pantalla y no sólo en el código, porque quien carga 2 % y 0,2 kg tiene que
 *   saber qué va a pasar con una línea de 300 gramos.
 */
export function Tolerancias({
  articulos,
  familias,
  rubros,
  fijadas,
}: {
  articulos: { id: string; plu: string; nombre: string }[];
  familias: { id: string; nombre: string }[];
  rubros: string[];
  fijadas: ToleranciaEnPantalla[];
}) {
  const router = useRouter();
  const [alcance, setAlcance] = useState<'ARTICULO' | 'FAMILIA' | 'RUBRO'>('ARTICULO');
  const [r, setR] = useState<Resultado | null>(null);
  const [enviando, setEnviando] = useState(false);

  async function enviar(f: FormData) {
    setEnviando(true);
    const res = await fijarLaTolerancia(null, f);
    setR(res);
    setEnviando(false);
    if (res.ok) router.refresh();
  }

  async function darDeBaja(f: FormData) {
    const res = await darDeBajaLaTolerancia(null, f);
    setR(res);
    if (res.ok) router.refresh();
  }

  return (
    <>
      <form action={enviar} data-prueba="fijar-tolerancia">
        {r && (
          <p
            className={`mensaje ${r.ok ? 'mensaje-ok' : 'mensaje-error'}`}
            data-prueba={r.ok ? 'tolerancia-guardada' : 'error-tolerancia'}
          >
            {r.mensaje}
          </p>
        )}

        <div className="campo">
          <label htmlFor="alcance">Sobre qué</label>
          <select
            id="alcance"
            name="alcance"
            value={alcance}
            onChange={(e) => setAlcance(e.target.value as typeof alcance)}
          >
            <option value="ARTICULO">Un artículo</option>
            <option value="FAMILIA">Una familia</option>
            <option value="RUBRO">Un rubro</option>
          </select>
          <p className="ayuda">
            Si un artículo tiene tolerancia propia, esa es la que vale: le gana a la de su familia, y
            la de la familia le gana a la del rubro.
          </p>
        </div>

        {alcance === 'ARTICULO' && (
          <div className="campo">
            <label htmlFor="productId">Artículo</label>
            <select id="productId" name="productId" required>
              <option value="">Elegí el artículo</option>
              {articulos.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.plu} · {a.nombre}
                </option>
              ))}
            </select>
          </div>
        )}

        {alcance === 'FAMILIA' && (
          <div className="campo">
            <label htmlFor="familyId">Familia</label>
            <select id="familyId" name="familyId" required>
              <option value="">Elegí la familia</option>
              {familias.map((f) => (
                <option key={f.id} value={f.id}>
                  {f.nombre}
                </option>
              ))}
            </select>
          </div>
        )}

        {alcance === 'RUBRO' && (
          <div className="campo">
            <label htmlFor="category">Rubro</label>
            <input
              id="category"
              name="category"
              list="rubros-conocidos"
              required
              placeholder="LACTEOS"
            />
            <datalist id="rubros-conocidos">
              {rubros.map((x) => (
                <option key={x} value={x} />
              ))}
            </datalist>
          </div>
        )}

        <div className="campo">
          <label htmlFor="porcentaje">Porcentual (%)</label>
          <input
            id="porcentaje"
            name="porcentaje"
            inputMode="decimal"
            placeholder="2"
            data-prueba="porcentaje"
          />
          <p className="ayuda">Sobre lo que el libro dice que tiene que haber.</p>
        </div>

        <div className="campo">
          <label htmlFor="absoluta">Absoluta (en kilos o unidades)</label>
          <input
            id="absoluta"
            name="absoluta"
            inputMode="decimal"
            placeholder="0,2"
            data-prueba="absoluta"
          />
          <p className="ayuda">
            Alcanza con cargar una de las dos. Si cargás las dos, se aplica la mayor: el porcentaje
            manda en las cantidades grandes y la absoluta es el piso que evita que una línea de
            trescientos gramos salte por seis.
          </p>
        </div>

        <div className="campo">
          <label htmlFor="nota">Por qué (opcional)</label>
          <input id="nota" name="nota" placeholder="Se fetea; pierde en el corte." />
        </div>

        <button type="submit" className="boton boton-principal" disabled={enviando}>
          {enviando ? 'Guardando…' : 'Fijar la tolerancia'}
        </button>
      </form>

      <h2>Las que están</h2>
      {fijadas.length === 0 ? (
        <p className="mensaje" data-prueba="sin-tolerancias">
          Todavía no hay ninguna. Mientras no haya, cada diferencia que aparezca va a figurar como
          «sin tolerancia definida» y va a quedar esperando una decisión: no se toma como normal.
        </p>
      ) : (
        <ul className="lista" data-prueba="lista-tolerancias">
          {fijadas.map((t) => (
            <li key={t.id} className="fila-dato" data-prueba="tolerancia">
              <div className="fila-dato-cabecera">
                <span className="fila-dato-titulo">{t.sobre}</span>
                <span
                  className={`etiqueta-estado ${t.activa ? 'estado-ok' : 'estado-neutro'}`}
                >
                  {t.activa ? COMO_SE_LLAMA[t.alcance] : 'Dada de baja'}
                </span>
              </div>
              <div className="fila-dato-meta">
                {t.porcentaje && <span data-prueba="pct">{t.porcentaje} %</span>}
                {t.absoluta && <span data-prueba="abs">± {t.absoluta}</span>}
                {t.fijadaPor && <span>Fijada por {t.fijadaPor}</span>}
                {t.nota && <span>{t.nota}</span>}
              </div>
              {t.activa && (
                <form action={darDeBaja}>
                  <input type="hidden" name="toleranceId" value={t.id} />
                  <button type="submit" className="boton boton-secundario">
                    Dar de baja
                  </button>
                </form>
              )}
            </li>
          ))}
        </ul>
      )}
    </>
  );
}
