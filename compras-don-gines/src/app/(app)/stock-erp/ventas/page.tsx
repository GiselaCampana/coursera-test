import type { Metadata } from 'next';
import Link from 'next/link';
import { requireUserOrRedirect, hasPermission } from '@/lib/auth/session';
import { PERMISSIONS } from '@/lib/auth/permissions';
import { prisma } from '@/lib/db';
import { formatCorteAr } from '@/lib/datetime';
import { interruptorDeVentasReales, ventasEnEspera } from '@/lib/services/stock-erp-ventas';
import { elaboracionesEnEspera } from '@/lib/services/stock-erp-elaboracion';
import { EnPreparacion } from '../EnPreparacion';

export const metadata: Metadata = { title: 'Stock ERP · Ventas que descuentan' };
export const dynamic = 'force-dynamic';

/**
 * **Lo que vendió cada caja, y lo que quedó esperando.**
 *
 * La promesa de esta fase es que nada se pierde en silencio, y una bandeja que
 * nadie puede mirar no cumple esa promesa: cumplirla es que «se vendieron 47
 * kilos de panceta que el libro no tiene» se pueda leer en una pantalla, con el
 * motivo al lado y el motivo diciendo qué cargar.
 *
 * Sólo lee. Nada se destraba desde acá, y es a propósito: lo que destraba un
 * movimiento que espera es cargar lo que falta —vincular el artículo, cargar la
 * recepción, encender el interruptor— y después Ventas lo reintenta solo. Un
 * botón de «reintentar» acá sugeriría que el problema es el reintento.
 */

/** Qué hacer con cada motivo. Lo accionable, no el código. */
const QUE_HACER: Record<string, string> = {
  SUCURSAL_DESCONOCIDA:
    'Cargale a la sucursal el código con el que la conoce Control de Stock, en Configuración → Sucursales.',
  ARTICULO_SIN_VINCULAR:
    'Vinculá el artículo al maestro de Ventas y confirmá el vínculo, en Artículos.',
  ARTICULO_SIN_ACTIVAR:
    'El artículo no se contó en la apertura de esa sucursal. Se resuelve con un recuento o activándolo.',
  UNIDAD_DISTINTA: 'Aprobá la unidad de existencia del artículo, o revisá con qué unidad vende la caja.',
  VENTAS_NO_HABILITADAS: 'Encendé el interruptor de ventas reales en Interruptores del módulo.',
  SALDO_INSUFICIENTE: 'Falta cargar una recepción, o revisar la apertura de ese artículo.',
};

const ESTADOS: Record<string, string> = {
  APLICADO: 'descontado',
  EN_ESPERA: 'esperando',
  SIN_EFECTO: 'sin efecto',
  RECHAZADO: 'rechazado',
};

