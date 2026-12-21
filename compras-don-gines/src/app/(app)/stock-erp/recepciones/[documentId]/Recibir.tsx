'use client';

import { useState } from 'react';
import type {
  VistaPreviaDeRecepcion,
  ClaseDeRenglon,
} from '@/lib/services/stock-erp-recepcion';
import { formatCorteAr } from '@/lib/datetime';
import {
  recibirLaCompra,
  guardarElReparto,
  armarElTraslado,
  type Resultado,
} from '../acciones';

/**
 * **Vista previa y confirmación de una recepción, pensadas para el teléfono.**
 *
 * Cada renglón es una tarjeta con su clasificación a la vista —mercadería,
 * gasto, bloqueado— y no una fila de tabla: en un iPhone una tabla de nueve
 * columnas se sale de la pantalla, y lo que se sale es siempre la columna que
 * dice por qué algo no entra.
 *
 * La confirmación se pide DOS veces. La primera abre el resumen final; la
 * segunda es la que manda. Y las dos viajan al servidor: la segunda va como un
 * campo del formulario, porque una doble confirmación que sólo existe en el
 * navegador es una decoración que cualquier pedido directo se saltea.
 */

const ETIQUETA: Record<ClaseDeRenglon, string> = {
  MERCADERIA: 'Mercadería',
  GASTO_SIN_IMPACTO: 'Gasto (no mueve existencias)',
  BLOQUEADO: 'Bloqueado',
  EXCLUIDO: 'Excluido',
  CUBIERTO: 'Entra por el otro papel (vinculado)',
  SIN_CONTROL: 'Sin control de stock (se registra, no mueve el libro)',
};

const COLOR: Record<ClaseDeRenglon, string> = {
  MERCADERIA: 'var(--verde-suave, #e6f4ea)',
  GASTO_SIN_IMPACTO: 'var(--gris-suave, #eef1f4)',
  BLOQUEADO: 'var(--rojo-suave, #fdecea)',
  EXCLUIDO: 'var(--gris-suave, #eef1f4)',
  CUBIERTO: 'var(--gris-suave, #eef1f4)',
  SIN_CONTROL: 'var(--gris-suave, #eef1f4)',
};

