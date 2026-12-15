'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { pedirLaAuditoria, type Resultado } from '../acciones';

export interface ArticuloElegible {
  id: string;
  plu: string;
  nombre: string;
  rubro: string | null;
  familia: string | null;
}

/**
 * **Pedir una auditoría.** La pantalla de los propietarios.
 *
 * Seis formas de elegir qué contar: un artículo, varios, una familia, un rubro,
 * todo el inventario. La selección múltiple va con casillas y no con un
 * desplegable de selección múltiple, que en el teléfono es imposible de usar:
 * es lo mismo que se corrigió en la carga por proveedor.
 *
 * Lo que esta pantalla **no** tiene es un campo de «cantidad esperada». La
 * auditoría no le dice al que cuenta qué buscar.
 */
export function Pedir({
  sucursales,
  articulos,
  rubros,
  familias,
  personas,
}: {
  sucursales: { id: string; name: string }[];
  articulos: ArticuloElegible[];
  rubros: string[];
  familias: { id: string; nombre: string }[];
  personas: { id: string; nombre: string; sucursal: string | null }[];
}) {
  const router = useRouter();
  const [alcance, setAlcance] = useState('ARTICULOS');
  const [branchId, setBranchId] = useState('');
  const [busqueda, setBusqueda] = useState('');
  const [elegidos, setElegidos] = useState<Set<string>>(new Set());
  const [r, setR] = useState<Resultado | null>(null);
  const [enviando, setEnviando] = useState(false);

  const texto = busqueda.trim().toLowerCase();
  const visibles = texto
    ? articulos.filter(
        (a) => a.nombre.toLowerCase().includes(texto) || a.plu.toLowerCase().includes(texto),
      )
    : articulos.slice(0, 40);

  /* Sólo la gente de esa sucursal: asignarle a otro sería mandarlo a una heladera a la que no entra. */
  const asignables = personas.filter((p) => !branchId || p.sucursal === null || p.sucursal === branchId);

  function alternar(id: string) {
    setElegidos((previos) => {
      const copia = new Set(previos);
      if (copia.has(id)) copia.delete(id);
      else copia.add(id);
      return copia;
    });
  }

  async function enviar(f: FormData) {
    setEnviando(true);
    for (const id of elegidos) f.append('productIds', id);
    const res = await pedirLaAuditoria(null, f);
    setR(res);
    setEnviando(false);
    if (res.ok) {
      setElegidos(new Set());
      router.refresh();
    }
  }

  return (
    <form action={enviar} data-prueba="pedir-auditoria">
      {r && (
        <p
          className={`mensaje ${r.ok ? 'mensaje-ok' : 'mensaje-error'}`}
          data-prueba={r.ok ? 'auditoria-pedida' : 'error-al-pedir'}
        >
          {r.mensaje}
        </p>
      )}

      <div className="campo">
        <label htmlFor="branchId">Sucursal</label>
        <select
          id="branchId"
          name="branchId"
          required
          value={branchId}
          onChange={(e) => setBranchId(e.target.value)}
          data-prueba="sucursal"
        >
          <option value="">Elegí una…</option>
          {sucursales.map((s) => (
            <option key={s.id} value={s.id}>
              {s.name}
            </option>
          ))}
        </select>
      </div>

      <div className="campo">
        <label htmlFor="alcance">Qué contar</label>
        <select
          id="alcance"
          name="alcance"
          value={alcance}
          onChange={(e) => setAlcance(e.target.value)}
          data-prueba="alcance"
        >
          <option value="ARTICULOS">Artículos elegidos</option>
          <option value="FAMILIA">Una familia entera</option>
          <option value="RUBRO">Un rubro entero</option>
          <option value="INVENTARIO_COMPLETO">Todo el inventario</option>
        </select>
      </div>

      {alcance === 'FAMILIA' && (
        <div className="campo">
          <label htmlFor="familyId">Familia</label>
          <select
            id="familyId" name="familyId" required data-prueba="familia">
            <option value="">Elegí una…</option>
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
          <select
            id="category" name="category" required data-prueba="rubro">
            <option value="">Elegí uno…</option>
            {rubros.map((c) => (
              <option key={c} value={c}>
                {c}
              </option>
            ))}
          </select>

        </div>
      )}

      {alcance === 'ARTICULOS' && (
        <fieldset data-prueba="articulos">
          <legend>Artículos ({elegidos.size} elegidos)</legend>
          <div className="campo">
            <label htmlFor="campo">Buscar artículo</label>
            <input
              id="campo"
              value={busqueda}
              onChange={(e) => setBusqueda(e.target.value)}
              placeholder="Nombre o PLU"
              data-prueba="buscar-articulo"
            />

          </div>
          <ul className="lista">
            {visibles.map((a) => (
              <li key={a.id}>
                {/* Casillas, no un desplegable de selección múltiple: en el teléfono eso no se usa. */}
                <label className="campo-casilla">
                  <input
                    type="checkbox"
                    checked={elegidos.has(a.id)}
                    onChange={() => alternar(a.id)}
                    data-prueba="elegir-articulo"
                    data-plu={a.plu}
                  />
                  <span>
                    {a.nombre} <span className="chico">· {a.plu}</span>
                  </span>
                </label>
              </li>
            ))}
          </ul>
          {!texto && articulos.length > visibles.length && (
            <p className="ayuda">
              Se muestran los primeros {visibles.length}. Buscá para encontrar el resto.
            </p>
          )}
        </fieldset>
      )}

      <div className="campo">
        <label htmlFor="assignedToId">Quién lo hace</label>
        <select
          id="assignedToId" name="assignedToId" data-prueba="asignar">
          <option value="">El personal del turno</option>
          {asignables.map((p) => (
            <option key={p.id} value={p.id}>
              {p.nombre}
            </option>
          ))}
        </select>
      </div>

      <div className="campo">
        <label htmlFor="programadaPara">Cuándo</label>
        <input
          id="programadaPara"
          type="datetime-local"
          name="programadaPara"
          required
          data-prueba="programada-para"
        />
      </div>

      <div className="campo">
        <label htmlFor="venceEl">Plazo máximo (opcional)</label>
        <input
          id="venceEl" type="datetime-local" name="venceEl" data-prueba="vence-el" />
      </div>

      <div className="campo">
        <label htmlFor="nota">Nota para quien cuenta (opcional)</label>
        <input
          id="nota"
          name="nota"
          placeholder="Contá la heladera chica, está detrás de la puerta"
          data-prueba="nota"
        />
      </div>

      <button type="submit" disabled={enviando} data-prueba="pedir">
        {enviando ? 'Pidiendo…' : 'Pedir el recuento'}
      </button>
    </form>
  );
}
