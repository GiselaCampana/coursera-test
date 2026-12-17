import type { Metadata } from 'next';
import Link from 'next/link';
import { requireUserOrRedirect, hasPermission } from '@/lib/auth/session';
import { PERMISSIONS } from '@/lib/auth/permissions';
import { tableroGerencial, incumplimientos } from '@/lib/services/stock-erp-auditoria-gerencia';
import { formatARS } from '@/lib/money';
import { formatDateTimeAr } from '@/lib/datetime';
import { Incumplimientos } from './Incumplimientos';
import { EnPreparacion } from '../EnPreparacion';

export const metadata: Metadata = { title: 'Cumplimiento y pérdidas' };
export const dynamic = 'force-dynamic';

const COMO_SE_LEE: Record<string, string> = {
  AUDITORIA_INCUMPLIDA: 'Auditoría incumplida',
  RECUENTO_FUERA_DE_PLAZO: 'Recuento fuera de plazo',
  DIFERENCIA_RECURRENTE: 'Diferencia recurrente',
};

const MESES = [
  'ene',
  'feb',
  'mar',
  'abr',
  'may',
  'jun',
  'jul',
  'ago',
  'sep',
  'oct',
  'nov',
  'dic',
];

function nombreDelMes(mes: string): string {
  const [a, m] = mes.split('-');
  return `${MESES[Number(m) - 1] ?? m} ${a?.slice(2) ?? ''}`;
}

/**
 * **Cumplimiento, pérdidas y evolución.** Pantalla de propietarios.
 *
 * Qué significa «pérdida» acá, porque la palabra se presta: es lo que **faltó**,
 * valorizado al costo del momento del aviso. Los sobrantes no se restan. Si
 * sobra jamón y falta queso no es que no pasó nada, y restarlos haría que un
 * mes con los dos errores grandes se viera igual que un mes sin ninguno.
 */
