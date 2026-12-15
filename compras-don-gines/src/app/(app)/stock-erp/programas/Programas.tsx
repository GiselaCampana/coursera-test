'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { guardarElPrograma, cambiarElEstado, type Resultado } from './acciones';

export interface ProgramaEnPantalla {
  id: string;
  nombre: string;
  activo: boolean;
  sucursal: string | null;
  alcance: string;
  seleccion: string;
  articulosPorAuditoria: number | null;
  frecuencia: string;
  diasDeLaSemana: number[];
  franja: string;
  plazoHoras: number | null;
  asignadoA: string | null;
  nota: string | null;
  generadas: number;
  enviadas: number;
}

const DIAS = ['Dom', 'Lun', 'Mar', 'Mié', 'Jue', 'Vie', 'Sáb'];

const COMO_ELIGE: Record<string, string> = {
  FIJA: 'siempre los mismos',
  ALEATORIA: 'al azar',
  POR_RIESGO: 'los que vienen fallando',
};

const CADA_CUANTO: Record<string, string> = {
  DIARIA: 'todos los días',
  SEMANAL: 'una vez por semana',
  QUINCENAL: 'una vez cada dos semanas',
  MENSUAL: 'una vez por mes',
};

/**
 * **Los programas de auditoría.** Pantalla de propietarios.
 *
 * Lo que la pantalla tiene que dejar claro, porque es lo que hace que esto
 * sirva: **la hora exacta no se configura, se sortea**. Quien espere elegir
 * «los martes a las nueve» tiene que entender por qué no puede, y la pantalla
 * se lo dice en vez de dejarlo buscando el campo.
 */
