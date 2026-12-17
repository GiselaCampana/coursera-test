import type { Metadata } from 'next';
import Link from 'next/link';
import { requireUserOrRedirect, hasPermission } from '@/lib/auth/session';
import { PERMISSIONS } from '@/lib/auth/permissions';
import { auditoriasParaResolver } from '@/lib/services/stock-erp-auditoria-resolucion';
import { formatDateTimeAr } from '@/lib/datetime';
import { EnPreparacion } from '../EnPreparacion';

export const metadata: Metadata = { title: 'Diferencias' };
export const dynamic = 'force-dynamic';

/**
 * **Las auditorías enviadas, esperando una decisión.** Pantalla de propietarios.
 *
 * Lo que ordena esta lista no es la fecha sino el trabajo que queda: cuántas
 * líneas están sin resolver y cuántas se pasaron de la tolerancia. Una auditoría
 * donde todo dio bien no necesita que nadie la abra.
 */
export default async function PaginaDiferencias() {
  const user = await requireUserOrRedirect();

  if (!hasPermission(user, PERMISSIONS.STOCKERP_RECUENTO_RESOLVER)) {
    return (
      <main className="contenido">
        <h1>Diferencias</h1>
        <p className="mensaje mensaje-error" data-prueba="sin-permiso">
          Resolver las diferencias de una auditoría lo deciden los propietarios. El permiso
          «stockerp.recuento.resolver» se asigna desde Configuración → Roles.
        </p>
      </main>
    );
  }

  const auditorias = await auditoriasParaResolver(user);

  return (
    <main className="contenido">
      <EnPreparacion />
      <h1>Diferencias</h1>
      <p className="medio">
        Los recuentos que llegaron. Enviarlos no cambió ningún saldo: lo que pasa con cada
        diferencia se decide acá.
      </p>

      {auditorias.length === 0 ? (
        <p className="mensaje" data-prueba="sin-enviadas">
          No hay auditorías enviadas todavía. Cuando un colaborador termine de contar lo que se le
          pidió, aparece acá.
        </p>
      ) : (
        <ul className="lista" data-prueba="lista-enviadas">
          {auditorias.map((a) => (
            <li key={a.id}>
              <Link
                href={`/stock-erp/diferencias/${a.id}`}
                className="fila-dato"
                data-prueba="auditoria-enviada"
              >
                <div className="fila-dato-cabecera">
                  <span className="fila-dato-titulo">{a.sucursal}</span>
                  <span
                    className={`etiqueta-estado ${
                      a.fueraDeTolerancia > 0
                        ? 'estado-error'
                        : a.pendientes > 0
                          ? 'estado-aviso'
                          : 'estado-ok'
                    }`}
                  >
                    {a.fueraDeTolerancia > 0
                      ? `${a.fueraDeTolerancia} fuera de tolerancia`
                      : a.pendientes > 0
                        ? `${a.pendientes} sin resolver`
                        : 'Resuelta'}
                  </span>
                </div>
                <div className="fila-dato-meta">
                  <span data-prueba="contados">
                    {a.contados} {a.contados === 1 ? 'artículo contado' : 'artículos contados'}
                  </span>
                  {a.enviadaEl && <span>{formatDateTimeAr(a.enviadaEl)}</span>}
                </div>
              </Link>
            </li>
          ))}
        </ul>
      )}

      <p className="medio">
        <Link href="/stock-erp/alertas">← Alertas</Link>{' '}
        <Link href="/stock-erp/tolerancias">Configurar las tolerancias →</Link>
      </p>
    </main>
  );
}
