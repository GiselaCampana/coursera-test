'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { darPorVistoElIncidente, type Resultado } from '../programas/acciones';

export interface IncidenteEnPantalla {
  id: string;
  titulo: string;
  detalle: string;
  sucursal: string | null;
  visto: boolean;
  cuando: string;
}

/**
 * La lista de incumplimientos, con el botón de darlos por vistos.
 *
 * «Dar por visto» no borra nada: saca el incidente de lo pendiente y lo deja
 * con su fecha y su autor. Un incumplimiento que desaparece cuando alguien lo
 * mira no sirve para contar cuántos hubo el mes pasado, que es justo para lo
 * que hace falta.
 */
export function Incumplimientos({
  lista,
  pendientes,
}: {
  lista: IncidenteEnPantalla[];
  pendientes: number;
}) {
  const router = useRouter();
  const [r, setR] = useState<Resultado | null>(null);

  async function marcar(f: FormData) {
    const res = await darPorVistoElIncidente(null, f);
    setR(res);
    if (res.ok) router.refresh();
  }

  return (
    <>
      {r && (
        <p
          className={`mensaje ${r.ok ? 'mensaje-ok' : 'mensaje-error'}`}
          data-prueba={r.ok ? 'incidente-visto' : 'error-incidente'}
        >
          {r.mensaje}
        </p>
      )}
      {pendientes > 0 && (
        <p className="medio" data-prueba="pendientes">
          {pendientes} sin revisar.
        </p>
      )}
      <ul className="lista" data-prueba="incumplimientos">
        {lista.map((i) => (
          <li key={i.id} className="fila-dato" data-prueba="incumplimiento" data-visto={i.visto}>
            <div className="fila-dato-cabecera">
              <span className="fila-dato-titulo">{i.titulo}</span>
              <span
                className={`etiqueta-estado ${i.visto ? 'estado-neutro' : 'estado-aviso'}`}
              >
                {i.visto ? 'Visto' : 'Sin revisar'}
              </span>
            </div>
            <p className="chico">{i.detalle}</p>
            <div className="fila-dato-meta">
              {i.sucursal && <span>{i.sucursal}</span>}
              <span>{i.cuando}</span>
            </div>
            {!i.visto && (
              <form action={marcar}>
                <input type="hidden" name="incidentId" value={i.id} />
                <button type="submit" className="boton boton-secundario" data-prueba="dar-por-visto">
                  Dar por visto
                </button>
              </form>
            )}
          </li>
        ))}
      </ul>
    </>
  );
}
