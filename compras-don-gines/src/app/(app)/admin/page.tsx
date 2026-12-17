import type { Metadata } from 'next';
import Link from 'next/link';
import { requireUserOrRedirect, hasAnyPermission } from '@/lib/auth/session';
import { PERMISSIONS } from '@/lib/auth/permissions';
import { exigirPerfilAdministrativo } from '@/lib/auth/perfiles';
import { PERMISOS_QUE_ABREN_STOCK } from '@/lib/domain/areas-de-stock';

export const metadata: Metadata = { title: 'Admin' };

/**
 * **La entrada única de Don Ginés: las áreas.**
 *
 * Don Ginés dejó de ser una sola aplicación de Compras y va a tener tres áreas.
 * Esta pantalla es el único lugar donde se eligen, para que entrar sea siempre
 * el mismo gesto y no haya que recordar en qué dirección vive cada cosa.
 *
 * Las tres aparecen SIEMPRE, incluso las que no se pueden usar todavía, y cada
 * una dice en qué estado está. Esconder la que no está lista parece más limpio
 * y es peor: alguien que vio «Stock» en una reunión y no lo encuentra en la
 * pantalla no concluye «todavía no está», concluye «se rompió» o «no tengo
 * permiso». Decirlo es más barato que explicarlo después.
 *
 * Lo que esta pantalla NO hace es decidir quién entra. Los enlaces se muestran
 * según los permisos de cada uno, pero esconder un enlace no es una defensa:
 * cada pantalla de destino vuelve a exigir su permiso en el servidor. Acá sólo
 * se evita ofrecerle a alguien una puerta que después le van a cerrar.
 */

/** Los permisos con los que el área de Compras tiene algo que ofrecer. */
const PERMISOS_DE_COMPRAS = [
  PERMISSIONS.COMPROBANTES_VER,
  PERMISSIONS.COMPROBANTES_CARGAR,
  PERMISSIONS.PAGOS_VER,
  PERMISSIONS.PRECIOS_VER,
  PERMISSIONS.REPORTES_VER,
] as const;

export default async function PaginaAdmin() {
  const user = await requireUserOrRedirect();
  exigirPerfilAdministrativo(user);

  const puedeCompras = hasAnyPermission(user, [...PERMISOS_DE_COMPRAS]);
  /*
   * Stock YA ESTÁ PUBLICADO, y por eso su tarjeta volvió a ser un enlace.
   *
   * Decía «En homologación» y no llevaba a ningún lado, que era cierto cuando
   * se escribió: el módulo venía con migraciones que aquella entrega no
   * necesitaba y quedó afuera a propósito. Desde que se desplegó, esa tarjeta
   * pasó a ser lo contrario de lo que esta pantalla promete: las quince
   * pantallas del módulo estaban en línea y no había ningún enlace a ninguna,
   * así que a Stock sólo se llegaba escribiendo la dirección a mano.
   *
   * Sigue diciendo «En preparación» porque lo está, y es la misma frase que
   * encabeza cada pantalla del módulo: los saldos suben con las compras y
   * todavía no bajan con las ventas. Eso es una advertencia sobre los números,
   * no una puerta cerrada.
   */
  const puedeStock = hasAnyPermission(user, PERMISOS_QUE_ABREN_STOCK);

  return (
    <>
      <h1>Admin</h1>
      <p className="medio">Las áreas de Don Ginés. Elegí por dónde entrar.</p>

      <ul className="lista">
        <li>
          {puedeCompras ? (
            <Link href="/admin/compras" className="fila-dato">
              <div className="fila-dato-cabecera">
                <span className="fila-dato-titulo">Compras</span>
                <span className="etiqueta-estado estado-ok">En uso</span>
              </div>
              <div className="fila-dato-meta">
                <span>Cargar facturas, revisar costos y consultar vencimientos.</span>
              </div>
            </Link>
          ) : (
            <div className="fila-dato">
              <div className="fila-dato-cabecera">
                <span className="fila-dato-titulo">Compras</span>
                <span className="etiqueta-estado estado-neutro">Sin acceso</span>
              </div>
              <div className="fila-dato-meta">
                <span>Tu rol no tiene ningún permiso de Compras. Pedíselo a un administrador.</span>
              </div>
            </div>
          )}
        </li>

        <li>
          {puedeStock ? (
            <Link href="/stock-erp" className="fila-dato">
              <div className="fila-dato-cabecera">
                <span className="fila-dato-titulo">Stock</span>
                <span className="etiqueta-estado estado-aviso">En preparación</span>
              </div>
              <div className="fila-dato-meta">
                <span>
                  Existencias, recepciones, traslados, correcciones y auditorías. Los saldos
                  todavía no incluyen ventas.
                </span>
              </div>
            </Link>
          ) : (
            <div className="fila-dato">
              <div className="fila-dato-cabecera">
                <span className="fila-dato-titulo">Stock</span>
                <span className="etiqueta-estado estado-neutro">Sin acceso</span>
              </div>
              <div className="fila-dato-meta">
                <span>
                  El módulo está publicado, pero tu rol no tiene ningún permiso de Stock ERP. Se
                  piden desde Configuración → Roles.
                </span>
              </div>
            </div>
          )}
        </li>

        <li>
          <div className="fila-dato">
            <div className="fila-dato-cabecera">
              <span className="fila-dato-titulo">Ventas</span>
              <span className="etiqueta-estado estado-neutro">No disponible</span>
            </div>
            <div className="fila-dato-meta">
              <span>
                El área todavía no existe. Las ventas que hoy ve el sistema son las que
                importa la caja para calcular márgenes, no una venta que se cargue acá.
              </span>
            </div>
          </div>
        </li>
      </ul>
    </>
  );
}