export function Recibir({
  previa,
  puedePreparar,
  puedeConfirmar,
  puedeExcepcion,
  interruptorEncendido,
  fechaPropuesta,
  horaPropuesta,
  puedeTrasladar,
  sucursalesParaTrasladar,
}: {
  previa: VistaPreviaDeRecepcion;
  puedePreparar: boolean;
  puedeConfirmar: boolean;
  puedeExcepcion: boolean;
  interruptorEncendido: boolean;
  fechaPropuesta: string;
  horaPropuesta: string;
  puedeTrasladar: boolean;
  /** Las sucursales a las que se puede mandar, sin la del comprobante. */
  sucursalesParaTrasladar: { id: string; nombre: string }[];
}) {
  const [r, setR] = useState<Resultado | null>(null);
  const [confirmando, setConfirmando] = useState(false);
  const [enviando, setEnviando] = useState(false);
  const [fecha, setFecha] = useState(fechaPropuesta);
  const [hora, setHora] = useState(horaPropuesta);

  /*
   * 22/12/2026, stock progresivo: lo sin control va en la misma lista que la mercadería. Un
   * renglón de una compra general cambia de clase al repartirlo (según el control de cada
   * sucursal destino), y en la misma lista no se mueve de lugar mientras se trabaja.
   */
  const mercaderia = previa.renglones.filter(
    (x) => x.clase === 'MERCADERIA' || x.clase === 'SIN_CONTROL',
  );
  const sinControl = mercaderia.filter((x) => x.clase === 'SIN_CONTROL');
  const gastos = previa.renglones.filter((x) => x.clase === 'GASTO_SIN_IMPACTO');
  const bloqueados = previa.renglones.filter((x) => x.clase === 'BLOQUEADO');

  /*
   * La resolución se recalcula acá con la fecha que la persona tiene escrita,
   * para que el resumen diga lo que va a pasar ANTES de confirmar. El servidor
   * la vuelve a calcular por su cuenta y es el que manda: esto es información,
   * no la decisión.
   *
   * La comparación se hace sobre la HORA DE PARED argentina —«2026-09-24T14:30»
   * contra «2026-09-24T09:00»—, que es exactamente lo que dicen los dos campos
   * y lo que el servidor manda en `corteLocal`. Tentaba armar un instante con
   * `new Date(\`${fecha}T${hora}:00-03:00\`)`, y ese −03:00 escrito a mano es
   * justo la suposición que el resto de la aplicación evita: si Argentina
   * volviera a tener horario de verano, la pantalla diría una cosa y el
   * servidor haría otra. Comparar textos ISO locales no supone ningún desfase.
   */
  const anteriorAlCorte =
    previa.corteLocal !== null &&
    /^\d{4}-\d{2}-\d{2}$/.test(fecha) &&
    /^\d{2}:\d{2}$/.test(hora) &&
    `${fecha}T${hora}` <= previa.corteLocal;
  const resolucionPrevista =
    mercaderia.length === 0 && bloqueados.length === 0
      ? 'EXCLUIDA'
      : anteriorAlCorte
        ? 'INCLUIDA_EN_APERTURA'
        : 'APLICADA';

  const frenos = previa.impedimentos.filter((m) => !m.startsWith('Falta la fecha y hora'));
  const sePuede = frenos.length === 0 && !previa.yaDecidida;

  /*
   * Cuántos movimientos van a entrar: uno por renglón, salvo los repartidos,
   * que dejan uno por sucursal. Contar renglones diría «3 movimientos» cuando
   * van a ser siete, y ese número es lo último que alguien lee antes de
   * confirmar algo que no se deshace.
   */
  const hayReparto = mercaderia.some((x) => x.reparto.length > 0);
  const movimientosPrevistos = mercaderia.reduce(
    (a, x) => a + Math.max(1, x.reparto.length),
    0,
  );

  async function enviar(f: FormData) {
    setEnviando(true);
    const res = await recibirLaCompra(null, f);
    setR(res);
    setEnviando(false);
    if (res.ok) setConfirmando(false);
  }

  return (
    <>
      {r && (
        <div
          className={r.ok ? 'mensaje mensaje-ok' : r.conflicto ? 'mensaje mensaje-aviso' : 'mensaje mensaje-error'}
          data-prueba={r.ok ? 'resultado-ok' : r.conflicto ? 'resultado-conflicto' : 'resultado-error'}
        >
          <p style={{ overflowWrap: 'anywhere' }}>{r.mensaje}</p>
          {r.detalle?.yaEstabaAplicada && (
            <p className="chico" data-prueba="ya-aplicada">
              Respuesta idempotente: se devolvió el resultado que ya estaba guardado, con la misma
              clave y la misma huella. No se escribió nada nuevo.
            </p>
          )}
          {r.conflicto && (
            <p className="chico" data-prueba="explicacion-conflicto">
              Dos confirmaciones distintas para el mismo comprobante. La que llegó primera quedó
              registrada; ésta no escribió nada. Volvé a mirar la vista previa antes de insistir.
            </p>
          )}
        </div>
      )}

      {/* --- Encabezado ----------------------------------------------------- */}
      <section className="tarjeta" data-prueba="encabezado">
        <dl style={{ display: 'grid', gridTemplateColumns: 'auto 1fr', gap: '4px 10px', margin: 0 }}>
          <dt className="chico">Sucursal</dt>
          <dd className="chico" style={{ margin: 0 }} data-prueba="sucursal">
            {previa.sucursal}
          </dd>
          <dt className="chico">Corte de apertura</dt>
          <dd className="chico" style={{ margin: 0 }} data-prueba="corte">
            {previa.sucursalConApertura ? formatCorteAr(previa.cutoffAt) : 'Sucursal sin apertura'}
          </dd>
          <dt className="chico">Datos</dt>
          <dd className="chico" style={{ margin: 0 }} data-prueba="tipo-de-datos">
            {previa.aperturaFicticia === null
              ? '—'
              : previa.aperturaFicticia
                ? 'ficticios (homologación)'
                : 'reales'}
          </dd>
        </dl>
      </section>

      <p className="mensaje" data-prueba="mirar-no-escribe">
        Mirar esta pantalla <strong>no escribe nada</strong>. No queda reservado, ni marcado como
        visto, ni a medio recibir. Podés cerrarla y volver mañana y va a estar igual.
      </p>

      {previa.yaDecidida && (
        <p className="mensaje mensaje-ok" data-prueba="ya-decidida">
          Este comprobante ya tiene una recepción registrada:{' '}
          <strong>{previa.yaDecidida.resolucion}</strong>, recibida el{' '}
          <strong>{formatCorteAr(previa.yaDecidida.receivedAt)}</strong>
          {previa.yaDecidida.decididaPor ? ` por ${previa.yaDecidida.decididaPor}` : ''}. La fecha de
          recepción no se cambia después de decidida.
        </p>
      )}

      {previa.yaDecidida?.resolucion === 'APLICADA' &&
        puedeTrasladar &&
        sucursalesParaTrasladar.length > 0 && (
          <MandarAOtraSucursal
            documentId={previa.documentId}
            sucursal={previa.sucursal}
            sucursales={sucursalesParaTrasladar}
          />
        )}

      {frenos.length > 0 && (
        <div className="mensaje mensaje-error" data-prueba="impedimentos">
          <strong>No se puede recibir todavía:</strong>
          <ul>
            {frenos.map((i) => (
              <li key={i} data-prueba="impedimento" style={{ overflowWrap: 'anywhere' }}>
                {i}
              </li>
            ))}
          </ul>
        </div>
      )}

      {/* --- Fecha física --------------------------------------------------- */}
      {sePuede && puedePreparar && (
        <section className="tarjeta" data-prueba="fecha-de-recepcion">
          <h2 className="chico">¿Cuándo llegó la mercadería?</h2>
          <p className="chico">
            La fecha y hora en que el camión descargó, cargada por vos. Se propone «ahora».{' '}
            <strong>No es la fecha del comprobante</strong>, que es otra cosa: el papel puede ser de
            agosto y la mercadería haber llegado en septiembre.
          </p>
          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
            <div style={{ flex: '1 1 140px', minWidth: 0 }}>
              <label className="etiqueta" htmlFor="fecha-recepcion">
                Fecha
              </label>
              <input
                id="fecha-recepcion"
                type="date"
                value={fecha}
                onChange={(e) => setFecha(e.target.value)}
                data-prueba="recepcion-fecha"
              />
            </div>
            <div style={{ flex: '1 1 100px', minWidth: 0 }}>
              <label className="etiqueta" htmlFor="hora-recepcion">
                Hora (Argentina)
              </label>
              <input
                id="hora-recepcion"
                type="time"
                value={hora}
                onChange={(e) => setHora(e.target.value)}
                data-prueba="recepcion-hora"
              />
            </div>
          </div>

          {anteriorAlCorte && (
            <p className="mensaje mensaje-aviso" data-prueba="anterior-al-corte">
              Esa fecha es <strong>anterior o igual al corte</strong> de la apertura. Esa mercadería
              ya está contada en el conteo inicial: sumarla otra vez la duplicaría. Se va a registrar
              la decisión <strong>INCLUIDA_EN_APERTURA</strong>, sin ningún movimiento.
            </p>
          )}
        </section>
      )}

      {/* --- Los renglones --------------------------------------------------- */}
      <h2>
        Mercadería que entraría{' '}
        <span data-prueba="cuenta-mercaderia">({mercaderia.length - sinControl.length})</span>
      </h2>
      {sinControl.length > 0 && (
        <p className="chico" data-prueba="aviso-sin-control">
          {sinControl.length === 1 ? 'Un renglón' : `${sinControl.length} renglones`} sin control de
          stock: se registra la compra y no mueve el libro. Cuando se pese el artículo en la
          sucursal, el peso ya incluye lo recibido.
        </p>
      )}
      {mercaderia.length === 0 && (
        <p className="chico">Ningún renglón de este comprobante mueve existencias.</p>
      )}
      {mercaderia.map((x) => (
        <Renglon
          key={x.documentItemId}
          x={x}
          previa={previa}
          puedeRepartir={previa.puedeRepartir && !previa.yaDecidida}
        />
      ))}

      <h2>
        Gastos, sin impacto <span data-prueba="cuenta-gastos">({gastos.length})</span>
      </h2>
      {gastos.length === 0 && <p className="chico">Ninguno.</p>}
      {gastos.map((x) => (
        <Renglon key={x.documentItemId} x={x} previa={previa} puedeRepartir={false} />
      ))}

      {bloqueados.length > 0 && (
        <>
          <h2>
            Renglones bloqueados <span data-prueba="cuenta-bloqueados">({bloqueados.length})</span>
          </h2>
          {bloqueados.map((x) => (
            <Renglon key={x.documentItemId} x={x} previa={previa} puedeRepartir={false} />
          ))}
        </>
      )}

      {/* --- Confirmación ---------------------------------------------------- */}
      {sePuede && puedeConfirmar && (
        <section className="tarjeta" data-prueba="confirmacion">
          <h2 className="chico">Confirmar la recepción</h2>

          {resolucionPrevista === 'APLICADA' && !previa.aperturaFicticia && !interruptorEncendido && (
            <p className="mensaje mensaje-aviso" data-prueba="interruptor-apagado">
              El interruptor de recepciones reales está apagado, así que esta confirmación va a ser
              rechazada por el servidor. No es un capricho de la pantalla: los saldos todavía no
              bajan con las ventas.
            </p>
          )}

          {confirmando ? (
            <form data-prueba="form-confirmar" action={enviar}>
              <input type="hidden" name="documentId" value={previa.documentId} />
              <input type="hidden" name="fecha" value={fecha} />
              <input type="hidden" name="hora" value={hora} />
              <input type="hidden" name="confirmado" value="si" />
              <div className="mensaje mensaje-aviso" data-prueba="doble-confirmacion">
                <p data-prueba="resumen-final">
                  Vas a registrar <strong data-prueba="resolucion-prevista">{resolucionPrevista}</strong>{' '}
                  para <strong style={{ overflowWrap: 'anywhere' }}>{previa.numero}</strong> en{' '}
                  <strong>{previa.sucursal}</strong>, recibida el{' '}
                  <strong data-prueba="resumen-fecha">
                    {fecha} {hora} (hora de Argentina)
                  </strong>
                  .{' '}
                  {resolucionPrevista === 'APLICADA' ? (
                    <>
                      Entran{' '}
                      <strong data-prueba="resumen-movimientos">{movimientosPrevistos}</strong>{' '}
                      movimientos de mercadería al libro de existencias. No se deshace.
                      {hayReparto && (
                        <>
                          {' '}
                          <strong data-prueba="resumen-reparto">
                            Hay renglones repartidos entre sucursales
                          </strong>
                          : cada sucursal recibe su parte y la suma es lo que entró.
                        </>
                      )}
                    </>
                  ) : (
                    <>No se genera ningún movimiento: queda registrada la decisión.</>
                  )}
                </p>

                {anteriorAlCorte && puedeExcepcion && (
                  <label className="chico" style={{ display: 'flex', gap: 8, alignItems: 'flex-start' }}>
                    <input
                      type="checkbox"
                      name="excepcionHistorica"
                      value="si"
                      data-prueba="marcar-excepcion"
                      style={{ width: 'auto', minHeight: 0 }}
                    />
                    <span>
                      Dejar constancia de una excepción histórica. Exige un motivo y{' '}
                      <strong>no genera movimientos</strong>: no existe forma de asentar mercadería
                      con fecha anterior al corte.
                    </span>
                  </label>
                )}

                <label className="etiqueta" htmlFor="motivo-recepcion">
                  Motivo (opcional, salvo excepción histórica)
                </label>
                <input id="motivo-recepcion" name="motivo" data-prueba="motivo" />

                <button type="submit" className="boton" disabled={enviando} data-prueba="confirmar-definitivo">
                  Sí, registrar la recepción
                </button>
                <button
                  type="button"
                  className="boton-secundario"
                  onClick={() => setConfirmando(false)}
                  data-prueba="cancelar-confirmacion"
                >
                  Cancelar
                </button>
              </div>
            </form>
          ) : (
            <button
              type="button"
              className="boton"
              onClick={() => setConfirmando(true)}
              data-prueba="confirmar"
            >
              Recibir esta compra
            </button>
          )}
        </section>
      )}
    </>
  );
}

