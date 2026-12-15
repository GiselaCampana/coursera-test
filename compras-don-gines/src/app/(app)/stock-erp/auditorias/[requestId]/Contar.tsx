'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { guardarLoContado, enviarLaAuditoria, type Resultado } from '../acciones';

/**
 * **Contar a ciegas, un artículo a la vez.**
 *
 * Lo que esta pantalla muestra de cada artículo es todo lo que hay: el nombre,
 * el PLU, la foto si existe, la unidad, un campo para la cantidad y otro para
 * observaciones. No hay saldo esperado, no hay diferencia, no hay «la vez
 * pasada diste 12», no hay un tilde verde cuando coincide.
 *
 * Eso no se logra escondiendo nada acá: el servidor no lo manda. Este archivo
 * no tendría de dónde sacarlo aunque quisiera, y ésa es la idea —una pantalla
 * que filtra es una pantalla que el día que alguien la cambia deja de filtrar—.
 *
 * Al guardar, la única respuesta es «Anotado» y cuánto falta. Si contestara
 * «coincide» o «hay diferencia», contar se volvería un juego de probar números
 * hasta que la pantalla se calle.
 */

export interface ArticuloParaContar {
  productId: string;
  plu: string;
  articulo: string;
  imagenUrl: string | null;
  unidad: 'KG' | 'UNIT';
  cantidadContada: string | null;
  observaciones: string | null;
  impedimentos: string[];
}

export function Contar({
  requestId,
  articulos,
  contados: contadosIniciales,
  total,
  enviada,
}: {
  requestId: string;
  articulos: ArticuloParaContar[];
  contados: number;
  total: number;
  enviada: boolean;
}) {
  const router = useRouter();
  const [contados, setContados] = useState(contadosIniciales);
  const [resultados, setResultados] = useState<Record<string, Resultado>>({});
  const [guardando, setGuardando] = useState<string | null>(null);
  const [envio, setEnvio] = useState<Resultado | null>(null);
  const [enviando, setEnviando] = useState(false);

  async function guardar(productId: string, f: FormData) {
    setGuardando(productId);
    const r = await guardarLoContado(null, f);
    setResultados((previos) => ({ ...previos, [productId]: r }));
    if (r.ok && typeof r.contados === 'number') setContados(r.contados);
    setGuardando(null);
  }

  async function enviar(f: FormData) {
    setEnviando(true);
    const r = await enviarLaAuditoria(null, f);
    setEnvio(r);
    setEnviando(false);
    if (r.ok) router.push('/stock-erp/auditorias');
  }

  return (
    <>
      <p className="medio" data-prueba="avance">
        {contados} de {total} {total === 1 ? 'artículo contado' : 'artículos contados'}
      </p>

      <ul className="lista" data-prueba="articulos-a-contar">
        {articulos.map((a) => {
          const r = resultados[a.productId];
          const bloqueado = a.impedimentos.length > 0 || enviada;
          return (
            <li key={a.productId} data-prueba="articulo" data-plu={a.plu}>
              <div className="fila-dato">
                <div className="fila-dato-cabecera">
                  <span className="fila-dato-titulo">{a.articulo}</span>
                  <span className="etiqueta-estado estado-neutro">{a.plu}</span>
                </div>

                {a.imagenUrl && (
                  /*
                   * La foto la publica Control de Stock y se muestra por su
                   * dirección. Ayuda a no contar el queso de al lado, que es un
                   * error real y silencioso.
                   */
                  // eslint-disable-next-line @next/next/no-img-element
                  <img
                    src={a.imagenUrl}
                    alt={a.articulo}
                    className="foto-articulo"
                    data-prueba="foto"
                    loading="lazy"
                  />
                )}

                {a.impedimentos.length > 0 ? (
                  <p className="mensaje mensaje-error" data-prueba="impedimento">
                    {a.impedimentos.join(' ')}
                  </p>
                ) : (
                  <form action={(f) => guardar(a.productId, f)}>
                    <input type="hidden" name="requestId" value={requestId} />
                    <input type="hidden" name="productId" value={a.productId} />
                    <div className="campo">
                      <label htmlFor={`cantidad-${a.productId}`}>
                        {a.unidad === 'KG' ? 'Kilos contados' : 'Unidades contadas'}
                      </label>
                      <input
                        id={`cantidad-${a.productId}`}
                        name="cantidad"
                        inputMode="decimal"
                        defaultValue={a.cantidadContada ?? ''}
                        placeholder={a.unidad === 'KG' ? '0,000' : '0'}
                        data-prueba="cantidad"
                        disabled={bloqueado}
                        required
                      />
                    </div>
                    <div className="campo">
                      <label htmlFor={`obs-${a.productId}`}>Observaciones</label>
                      <input
                        id={`obs-${a.productId}`}
                        name="observaciones"
                        defaultValue={a.observaciones ?? ''}
                        placeholder="Estaba en la otra heladera"
                        data-prueba="observaciones"
                        disabled={bloqueado}
                      />
                    </div>
                    <button
                      type="submit"
                      disabled={bloqueado || guardando === a.productId}
                      data-prueba="guardar"
                    >
                      {guardando === a.productId ? 'Anotando…' : 'Anotar'}
                    </button>
                  </form>
                )}

                {r && (
                  <p
                    className={`mensaje ${r.ok ? 'mensaje-ok' : 'mensaje-error'}`}
                    data-prueba={r.ok ? 'anotado' : 'error-al-anotar'}
                  >
                    {r.mensaje}
                  </p>
                )}
              </div>
            </li>
          );
        })}
      </ul>

      {!enviada && (
        <form action={enviar} className="barra-accion">
          <input type="hidden" name="requestId" value={requestId} />
          <button type="submit" className="boton" disabled={enviando} data-prueba="enviar">
            {enviando ? 'Enviando…' : 'Enviar el recuento'}
          </button>
          <p className="ayuda">
            Una vez enviado no se cambia. Lo que anotaste queda registrado tal cual.
          </p>
        </form>
      )}

      {envio && !envio.ok && (
        <p className="mensaje mensaje-error" data-prueba="error-al-enviar">
          {envio.mensaje}
        </p>
      )}
    </>
  );
}