export default async function Page() {
  const user = await requireUserOrRedirect();

  if (!hasPermission(user, PERMISSIONS.STOCKERP_MOVIMIENTOS_VER)) {
    return (
      <main className="contenido">
        <EnPreparacion volver />
        <p className="mensaje mensaje-error" data-prueba="sin-permiso">
          Tu usuario no puede consultar las ventas que descuentan del libro. El permiso
          «stockerp.movimientos.ver» se pide desde Configuración → Roles, y es de lectura: no
          habilita modificar nada.
        </p>
      </main>
    );
  }

  const [interruptor, bandeja, ultimos, cuantos, elaboraciones] = await Promise.all([
    interruptorDeVentasReales(),
    ventasEnEspera(),
    prisma.stockSaleEvent.findMany({
      orderBy: { receivedAt: 'desc' },
      take: 40,
      include: {
        branch: { select: { name: true } },
        product: { select: { internalCode: true, normalizedName: true } },
      },
    }),
    prisma.stockSaleEvent.groupBy({ by: ['estado'], _count: { _all: true } }),
    elaboracionesEnEspera(),
  ]);

  const porEstado = new Map(cuantos.map((c) => [c.estado, c._count._all]));
  const esperando = bandeja.reduce((suma, g) => suma + g.eventos, 0);

  return (
    <main className="contenido">
      <p>
        <Link href="/stock-erp">← Todo Stock ERP</Link>
      </p>
      <h1>Ventas que descuentan</h1>

      <p className="ayuda">
        Cada renglón de cada venta confirmada en una caja llega acá y descuenta del libro. Lo que no
        se puede descontar todavía <strong>no se pierde</strong>: queda esperando con su motivo, y
        Ventas lo reintenta hasta que entre.
      </p>

      <p
        className={interruptor.encendido ? 'mensaje mensaje-ok' : 'mensaje mensaje-aviso'}
        data-prueba="interruptor-de-ventas"
        data-encendido={interruptor.encendido ? 'si' : 'no'}
      >
        {interruptor.encendido ? (
          <>
            Las ventas <strong>descuentan</strong> del libro.
            {interruptor.cambiadoPor ? ` Lo encendió ${interruptor.cambiadoPor}` : ''}
            {interruptor.cambiadoEl ? ` el ${formatCorteAr(interruptor.cambiadoEl)}` : ''}
            {interruptor.motivo ? `: «${interruptor.motivo}».` : '.'}
          </>
        ) : (
          <>
            El interruptor de ventas reales está <strong>apagado</strong>: sobre una apertura real,
            las ventas que lleguen quedan esperando. Se enciende en{' '}
            <Link href="/stock-erp/interruptores">Interruptores del módulo</Link>.
          </>
        )}
      </p>

      <h2>Resumen</h2>
      <ul data-prueba="resumen-de-ventas">
        <li>
          Descontadas: <strong>{porEstado.get('APLICADO') ?? 0}</strong>
        </li>
        <li>
          Esperando: <strong data-prueba="cuantas-esperan">{esperando}</strong>
        </li>
        <li>
          Sin efecto: <strong>{porEstado.get('SIN_EFECTO') ?? 0}</strong>
        </li>
      </ul>

      <h2>Lo que espera, y qué falta</h2>
      {bandeja.length === 0 ? (
        <p className="ayuda" data-prueba="nada-espera">
          No hay ninguna venta esperando.
        </p>
      ) : (
        <table data-prueba="bandeja-de-espera">
          <thead>
            <tr>
              <th>Qué falta</th>
              <th>Ventas</th>
              <th>Artículos</th>
              <th>Desde</th>
              <th>Qué hacer</th>
            </tr>
          </thead>
          <tbody>
            {bandeja.map((g) => (
              <tr key={g.motivo} data-motivo={g.motivo}>
                <td>{g.motivo}</td>
                <td>{g.eventos}</td>
                <td>{g.articulos}</td>
                <td>{formatCorteAr(new Date(g.desde))}</td>
                <td>{QUE_HACER[g.motivo] ?? 'Revisalo con el detalle del movimiento.'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      <h2>Elaboraciones de la Caja que esperan</h2>
      {elaboraciones.length === 0 ? (
        <p className="ayuda" data-prueba="nada-elaboracion-espera">
          No hay ninguna elaboración esperando.
        </p>
      ) : (
        <table data-prueba="elaboraciones-en-espera">
          <thead>
            <tr>
              <th>Cuándo</th>
              <th>Sucursal</th>
              <th>Elaboración</th>
              <th>Qué falta</th>
              <th>Intentos</th>
            </tr>
          </thead>
          <tbody>
            {elaboraciones.map((e) => (
              <tr key={e.id}>
                <td>{formatCorteAr(e.occurredAt)}</td>
                <td>{e.branchCode}</td>
                <td>
                  {e.productionNumber ?? 'Sin número'}
                  {e.reason === 'PRODUCTION_CANCEL' ? ' (anulación)' : ''}
                </td>
                <td>{e.motivo ?? ''}</td>
                <td>{e.intentos}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      <h2>Lo último que llegó</h2>
      {ultimos.length === 0 ? (
        <p className="ayuda" data-prueba="nada-llego">
          Todavía no llegó ninguna venta. Mientras la conexión del lado de Ventas no esté activada,
          esta pantalla queda vacía y eso es lo esperable.
        </p>
      ) : (
        <table data-prueba="ultimas-ventas">
          <thead>
            <tr>
              <th>Cuándo se vendió</th>
              <th>Sucursal</th>
              <th>Artículo</th>
              <th>Cantidad</th>
              <th>Estado</th>
              <th>Motivo</th>
            </tr>
          </thead>
          <tbody>
            {ultimos.map((e) => (
              <tr key={e.id} data-estado={e.estado}>
                <td>{formatCorteAr(e.occurredAt)}</td>
                <td>{e.branch?.name ?? e.branchCode}</td>
                <td>
                  {e.product
                    ? `${e.product.internalCode} · ${e.product.normalizedName}`
                    : `PLU ${e.pluRecibido}`}
                </td>
                <td>
                  {e.direction === 'OUT' ? '−' : '+'}
                  {e.quantity.toString()} {e.unit}
                </td>
                <td>{ESTADOS[e.estado] ?? e.estado}</td>
                <td>{e.motivo ?? ''}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </main>
  );
}