/**
 * **Lo que entró acá y después viaja.**
 *
 * La otra mitad de la compra general. Cuando la mercadería se separa al
 * descargarla, el reparto de la recepción alcanza y no viaja nada. Cuando entra
 * toda a un local y alguien lleva después lo que le toca a los otros, eso es un
 * viaje de verdad y se registra como traslado: sale del origen, está en
 * tránsito, y el destino la recibe. Decir que entró directo en el otro local
 * dejaría un día de existencias equivocadas en los dos.
 *
 * Esto sólo arma el borrador, con los artículos y las cantidades ya cargadas,
 * que era el trabajo aburrido. **No despacha nada**: casi nunca viaja todo, así
 * que las cantidades se ajustan en la pantalla de traslados, que es donde el
 * despacho tiene su permiso y su doble confirmación.
 */
function MandarAOtraSucursal({
  documentId,
  sucursal,
  sucursales,
}: {
  documentId: string;
  sucursal: string;
  sucursales: { id: string; nombre: string }[];
}) {
  const [destino, setDestino] = useState(sucursales[0]?.id ?? '');
  const [resultado, setResultado] = useState<Resultado | null>(null);
  const [armando, setArmando] = useState(false);

  async function armar(f: FormData) {
    setArmando(true);
    setResultado(await armarElTraslado(null, f));
    setArmando(false);
  }

  return (
    <section className="tarjeta" data-prueba="mandar-a-otra-sucursal">
      <h2 className="chico">¿Parte de esto va a otra sucursal?</h2>
      <p className="chico">
        La mercadería entró en <strong>{sucursal}</strong>. Si algo tiene que viajar a otro local,
        se arma el traslado con lo que entró y después ajustás las cantidades: lo que viaja casi
        nunca es todo.
      </p>
      <form action={armar} style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
        <input type="hidden" name="documentId" value={documentId} />
        <select
          name="destinoId"
          value={destino}
          onChange={(e) => setDestino(e.target.value)}
          data-prueba="destino-del-traslado"
          style={{ flex: '1 1 160px', minWidth: 0 }}
        >
          {sucursales.map((s) => (
            <option key={s.id} value={s.id}>
              {s.nombre}
            </option>
          ))}
        </select>
        <button
          type="submit"
          className="boton boton-secundario"
          disabled={armando}
          data-prueba="armar-traslado"
        >
          Armar el traslado
        </button>
      </form>

      {resultado && (
        <p
          className={resultado.ok ? 'mensaje mensaje-ok' : 'mensaje mensaje-error'}
          data-prueba="resultado-traslado"
          style={{ overflowWrap: 'anywhere' }}
        >
          {resultado.mensaje}
          {resultado.trasladoId && (
            <>
              {' '}
              <a href={`/stock-erp/traslados/${resultado.trasladoId}`} data-prueba="ver-traslado">
                Abrir el traslado →
              </a>
            </>
          )}
        </p>
      )}
    </section>
  );
}