export function Programas({
  sucursales,
  rubros,
  familias,
  personas,
  articulos,
  lista,
}: {
  sucursales: { id: string; name: string }[];
  rubros: string[];
  familias: { id: string; nombre: string }[];
  personas: { id: string; nombre: string; sucursal: string | null }[];
  articulos: { id: string; plu: string; nombre: string }[];
  lista: ProgramaEnPantalla[];
}) {
  const router = useRouter();
  const [alcance, setAlcance] = useState('INVENTARIO_COMPLETO');
  const [seleccion, setSeleccion] = useState('ALEATORIA');
  const [elegidos, setElegidos] = useState<Set<string>>(new Set());
  const [busqueda, setBusqueda] = useState('');
  const [r, setR] = useState<Resultado | null>(null);
  const [enviando, setEnviando] = useState(false);

  const texto = busqueda.trim().toLowerCase();
  const visibles = texto
    ? articulos.filter(
        (a) => a.nombre.toLowerCase().includes(texto) || a.plu.toLowerCase().includes(texto),
      )
    : articulos.slice(0, 30);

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
    const res = await guardarElPrograma(null, f);
    setR(res);
    setEnviando(false);
    if (res.ok) {
      setElegidos(new Set());
      router.refresh();
    }
  }

  async function cambiar(f: FormData) {
    const res = await cambiarElEstado(null, f);
    setR(res);
    if (res.ok) router.refresh();
  }

  return (
    <>
      <form action={enviar} data-prueba="guardar-programa">
        {r && (
          <p
            className={`mensaje ${r.ok ? 'mensaje-ok' : 'mensaje-error'}`}
            data-prueba={r.ok ? 'programa-guardado' : 'error-programa'}
          >
            {r.mensaje}
          </p>
        )}

        <div className="campo">
          <label htmlFor="nombre">Nombre del programa</label>
          <input id="nombre" name="nombre" required placeholder="Control sorpresa de fiambres" />
        </div>

        <div className="campo">
          <label htmlFor="branchId">Sucursal</label>
          <select id="branchId" name="branchId" data-prueba="sucursal">
            <option value="">Todas</option>
            {sucursales.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
          </select>
          <p className="ayuda">Con «Todas», genera una auditoría por sucursal cada vez.</p>
        </div>

        <div className="campo">
          <label htmlFor="alcance">De dónde elige</label>
          <select
            id="alcance"
            name="alcance"
            value={alcance}
            onChange={(e) => setAlcance(e.target.value)}
            data-prueba="alcance"
          >
            <option value="INVENTARIO_COMPLETO">Todo lo que maneja la sucursal</option>
            <option value="FAMILIA">Una familia</option>
            <option value="RUBRO">Un rubro</option>
            <option value="ARTICULOS">Artículos elegidos a mano</option>
          </select>
        </div>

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
            <select id="category" name="category" required>
              <option value="">Elegí el rubro</option>
              {rubros.map((x) => (
                <option key={x} value={x}>
                  {x}
                </option>
              ))}
            </select>
          </div>
        )}

        <div className="campo">
          <label htmlFor="seleccion">Cómo elige</label>
          <select
            id="seleccion"
            name="seleccion"
            value={seleccion}
            onChange={(e) => setSeleccion(e.target.value)}
            data-prueba="seleccion"
          >
            <option value="ALEATORIA">Al azar</option>
            <option value="POR_RIESGO">Los que vienen dando diferencias</option>
            <option value="FIJA">Siempre los mismos</option>
          </select>
        </div>

        {seleccion === 'FIJA' && (
          <fieldset data-prueba="articulos-fijos">
            <legend>Artículos ({elegidos.size} elegidos)</legend>
            <div className="campo">
              <label htmlFor="buscar">Buscar artículo</label>
              <input
                id="buscar"
                value={busqueda}
                onChange={(e) => setBusqueda(e.target.value)}
                placeholder="Nombre o PLU"
              />
            </div>
            <ul className="lista">
              {visibles.map((a) => (
                <li key={a.id}>
                  <label className="campo-casilla">
                    <input
                      type="checkbox"
                      checked={elegidos.has(a.id)}
                      onChange={() => alternar(a.id)}
                      data-prueba="elegir-articulo"
                    />
                    <span>
                      {a.nombre} <span className="chico">· {a.plu}</span>
                    </span>
                  </label>
                </li>
              ))}
            </ul>
          </fieldset>
        )}

        {seleccion !== 'FIJA' && (
          <div className="campo">
            <label htmlFor="articulosPorAuditoria">Cuántos artículos por vez</label>
            <input
              id="articulosPorAuditoria"
              name="articulosPorAuditoria"
              inputMode="numeric"
              placeholder="10"
              data-prueba="cuantos"
            />
            <p className="ayuda">
              Dejalo vacío sólo si querés que cuenten el inventario entero cada vez.
            </p>
          </div>
        )}

        <div className="campo">
          <label htmlFor="frecuencia">Cada cuánto</label>
          <select id="frecuencia" name="frecuencia" data-prueba="frecuencia">
            <option value="SEMANAL">Una vez por semana</option>
            <option value="DIARIA">Todos los días</option>
            <option value="QUINCENAL">Una vez cada dos semanas</option>
            <option value="MENSUAL">Una vez por mes</option>
          </select>
        </div>

        <fieldset>
          <legend>Días en los que puede caer</legend>
          <p className="ayuda">
            Sin ninguno elegido, el sistema reparte solo. Elegir días hace el programa más
            previsible: si marcás un solo día, el colaborador va a saber que los martes le toca.
          </p>
          <div>
            {DIAS.map((d, i) => (
              <label key={d} className="campo-casilla">
                <input type="checkbox" name="diasDeLaSemana" value={i} data-prueba="dia" />
                <span>{d}</span>
              </label>
            ))}
          </div>
        </fieldset>

        <div className="campo">
          <label htmlFor="desde">Franja horaria, desde</label>
          <input id="desde" name="desde" type="time" defaultValue="09:00" data-prueba="desde" />
          <label htmlFor="hasta">Hasta</label>
          <input id="hasta" name="hasta" type="time" defaultValue="18:00" data-prueba="hasta" />
          <p className="ayuda">
            <strong>La hora exacta no se elige: se sortea dentro de la franja, distinta cada
            día.</strong> Una auditoría que cae siempre a la misma hora deja de serlo a la tercera
            semana. La franja tiene que ser de al menos una hora.
          </p>
        </div>

        <div className="campo">
          <label htmlFor="plazoHoras">Plazo para contarla (horas)</label>
          <input
            id="plazoHoras"
            name="plazoHoras"
            inputMode="numeric"
            placeholder="8"
            data-prueba="plazo"
          />
          <p className="ayuda">Pasado el plazo sin enviar, queda registrado como incumplida.</p>
        </div>

        <div className="campo">
          <label htmlFor="assignedToId">Quién la hace</label>
          <select id="assignedToId" name="assignedToId" data-prueba="asignar">
            <option value="">El turno de esa sucursal</option>
            {personas.map((p) => (
              <option key={p.id} value={p.id}>
                {p.nombre}
                {p.sucursal ? ` · ${p.sucursal}` : ''}
              </option>
            ))}
          </select>
        </div>

        <div className="campo">
          <label htmlFor="nota">Nota para quien cuenta (opcional)</label>
          <input id="nota" name="nota" placeholder="Heladera chica y estante de arriba." />
          <p className="ayuda">
            Lo único del programa que el colaborador llega a ver. No escribas acá cada cuánto
            corre.
          </p>
        </div>

        <button type="submit" className="boton boton-principal" disabled={enviando}>
          {enviando ? 'Guardando…' : 'Guardar el programa'}
        </button>
      </form>

      <h2>Los que están</h2>
      {lista.length === 0 ? (
        <p className="mensaje" data-prueba="sin-programas">
          Todavía no hay ninguno. Hasta que configures uno, las auditorías salen sólo cuando las
          pedís a mano.
        </p>
      ) : (
        <ul className="lista" data-prueba="lista-programas">
          {lista.map((p) => (
            <li key={p.id} className="fila-dato" data-prueba="programa">
              <div className="fila-dato-cabecera">
                <span className="fila-dato-titulo">{p.nombre}</span>
                <span className={`etiqueta-estado ${p.activo ? 'estado-ok' : 'estado-neutro'}`}>
                  {p.activo ? 'Encendido' : 'Apagado'}
                </span>
              </div>
              <div className="fila-dato-meta">
                <span>{p.sucursal ?? 'Todas las sucursales'}</span>
                <span>{CADA_CUANTO[p.frecuencia] ?? p.frecuencia}</span>
                <span>
                  {p.articulosPorAuditoria
                    ? `${p.articulosPorAuditoria} artículos, ${COMO_ELIGE[p.seleccion]}`
                    : `inventario completo`}
                </span>
                <span>Entre {p.franja}</span>
                {p.diasDeLaSemana.length > 0 && (
                  <span>{p.diasDeLaSemana.map((d) => DIAS[d]).join(', ')}</span>
                )}
                {p.plazoHoras && <span>Plazo de {p.plazoHoras} h</span>}
                <span>{p.asignadoA ?? 'Al turno'}</span>
                <span data-prueba="rendimiento">
                  {p.enviadas} de {p.generadas} contadas
                </span>
              </div>
              <form action={cambiar}>
                <input type="hidden" name="scheduleId" value={p.id} />
                <input type="hidden" name="activo" value={p.activo ? '0' : '1'} />
                <button type="submit" className="boton boton-secundario" data-prueba="alternar">
                  {p.activo ? 'Apagar' : 'Encender'}
                </button>
              </form>
            </li>
          ))}
        </ul>
      )}
    </>
  );
}
