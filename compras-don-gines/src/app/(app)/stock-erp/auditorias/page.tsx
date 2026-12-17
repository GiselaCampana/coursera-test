import type { Metadata } from 'next';
import Link from 'next/link';
import { requireUserOrRedirect, hasPermission } from '@/lib/auth/session';
import { PERMISSIONS } from '@/lib/auth/permissions';
import { misAuditorias } from '@/lib/services/stock-erp-auditoria';
import { formatDateTimeAr } from '@/lib/datetime';
import { EnPreparacion } from '../EnPreparacion';

export const metadata: Metadata = { title: 'Recuentos' };
export const dynamic = 'force-dynamic';

/**
 * **Lo que me pidieron contar.**
 *
 * La pantalla del que cuenta. No hay botón de «abrir un recuento» y no es un
 * olvido: el empleado no elige qué contar ni cuándo. Si eligiera, podría contar
 * justo lo que sabe que está bien, y la auditoría no diría nada.
 *
 * Tampoco hay ningún número del libro acá: ni saldo, ni diferencias de la vez
 * pasada, ni cuántas diferencias hubo. Lo único que se muestra es el avance
 * —cuántos artículos de la lista ya tienen cantidad— que es información sobre
 * el trabajo de la persona, no sobre las existencias.
 */
export default async function PaginaAuditorias() {
  const user = await requireUserOrRedirect();

  if (!hasPermission(user, PERMISSIONS.STOCKERP_RECUENTO_CONTAR)) {
    return (
      <main className="contenido">
        <h1>Recuentos</h1>
        <p className="mensaje mensaje-error" data-prueba="sin-permiso">
          Tu usuario no tiene asignados recuentos. El permiso «stockerp.recuento.contar» se pide
          desde Configuración → Roles.
        </p>
      </main>
    );
  }

  const auditorias = await misAuditorias(user);

  return (
    <main className="contenido">
      <EnPreparacion />
      <h1>Recuentos</h1>
      <p className="medio">
        {user.scopeAllBranches
          ? 'Los recuentos pedidos, de todas las sucursales.'
          : `Lo que te pidieron contar en ${user.branchName ?? 'tu sucursal'}.`}
      </p>

      {auditorias.length === 0 ? (
        <p className="mensaje" data-prueba="sin-auditorias">
          No tenés ningún recuento pendiente. Cuando te pidan uno, te aparece acá.
        </p>
      ) : (
        <ul className="lista" data-prueba="lista-auditorias">
          {auditorias.map((a) => (
            <li key={a.id}>
              <Link
                href={`/stock-erp/auditorias/${a.id}`}
                className="fila-dato"
                data-prueba="auditoria"
              >
                <div className="fila-dato-cabecera">
                  <span className="fila-dato-titulo">{a.sucursal}</span>
                  <span
                    className={`etiqueta-estado ${a.estado === 'EN_CURSO' ? 'estado-aviso' : 'estado-neutro'}`}
                  >
                    {a.estado === 'EN_CURSO' ? 'Empezado' : 'Para hacer'}
                  </span>
                </div>
                <div className="fila-dato-meta">
                  <span data-prueba="avance">
                    {a.contados} de {a.total} {a.total === 1 ? 'artículo' : 'artículos'}
                  </span>
                  <span>{formatDateTimeAr(a.programadaPara)}</span>
                  {a.venceEl && <span>Hasta {formatDateTimeAr(a.venceEl)}</span>}
                </div>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </main>
  );
}