export default async function PaginaCumplimiento() {
  const user = await requireUserOrRedirect();

  if (!hasPermission(user, PERMISSIONS.STOCKERP_RECUENTO_RESOLVER)) {
    return (
      <main className="contenido">
        <h1>Cumplimiento y pérdidas</h1>
        <p className="mensaje mensaje-error" data-prueba="sin-permiso">
          Este tablero lo miran los propietarios. El permiso «stockerp.recuento.resolver» se asigna
          desde Configuración → Roles.
        </p>
      </main>
    );
  }

  const [tablero, incidentes] = await Promise.all([
    tableroGerencial(user, { meses: 6 }),
    incumplimientos(user),
  ]);
  const pendientes = incidentes.filter((i) => !i.visto);
  const maximo = Math.max(1, ...tablero.meses.map((m) => Number(m.perdidaAlCosto)));

  return (
    <main className="contenido">
      <EnPreparacion />
      <h1>Cumplimiento y pérdidas</h1>
      <p className="medio">Los últimos seis meses de auditorías de existencias.</p>

      <div className="indicadores">
        <div className="indicador" data-prueba="pedidas">
          <div className="indicador-etiqueta">Auditorías pedidas</div>
          <div className="indicador-valor">{tablero.total.pedidas}</div>
          <div className="indicador-detalle">{tablero.total.enviadas} contadas</div>
        </div>

        <div
          className={`indicador ${tablero.total.incumplidas > 0 ? 'atencion' : ''}`}
          data-prueba="incumplidas"
        >
          <div className="indicador-etiqueta">Incumplidas</div>
          <div className="indicador-valor">{tablero.total.incumplidas}</div>
          <div className="indicador-detalle">vencieron sin contarse</div>
        </div>

        <div className="indicador" data-prueba="cumplimiento">
          <div className="indicador-etiqueta">En plazo</div>
          <div className="indicador-valor">
            {tablero.total.cumplimientoPct === null ? '—' : `${tablero.total.cumplimientoPct} %`}
          </div>
          <div className="indicador-detalle">de las que tenían plazo</div>
        </div>

        <div className="indicador atencion" data-prueba="perdida">
          <div className="indicador-etiqueta">Faltó, al costo</div>
          <div className="indicador-valor">{formatARS(tablero.total.perdidaAlCosto)}</div>
          <div className="indicador-detalle">
            {formatARS(tablero.total.perdidaAVenta)} a precio de venta
          </div>
        </div>
      </div>

      <h2>Mes a mes</h2>
      <ul className="lista" data-prueba="evolucion">
        {tablero.meses.map((m) => (
          <li key={m.mes} className="fila-dato" data-prueba="mes">
            <div className="fila-dato-cabecera">
              <span className="fila-dato-titulo">{nombreDelMes(m.mes)}</span>
              <span className="chico">{formatARS(m.perdidaAlCosto)}</span>
            </div>
            {/* La barra del almacenamiento, reutilizada: la evolución se ve de un vistazo. */}
            <div className="barra-uso barra-uso-grave" aria-hidden="true">
              <span
                style={{ width: `${Math.round((Number(m.perdidaAlCosto) / maximo) * 100)}%` }}
              />
            </div>
            <div className="fila-dato-meta">
              <span>
                {m.pedidas} pedidas · {m.enviadas} contadas
              </span>
              {m.incumplidas > 0 && <span>{m.incumplidas} incumplidas</span>}
              <span>{m.diferencias} diferencias</span>
              {m.cumplimientoPct !== null && <span>{m.cumplimientoPct} % en plazo</span>}
            </div>
          </li>
        ))}
      </ul>

      {tablero.porSucursal.length > 0 && (
        <>
          <h2>Por sucursal</h2>
          <ul className="lista" data-prueba="por-sucursal">
            {tablero.porSucursal.map((s) => (
              <li key={s.sucursal} className="fila-dato">
                <div className="fila-dato-cabecera">
                  <span className="fila-dato-titulo">{s.sucursal}</span>
                  <span className="chico">{formatARS(s.perdidaAlCosto)}</span>
                </div>
                <div className="fila-dato-meta">
                  <span>
                    {s.enviadas} de {s.pedidas} contadas
                  </span>
                  <span>{s.diferencias} diferencias</span>
                </div>
              </li>
            ))}
          </ul>
        </>
      )}

      {tablero.peoresArticulos.length > 0 && (
        <>
          <h2>Los que más se pierden</h2>
          <ul className="lista" data-prueba="peores">
            {tablero.peoresArticulos.map((a) => (
              <li key={a.plu} className="fila-dato">
                <div className="fila-dato-cabecera">
                  <span className="fila-dato-titulo">
                    {a.plu} · {a.articulo}
                  </span>
                  <span className="chico">{formatARS(a.perdidaAlCosto)}</span>
                </div>
                <div className="fila-dato-meta">
                  <span>
                    {a.diferencias} {a.diferencias === 1 ? 'diferencia' : 'diferencias'}
                  </span>
                </div>
              </li>
            ))}
          </ul>
        </>
      )}

      <h2>Lo que no se cumplió</h2>
      {incidentes.length === 0 ? (
        <p className="mensaje" data-prueba="sin-incumplimientos">
          Nada pendiente. Las auditorías pedidas se están contando dentro de su plazo.
        </p>
      ) : (
        <Incumplimientos
          pendientes={pendientes.length}
          lista={incidentes.map((i) => ({
            id: i.id,
            titulo: COMO_SE_LEE[i.tipo] ?? i.tipo,
            detalle: i.detalle,
            sucursal: i.sucursal,
            visto: i.visto,
            cuando: formatDateTimeAr(i.creadoEl),
          }))}
        />
      )}

      <p className="medio">
        <Link href="/stock-erp/programas">← Programas</Link>{' '}
        <Link href="/stock-erp/alertas">Alertas →</Link>{' '}
        <Link href="/stock-erp/diferencias">Diferencias →</Link>
      </p>
    </main>
  );
}
