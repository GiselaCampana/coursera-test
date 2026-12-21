'use client';

import { useState, useTransition } from 'react';
import type { FilaDeControl } from '@/lib/services/stock-erp-control';
import { confirmar, descartar, pesar } from './acciones';

const ESTADO: Record<FilaDeControl['estado'], string> = {
  CONTROLADO: 'Con control',
  EN_CONTEO: 'Pesado, sin confirmar',
  SIN_CONTROL: 'Sin control',
  SIN_UNIDAD: 'Sin unidad aprobada',
};

export function ControlPorArticulo({
  branchId,
  filas,
  puedeConfirmar,
}: {
  branchId: string;
  filas: FilaDeControl[];
  puedeConfirmar: boolean;
}) {
  const [pesos, setPesos] = useState<Record<string, string>>({});
  const [mensaje, setMensaje] = useState<{ ok: boolean; texto: string } | null>(null);
  const [segunda, setSegunda] = useState(false);
  const [pendiente, empezar] = useTransition();
  const pesados = filas.filter((f) => f.estado === 'EN_CONTEO');

  const correr = (accion: () => Promise<{ ok: boolean; mensaje: string }>) =>
    empezar(async () => {
      const r = await accion();
      setMensaje({ ok: r.ok, texto: r.mensaje });
    });

  return (
    <>
      {mensaje ? (
        <p
          className={mensaje.ok ? 'mensaje mensaje-ok' : 'mensaje mensaje-error'}
          role="status"
          data-prueba="control-mensaje"
        >
          {mensaje.texto}
        </p>
      ) : null}
      {pesados.length > 0 && puedeConfirmar ? (
        <section className="tarjeta" data-prueba="control-confirmar">
          <h2>Confirmar el alta de {pesados.length} artículo(s)</h2>
          <p className="ayuda">
            Cada uno queda con control desde el momento en que se cargó su peso. No se deshace: una
            diferencia posterior se registra con una auditoría.
          </p>
          <label>
            <input
              type="checkbox"
              checked={segunda}
              onChange={(e) => setSegunda(e.target.checked)}
              data-prueba="control-segunda"
            />{' '}
            Revisé los pesos y quiero confirmarlos
          </label>{' '}
          <button
            type="button"
            disabled={!segunda || pendiente}
            data-prueba="control-confirmar-boton"
            onClick={() =>
              correr(() =>
                confirmar(
                  branchId,
                  pesados.map((f) => f.productId),
                  segunda,
                ),
              )
            }
          >
            Confirmar alta
          </button>
        </section>
      ) : null}
      <table data-prueba="control-tabla">
        <thead>
          <tr>
            <th>PLU</th>
            <th>Artículo</th>
            <th>Estado</th>
            <th>Peso o unidades</th>
            <th></th>
          </tr>
        </thead>
        <tbody>
          {filas.map((f) => (
            <tr
              key={f.productId}
              data-prueba={`control-fila-${f.productId}`}
              data-estado={f.estado}
            >
              <td>{f.plu ?? <span className="ayuda">sin vincular</span>}</td>
              <td>
                {f.nombre}
                <br />
                <span className="ayuda">Código interno {f.codigo}</span>
              </td>
              <td>{ESTADO[f.estado]}</td>
              <td>
                {f.estado === 'CONTROLADO' ? (
                  <span>
                    Saldo {f.saldo ?? '0'} {f.unidad === 'KG' ? 'kg' : 'u.'}
                  </span>
                ) : f.estado === 'SIN_UNIDAD' ? (
                  <span className="ayuda">Aprobar unidad en Stock ERP › Unidades</span>
                ) : (
                  <input
                    inputMode="decimal"
                    aria-label={`Peso de ${f.nombre}`}
                    data-prueba={`control-peso-${f.productId}`}
                    value={pesos[f.productId] ?? f.peso ?? ''}
                    onChange={(e) => setPesos({ ...pesos, [f.productId]: e.target.value })}
                    size={8}
                  />
                )}
              </td>
              <td>
                {f.estado === 'SIN_CONTROL' || f.estado === 'EN_CONTEO' ? (
                  <button
                    type="button"
                    disabled={pendiente || !(pesos[f.productId] ?? '').trim()}
                    data-prueba={`control-pesar-${f.productId}`}
                    onClick={() =>
                      correr(() => pesar(branchId, f.productId, pesos[f.productId] ?? ''))
                    }
                  >
                    {f.estado === 'EN_CONTEO' ? 'Volver a pesar' : 'Cargar peso'}
                  </button>
                ) : null}
                {f.estado === 'EN_CONTEO' ? (
                  <button
                    type="button"
                    disabled={pendiente}
                    onClick={() => correr(() => descartar(branchId, f.productId))}
                  >
                    Descartar
                  </button>
                ) : null}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </>
  );
}
