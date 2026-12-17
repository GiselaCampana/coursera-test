import type { Metadata } from 'next';
import Link from 'next/link';
import { requireUserOrRedirect, hasAnyPermission } from '@/lib/auth/session';
import { PERMISSION_LABEL } from '@/lib/auth/permissions';
import { AREAS_DE_STOCK, GRUPOS_DE_STOCK } from '@/lib/domain/areas-de-stock';
import { EnPreparacion } from './EnPreparacion';

export const metadata: Metadata = { title: 'Stock ERP' };
export const dynamic = 'force-dynamic';

/**
 * **La puerta de Stock ERP.**
 *
 * Hasta acá el módulo no tenía una: `/stock-erp` daba 404 y a varias pantallas
 * sólo se llegaba escribiendo la dirección. Esta es la lista de todo lo que el
 * módulo hace, agrupada por trabajo y no por orden de construcción.
 *
 * Lo que no se puede abrir **también se muestra**, al final y sin enlace, con
 * el nombre exacto del permiso que falta. Esconderlo haría que quien no ve una
 * pantalla no sepa si no existe, si se rompió o si no tiene permiso, y las tres
 * explicaciones llevan a pedidos distintos. Diciendo cuál es el permiso, el
 * pedido es uno solo y se resuelve en Configuración → Roles.
 */
export default async function Page() {
  const user = await requireUserOrRedirect();

  const abiertas = AREAS_DE_STOCK.filter((a) => hasAnyPermission(user, a.permisos));
  const cerradas = AREAS_DE_STOCK.filter((a) => !hasAnyPermission(user, a.permisos));

  return (
    <main className="contenido">
      <EnPreparacion volver={false} />

      <h1>Stock ERP</h1>

      {abiertas.length === 0 ? (
        <p className="mensaje mensaje-error" data-prueba="sin-permiso">
          Tu usuario todavía no tiene ningún permiso de Stock ERP, así que no hay nada que
          mostrarte acá. Los permisos se piden desde Configuración → Roles.
        </p>
      ) : (
        <p className="medio">Elegí en qué parte del módulo vas a trabajar.</p>
      )}

      {GRUPOS_DE_STOCK.map((grupo) => {
        const delGrupo = abiertas.filter((a) => a.grupo === grupo);
        if (delGrupo.length === 0) return null;

        return (
          <section key={grupo}>
            <h2>{grupo}</h2>
            <ul className="lista">
              {delGrupo.map((a) => (
                <li key={a.ruta}>
                  <Link href={a.ruta} className="fila-dato">
                    <div className="fila-dato-cabecera">
                      <span className="fila-dato-titulo">{a.titulo}</span>
                    </div>
                    <div className="fila-dato-meta">
                      <span>{a.descripcion}</span>
                    </div>
                  </Link>
                </li>
              ))}
            </ul>
          </section>
        );
      })}

      {cerradas.length > 0 && (
        <section data-prueba="areas-sin-permiso">
          <h2>Lo que tu usuario no puede abrir</h2>
          <p className="chico">
            Estas pantallas existen y funcionan; lo que falta es el permiso. Se otorgan desde
            Configuración → Roles, y quedan registrados con autor y fecha.
          </p>
          <ul className="lista">
            {cerradas.map((a) => (
              <li key={a.ruta}>
                <div className="fila-dato">
                  <div className="fila-dato-cabecera">
                    <span className="fila-dato-titulo">{a.titulo}</span>
                    <span className="etiqueta-estado estado-neutro">Sin permiso</span>
                  </div>
                  <div className="fila-dato-meta">
                    <span>
                      {a.descripcion} Falta «{a.permisos[0]}»
                      {PERMISSION_LABEL[a.permisos[0]] ? `: ${PERMISSION_LABEL[a.permisos[0]]}` : ''}
                      .
                    </span>
                  </div>
                </div>
              </li>
            ))}
          </ul>
        </section>
      )}
    </main>
  );
}