function Renglon({
  x,
  previa,
  puedeRepartir,
}: {
  x: VistaPreviaDeRecepcion['renglones'][number];
  previa: VistaPreviaDeRecepcion;
  puedeRepartir: boolean;
}) {
  return (
    <article
      className="tarjeta"
      data-prueba="renglon"
      data-clase={x.clase}
      data-renglon={x.documentItemId}
      data-plu={x.plu ?? ''}
      style={{ background: COLOR[x.clase], marginBottom: 10 }}
    >
      <header style={{ display: 'flex', gap: 8, alignItems: 'baseline', flexWrap: 'wrap' }}>
        {x.plu && (
          <span className="chico">
            cód. interno <strong data-prueba="plu">{x.plu}</strong>
          </span>
        )}
        <span style={{ flex: 1, minWidth: 0, overflowWrap: 'anywhere' }}>{x.descripcion}</span>
        <span className="chico" data-prueba="clase">
          {ETIQUETA[x.clase]}
        </span>
      </header>

      <p className="chico" data-prueba="facturado">
        Facturado: {x.cantidadFacturada} {x.unidadFacturada}
        {x.piezas !== null ? ` · ${x.piezas} piezas` : ''}
        {x.pesoRealKg !== null ? ` · ${x.pesoRealKg} kg reales` : ''}
      </p>

      {x.clase === 'MERCADERIA' && (
        <p className="chico" data-prueba="conversion">
          Entra:{' '}
          <strong data-prueba="cantidad-existencia">
            {x.cantidadDeExistencia} {x.unidadDeExistencia}
          </strong>{' '}
          (factor {x.factorUsado})
          {/*
            El saldo sólo aparece si el servidor lo mandó. Al perfil operativo no se lo manda:
            es la existencia teórica, y el que recibe hoy es el que cuenta mañana. Sin el dato,
            la línea dice lo que tiene que decir —cuánto entra— y nada más.
          */}
          {x.saldoAnterior !== null && x.saldoPrevisto !== null && (
            <>
              {' · Saldo '}
              <span data-prueba="saldo-anterior">{x.saldoAnterior}</span> →{' '}
              <strong data-prueba="saldo-previsto">{x.saldoPrevisto}</strong>
            </>
          )}
        </p>
      )}

      {x.motivo && (
        <p className="chico" data-prueba="motivo-renglon" style={{ overflowWrap: 'anywhere' }}>
          {x.motivo}
        </p>
      )}

      {(x.clase === 'MERCADERIA' || x.clase === 'SIN_CONTROL') &&
        (x.reparto.length > 0 || puedeRepartir) && (
        <Reparto x={x} previa={previa} puedeRepartir={puedeRepartir} />
      )}
    </article>
  );
}

