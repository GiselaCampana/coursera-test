'use client';

import { useState } from 'react';
import type { EstadoDeInterruptor } from '@/lib/services/stock-erp-interruptores';
import { formatCorteAr } from '@/lib/datetime';
import { cambiarElInterruptorDelModulo, type Resultado } from './acciones';

/**
 * **Los cuatro interruptores, uno debajo del otro.**
 *
 * Cada tarjeta dice tres cosas antes de ofrecer el botón: en qué estado está,
 * qué habilita cuando está encendido, y quién lo dejó así y cuándo. Lo último
 * importa más de lo que parece: el día que algo no asiente, la primera
 * pregunta es «¿quién lo apagó?», y la respuesta tiene que estar en la misma
 * pantalla y no en la auditoría.
 *
 * El motivo es obligatorio y se pide ANTES de la confirmación, no después:
 * escribir por qué es parte de decidir, no un trámite para cerrar un cartel.
 */
export function Interruptores({ interruptores }: { interruptores: EstadoDeInterruptor[] }) {
  return (
    <>
      {interruptores.map((i) => (
        <Interruptor key={i.nombre} i={i} />
      ))}
    </>
  );
}

function Interruptor({ i }: { i: EstadoDeInterruptor }) {
  const [motivo, setMotivo] = useState('');
  const [confirmando, setConfirmando] = useState(false);
  const [enviando, setEnviando] = useState(false);
  const [r, setR] = useState<Resultado | null>(null);

  const accion = i.encendido ? 'Apagar' : 'Encender';

  async function enviar(f: FormData) {
    setEnviando(true);
    const res = await cambiarElInterruptorDelModulo(null, f);
    setR(res);
    setEnviando(false);
    if (res.ok) {
      setConfirmando(false);
      setMotivo('');
    }
  }

  return (
    <section
      className="tarjeta"
      data-prueba="interruptor-del-modulo"
      data-interruptor={i.nombre}
      data-encendido={i.encendido ? 'si' : 'no'}
      style={{ marginBottom: 12 }}
    >
      <div
        style={{
          display: 'flex',
          gap: 8,
          alignItems: 'baseline',
          flexWrap: 'wrap',
          justifyContent: 'space-between',
        }}
      >
        <h2 className="chico" style={{ margin: 0 }}>
          {i.titulo}
        </h2>
        <span
          className={`etiqueta-estado ${i.encendido ? 'estado-aviso' : 'estado-neutro'}`}
          data-prueba="estado"
        >
          {i.encendido ? 'ENCENDIDO' : 'apagado'}
        </span>
      </div>

      <p className="chico" data-prueba="que-habilita">
        {i.queHabilita}
      </p>

      {i.advertencia && (
        <p className="mensaje mensaje-aviso chico" data-prueba="advertencia">
          {i.advertencia}
        </p>
      )}

      <p className="chico" data-prueba="quien-lo-dejo-asi">
        {i.cambiadoEl
          ? `Lo dejó así ${i.cambiadoPor ?? 'alguien'} el ${formatCorteAr(i.cambiadoEl)}${
              i.motivo ? `: «${i.motivo}»` : '.'
            }`
          : 'Nunca se tocó: nació apagado.'}
      </p>

      {r && (
        <p
          className={r.ok ? 'mensaje mensaje-ok' : 'mensaje mensaje-error'}
          data-prueba="resultado"
          style={{ overflowWrap: 'anywhere' }}
        >
          {r.mensaje}
        </p>
      )}

      <form action={enviar}>
        <input type="hidden" name="cual" value={i.nombre} />
        <input type="hidden" name="encender" value={i.encendido ? 'no' : 'si'} />

        <label className="etiqueta" htmlFor={`motivo-${i.nombre}`}>
          Por qué lo {i.encendido ? 'apagás' : 'encendés'} (obligatorio)
        </label>
        <input
          id={`motivo-${i.nombre}`}
          name="motivo"
          value={motivo}
          onChange={(e) => setMotivo(e.target.value)}
          data-prueba="motivo"
          placeholder={i.encendido ? 'Ya no hace falta tenerlo encendido' : i.ejemploDeMotivo}
        />

        {confirmando ? (
          <div className="mensaje mensaje-aviso" data-prueba="doble-confirmacion">
            <p>
              {i.encendido ? (
                <>
                  Vas a <strong>apagar</strong> «{i.titulo}». Lo que ya se escribió en el libro
                  queda: apagarlo no borra nada, impide escribir más.
                </>
              ) : (
                <>
                  Vas a <strong>encender</strong> «{i.titulo}». A partir de ese momento esa parte
                  del módulo <strong>escribe el libro de existencias</strong> con datos reales.
                </>
              )}
            </p>
            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
              <button
                type="submit"
                className="boton"
                disabled={enviando}
                data-prueba="confirmar-definitivo"
              >
                Sí, {accion.toLowerCase()}
              </button>
              <button
                type="button"
                className="boton-secundario"
                onClick={() => setConfirmando(false)}
                data-prueba="cancelar"
              >
                Cancelar
              </button>
            </div>
          </div>
        ) : (
          /* En su propia línea: pegado al campo, el botón lo tapaba en el teléfono. */
          <div style={{ marginTop: 8 }}>
            <button
              type="button"
              className="boton"
              disabled={motivo.trim() === ''}
              onClick={() => setConfirmando(true)}
              data-prueba="cambiar"
            >
              {accion}
            </button>
          </div>
        )}
      </form>
    </section>
  );
}
