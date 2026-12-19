import type { Metadata } from "next";
import Link from "next/link";
import { requireUserOrRedirect, hasPermission } from "@/lib/auth/session";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { exigirPerfilAdministrativo } from "@/lib/auth/perfiles";
import { getDashboard } from "@/lib/services/reports";
import { formatARS } from "@/lib/money";

export const metadata: Metadata = { title: "Compras" };
export const dynamic = "force-dynamic";

/**
 * **El área de Compras, con sus tres trabajos arriba.**
 *
 * Las tres cosas que hay que poder hacer desde acá son cargar una factura,
 * revisar costos y consultar vencimientos. Ninguna es nueva: las pantallas ya
 * existían y están probadas. Lo que faltaba era el lugar donde se eligen, con
 * el número al lado para saber cuál mirar primero.
 *
 * Por eso esta pantalla no reimplementa nada ni consulta la base por su cuenta:
 * usa el mismo `getDashboard` que el inicio, así los números de las dos
 * pantallas no pueden discrepar. Si mañana cambia cómo se cuenta un vencido,
 * cambia en un solo lugar.
 *
 * Cada enlace se muestra según el permiso que su pantalla de destino exige, con
 * el mismo `hasPermission` que ya usaban el inicio y la navegación. No se
 * inventa ningún permiso nuevo y no se cambia ninguno existente: quien hoy ve
 * pagos los sigue viendo, quien no, sigue sin verlos, y la pantalla de destino
 * vuelve a exigirlo en el servidor igual que antes.
 */
export default async function PaginaAreaCompras() {
  const user = await requireUserOrRedirect();
  exigirPerfilAdministrativo(user);
  const data = await getDashboard(user);

  const puedeCargar = hasPermission(user, PERMISSIONS.COMPROBANTES_CARGAR);
  const puedeVerPagos = hasPermission(user, PERMISSIONS.PAGOS_VER);
  const puedeVerPrecios = hasPermission(user, PERMISSIONS.PRECIOS_VER);
  const puedeVerReportes = hasPermission(user, PERMISSIONS.REPORTES_VER);
  const puedeVerComprobantes = hasPermission(
    user,
    PERMISSIONS.COMPROBANTES_VER,
  );
  const puedeVincular = hasPermission(user, PERMISSIONS.PRODUCTOS_GESTIONAR);

  const vencimientos = data.vencidos.cantidad + data.venceHoy.cantidad;

  return (
    <>
      <p className="chico">
        <Link href="/admin">Admin</Link> › Compras
      </p>
      <h1>Compras</h1>
      <p className="medio">
        {user.scopeAllBranches
          ? "Estás viendo las tres sucursales."
          : `Sucursal ${user.branchName ?? "sin asignar"}.`}
      </p>

      {/* Los tres trabajos. El primero es el que más se usa, así que va primero
          y además repetido abajo como botón ancho, que en el teléfono es lo que
          queda bajo el pulgar. */}
      <ul className="lista">
        {puedeCargar ? (
          <li>
            <Link href="/nueva-compra" className="fila-dato">
              <div className="fila-dato-cabecera">
                <span className="fila-dato-titulo">Cargar una factura</span>
              </div>
              <div className="fila-dato-meta">
                <span>
                  Sacale una foto al comprobante y revisá lo que se leyó.
                </span>
              </div>
            </Link>
          </li>
        ) : null}

        {puedeVerPrecios || puedeVerReportes ? (
          <li>
            <Link
              href={puedeVerPrecios ? "/precios" : "/compras"}
              className="fila-dato"
            >
              <div className="fila-dato-cabecera">
                <span className="fila-dato-titulo">Revisar costos</span>
                {data.productosConAumento > 0 && puedeVerPrecios ? (
                  <span className="fila-dato-importe negativo">
                    {data.productosConAumento} con aumento
                  </span>
                ) : null}
              </div>
              <div className="fila-dato-meta">
                <span>
                  Costo por artículo, variaciones y precios sugeridos.
                </span>
                <span>
                  Comprado este mes {formatARS(data.comprasDelMes.importe)}
                </span>
              </div>
            </Link>
          </li>
        ) : null}

        {puedeVerPagos ? (
          <li>
            <Link href="/pagos" className="fila-dato">
              <div className="fila-dato-cabecera">
                <span className="fila-dato-titulo">Consultar vencimientos</span>
                {vencimientos > 0 ? (
                  <span className="fila-dato-importe negativo">
                    {vencimientos}
                  </span>
                ) : null}
              </div>
              <div className="fila-dato-meta">
                <span>
                  Vencidos {data.vencidos.cantidad} ·{" "}
                  {formatARS(data.vencidos.importe)}
                </span>
                <span>
                  Vence hoy {data.venceHoy.cantidad} ·{" "}
                  {formatARS(data.venceHoy.importe)}
                </span>
                <span>
                  Próximos 7 días {data.proximosSieteDias.cantidad} ·{" "}
                  {formatARS(data.proximosSieteDias.importe)}
                </span>
              </div>
            </Link>
          </li>
        ) : null}

        {puedeVerComprobantes ? (
          <li>
            <Link
              href="/comprobantes?estado=REQUIERE_REVISION"
              className="fila-dato"
            >
              <div className="fila-dato-cabecera">
                <span className="fila-dato-titulo">Comprobantes a revisar</span>
                {data.pendientesDeRevision > 0 ? (
                  <span className="fila-dato-importe negativo">
                    {data.pendientesDeRevision}
                  </span>
                ) : null}
              </div>
              <div className="fila-dato-meta">
                <span>
                  {data.pendientesDeRevision === 0
                    ? "No hay nada esperando revisión."
                    : "Los que no cerraron solos y esperan que alguien los mire."}
                </span>
              </div>
            </Link>
          </li>
        ) : null}

        {/* 18/12/2026: el vínculo con el maestro de Caja, sin el que ningún costo viaja. */}
        {puedeVincular ? (
          <li>
            <Link
              href="/admin/compras/vinculos"
              className="fila-dato"
              data-prueba="enlace-vinculos"
            >
              <div className="fila-dato-cabecera">
                <span className="fila-dato-titulo">Vincular con Caja</span>
              </div>
              <div className="fila-dato-meta">
                <span>
                  Atar cada artículo a su artículo de Caja para que su costo
                  llegue.
                </span>
              </div>
            </Link>
          </li>
        ) : null}
      </ul>

      {puedeCargar ? (
        <Link href="/nueva-compra" className="boton boton-bloque">
          Cargar una factura
        </Link>
      ) : null}

      {/* Si la lectura falla, el camino no es abandonar la factura: es cargarla a
          mano. Decirlo acá y no sólo en la pantalla de carga, porque es donde
          alguien va a volver cuando la foto no salga. */}
      <div className="card">
        <div className="card-titulo">
          <h2>Si la lectura de la foto falla</h2>
        </div>
        <p className="mb-chico">
          La factura se carga igual: en la pantalla de carga se puede escribir
          todo a mano, y los importes se pueden corregir renglón por renglón
          antes de confirmar. Un comprobante no queda confirmado mientras le
          falte un importe, aunque el total cierre.
        </p>
        {hasPermission(user, PERMISSIONS.COMPROBANTES_CARGAR) ? (
          <p className="mb0 chico">
            Para saber <em>por qué</em> una foto se lee mal sin guardar nada,
            está <Link href="/diagnostico">Diagnóstico de lectura</Link>.
          </p>
        ) : null}
      </div>
    </>
  );
}