/**
 * **El reparto de un renglón entre sucursales.**
 *
 * Es la pantalla de la compra general: se compra todo junto y se reparte por
 * peso entre los locales. Un campo por sucursal, y arriba de todo el número
 * que importa —cuánto falta repartir—, que se actualiza mientras se escribe.
 *
 * El botón «el resto acá» existe porque así se usa de verdad: quien reparte
 * escribe lo que se lleva cada local chico y lo que sobra queda en el grande.
 * Hacer esa resta de memoria arriba del camión es la forma más fácil de que el
 * reparto no cierre por doscientos gramos.
 *
 * Guardar NO mueve nada. Lo escribe recién la recepción, y el texto lo dice:
 * entre declarar el reparto y recibir la mercadería puede pasar un día.
 */
function Reparto({
  x,
  previa,
  puedeRepartir,
}: {
  x: VistaPreviaDeRecepcion['renglones'][number];
  previa: VistaPreviaDeRecepcion;
  puedeRepartir: boolean;
}) {
  const inicial: Record<string, string> = {};
  for (const p of x.reparto) inicial[p.branchId] = p.cantidad;

  const [valores, setValores] = useState<Record<string, string>>(inicial);
  const [abierto, setAbierto] = useState(x.reparto.length > 0);
  const [resultado, setResultado] = useState<Resultado | null>(null);
  const [guardando, setGuardando] = useState(false);

  const entra = Number((x.cantidadDeExistencia ?? '0').replace(',', '.'));
  const asignado = Object.values(valores).reduce((a, v) => {
    const n = Number((v ?? '').replace(',', '.'));
    return a + (Number.isFinite(n) ? n : 0);
  }, 0);
  /* Tres decimales, que es lo que guarda el libro: sin esto, 40 - 18 - 12 - 10 da 1e-15. */
  const falta = Math.round((entra - asignado) * 1000) / 1000;

  const partes = Object.entries(valores)
    .filter(([, v]) => (v ?? '').trim() !== '')
    .map(([branchId, cantidad]) => `${branchId}=${cantidad.trim()}`)
    .join(';');

  /* Las que pueden recibir, más cualquiera que ya tenga una cantidad escrita. */
  const sucursalesQueReciben = previa.sucursalesParaRepartir.filter(
    (s) => s.conApertura || (valores[s.id] ?? '') !== '',
  );
  const sinApertura = previa.sucursalesParaRepartir.filter(
    (s) => !s.conApertura && (valores[s.id] ?? '') === '',
  );

  async function guardar(f: FormData) {
    setGuardando(true);
    setResultado(await guardarElReparto(null, f));
    setGuardando(false);
  }

  if (!puedeRepartir) {
    /* Sin permiso para cambiarlo, igual se ve adónde va: es parte de lo que entra. */
    return (
      <p className="chico" data-prueba="reparto-solo-lectura">
        Reparto declarado:{' '}
        {x.reparto
          .map((p) => {
            const s = previa.sucursalesParaRepartir.find((b) => b.id === p.branchId);
            return `${s?.nombre ?? p.branchId}: ${p.cantidad}`;
          })
          .join(' · ')}
      </p>
    );
  }

  return (
    <div data-prueba="reparto" style={{ marginTop: 8 }}>
      {!abierto ? (
        <button
          type="button"
          className="boton boton-secundario chico"
          onClick={() => setAbierto(true)}
          data-prueba="abrir-reparto"
        >
          Repartir entre sucursales
        </button>
      ) : (
        <form action={guardar}>
          <input type="hidden" name="documentId" value={previa.documentId} />
          <input type="hidden" name="documentItemId" value={x.documentItemId} />
          <input type="hidden" name="partes" value={partes} />

          <p className="chico" data-prueba="reparto-falta">
            Entran <strong>{x.cantidadDeExistencia}</strong> {x.unidadDeExistencia}.{' '}
            {falta === 0 ? (
              <strong>El reparto cierra.</strong>
            ) : falta > 0 ? (
              <>
                Faltan repartir <strong>{falta}</strong>.
              </>
            ) : (
              <>
                Te pasaste por <strong>{Math.abs(falta)}</strong>.
              </>
            )}
          </p>

          {/*
            Sólo las sucursales que PUEDEN recibir, y las que ya tienen una
            cantidad escrita.

            Una sucursal sin apertura confirmada no tiene saldo sobre el cual
            sumar, así que ofrecerle un campo es ofrecer un callejón: se escribe
            la cantidad, cierra el reparto, y la recepción lo rechaza después.
            Las que quedan afuera se nombran abajo, con el motivo, porque
            desaparecer sin explicación es peor que estorbar.
          */}
          {sucursalesQueReciben.map((s) => (
            <div key={s.id} style={{ marginBottom: 8 }}>
              <label
                className="chico"
                htmlFor={`reparto-${x.documentItemId}-${s.id}`}
                style={{ display: 'block' }}
              >
                {s.nombre}
              </label>
              <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                <input
                  id={`reparto-${x.documentItemId}-${s.id}`}
                  data-prueba="reparto-cantidad"
                  data-sucursal={s.id}
                  inputMode="decimal"
                  style={{ flex: '1 1 auto', minWidth: 0 }}
                  value={valores[s.id] ?? ''}
                  onChange={(e) => setValores({ ...valores, [s.id]: e.target.value })}
                />
                <button
                  type="button"
                  className="boton boton-secundario chico"
                  data-prueba="resto-aca"
                  style={{ flex: '0 0 auto', whiteSpace: 'nowrap' }}
                  onClick={() => {
                    const otras = Object.entries(valores)
                      .filter(([id]) => id !== s.id)
                      .reduce((a, [, v]) => {
                        const n = Number((v ?? '').replace(',', '.'));
                        return a + (Number.isFinite(n) ? n : 0);
                      }, 0);
                    const resto = Math.round((entra - otras) * 1000) / 1000;
                    setValores({ ...valores, [s.id]: resto > 0 ? String(resto) : '' });
                  }}
                >
                  El resto
                </button>
              </div>
            </div>
          ))}

          {sinApertura.length > 0 && (
            <p className="chico" data-prueba="sin-apertura">
              Sin apertura confirmada, así que todavía no pueden recibir:{' '}
              {sinApertura.map((s) => s.nombre).join(', ')}.
            </p>
          )}

          {resultado && (
            <p
              className={resultado.ok ? 'mensaje mensaje-ok' : 'mensaje mensaje-error'}
              data-prueba="reparto-resultado"
              style={{ overflowWrap: 'anywhere' }}
            >
              {resultado.mensaje}
            </p>
          )}

          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
            <button
              type="submit"
              className="boton"
              disabled={guardando || falta !== 0}
              data-prueba="guardar-reparto"
            >
              Guardar el reparto
            </button>
            {/*
              Borrar el reparto es su propio pedido, no un envío del formulario.
              Si fuera un `submit`, mandaría lo que el campo tiene escrito en
              ese instante —React todavía no actualizó nada— y «que entre todo»
              guardaría justamente el reparto que se quería borrar.
            */}
            <button
              type="button"
              className="boton boton-secundario"
              disabled={guardando}
              data-prueba="borrar-reparto"
              onClick={async () => {
                const f = new FormData();
                f.set('documentId', previa.documentId);
                f.set('documentItemId', x.documentItemId);
                f.set('partes', '');
                setGuardando(true);
                setResultado(await guardarElReparto(null, f));
                setValores({});
                setGuardando(false);
              }}
            >
              Que entre todo en {previa.sucursal}
            </button>
          </div>
          <p className="chico">
            Guardar el reparto <strong>no mueve nada</strong>: se escribe cuando se recibe la
            mercadería.
          </p>
        </form>
      )}
    </div>
  );
}
