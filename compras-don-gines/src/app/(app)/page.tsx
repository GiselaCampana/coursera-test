import type { Metadata } from 'next';
import Link from 'next/link';
import { requireUserOrRedirect, hasPermission } from '@/lib/auth/session';
import { PERMISSIONS } from '@/lib/auth/permissions';
import { getDashboard } from '@/lib/services/reports';
import { cuantasAlertasPendientes } from '@/lib/services/stock-erp-auditoria-alertas';
import { incumplimientos } from '@/lib/services/stock-erp-auditoria-gerencia';
import { formatARS, formatQty } from '@/lib/money';
import { formatDateAr } from '@/lib/datetime';
import { EtiquetaComprobante, EtiquetaControl } from '@/components/Estado';
import { esPerfilAdministrativo } from '@/lib/auth/perfiles';
import { InicioOperativo } from './InicioOperativo';

export const metadata: Metadata = { title: 'Inicio' };
export const dynamic = 'force-dynamic';

export default async function PaginaInicio() {
  const user = await requireUserOrRedirect();

  /*
   * Dos inicios, no uno con partes escondidas.
   *
   * Quien no tiene ningún permiso económico ni administrativo ve la pantalla de
   * trabajo: la foto primero, lo que dejó a medias, lo que tiene para recibir.
   * No se le arma el tablero y después se le tapan los números: el tablero ni
   * siquiera se consulta, así que tampoco viaja al teléfono.
   */
  if (!esPerfilAdministrativo(user)) {
    return <InicioOperativo user={user} />;
  }

  const data = await getDashboard(user);
  /*
   * Las alertas de auditoría arriba de todo, y en rojo cuando hay.
   *
   * Van acá y no en una pantalla aparte a la que haya que acordarse de entrar:
   * una alerta que exige que alguien se acuerde de mirarla es lo mismo que no
   * tener alerta. El push es el otro camino, y puede no llegar.
   */
  const alertasDeStock = await cuantasAlertasPendientes(user);
  /*
   * Y lo que no se cumplió. Va al lado de las alertas porque es la otra mitad
   * de la misma pregunta: una diferencia que apareció se ve en las alertas;
   * una auditoría que nadie hizo no aparece en ningún lado si no se la cuenta.
   */
  const sinRevisar = (await incumplimientos(user, { soloPendientes: true })).length;

  return (
    <>
      <h1>Hola, {user.name.split(' ')[0]}</h1>
      <p className="medio">
        {user.scopeAllBranches
          ? 'Estás viendo las tres sucursales.'
          : `Sucursal ${user.branchName ?? 'sin asignar'}.`}
      </p>

      {/* El atajo a las áreas. Desde el teléfono, entrar a Compras son dos
          toques desde acá; por el menú "Más" serían tres. */}
      <p className="mb">
        <Link href="/admin" className="boton boton-secundario">
          Admin: Compras, Stock y Ventas
        </Link>
      </p>

      <div className="indicadores">
        {alertasDeStock > 0 && (
          <Link href="/stock-erp/alertas" className="indicador atencion" data-prueba="alertas-stock">
            <div className="indicador-etiqueta">Diferencias de stock</div>
            <div className="indicador-valor">{alertasDeStock}</div>
            <div className="indicador-detalle">
              {alertasDeStock === 1 ? 'alerta sin resolver' : 'alertas sin resolver'}
            </div>
          </Link>
        )}

        {sinRevisar > 0 && (
          <Link
            href="/stock-erp/cumplimiento"
            className="indicador atencion"
            data-prueba="incumplimientos"
          >
            <div className="indicador-etiqueta">Auditorías</div>
            <div className="indicador-valor">{sinRevisar}</div>
            <div className="indicador-detalle">
              {sinRevisar === 1 ? 'incumplimiento' : 'incumplimientos'}
            </div>
          </Link>
        )}

        <Link href="/comprobantes?estado=REQUIERE_REVISION" className="indicador atencion">
          <div className="indicador-etiqueta">A revisar</div>
          <div className="indicador-valor">{data.pendientesDeRevision}</div>
          <div className="indicador-detalle">comprobantes pendientes</div>
        </Link>

        <Link href="/pagos" className={`indicador ${data.venceHoy.cantidad > 0 ? 'atencion' : ''}`}>
          <div className="indicador-etiqueta">Vence hoy</div>
          <div className="indicador-valor">{data.venceHoy.cantidad}</div>
          <div className="indicador-detalle">{formatARS(data.venceHoy.importe)}</div>
        </Link>

        <Link
          href="/pagos"
          className={`indicador ${data.vencidos.cantidad > 0 ? 'urgente' : ''}`}
        >
          <div className="indicador-etiqueta">Vencidos</div>
          <div className="indicador-valor">{data.vencidos.cantidad}</div>
          <div className="indicador-detalle">{formatARS(data.vencidos.importe)}</div>
        </Link>

        <Link href="/pagos" className="indicador">
          <div className="indicador-etiqueta">Próximos 7 días</div>
          <div className="indicador-valor">{data.proximosSieteDias.cantidad}</div>
          <div className="indicador-detalle">{formatARS(data.proximosSieteDias.importe)}</div>
        </Link>
      </div>

      <div className="card">
        <div className="card-titulo">
          <h2>Compras del mes</h2>
          <Link href="/compras" className="chico">
            Ver detalle
          </Link>
        </div>
        <dl style={{ margin: 0 }}>
          <div className="dato destacado">
            <dt>Total comprado</dt>
            <dd>{formatARS(data.comprasDelMes.importe)}</dd>
          </div>
          <div className="dato">
            <dt>Comprobantes</dt>
            <dd>{data.comprasDelMes.comprobantes}</dd>
          </div>
          <div className="dato">
            <dt>Kilos</dt>
            <dd>{formatQty(data.comprasDelMes.kilos, 2)} kg</dd>
          </div>
          {hasPermission(user, PERMISSIONS.PRECIOS_VER) ? (
            <div className="dato">
              <dt>Productos con aumento</dt>
              <dd>
                {data.productosConAumento > 0 ? (
                  <Link href="/precios" className="negativo">
                    {data.productosConAumento}
                  </Link>
                ) : (
                  '0'
                )}
              </dd>
            </div>
          ) : null}
        </dl>
      </div>

      <div className="card">
        <div className="card-titulo">
          <h2>Últimas facturas cargadas</h2>
          <Link href="/comprobantes" className="chico">
            Ver todas
          </Link>
        </div>

        {data.ultimosComprobantes.length === 0 ? (
          <div className="vacio">
            <div className="vacio-titulo">Todavía no hay comprobantes</div>
            <p className="mb0">Sacale una foto a la primera factura para empezar.</p>
            {hasPermission(user, PERMISSIONS.COMPROBANTES_CARGAR) ? (
              <Link href="/nueva-compra" className="boton mt">
                Cargar un comprobante
              </Link>
            ) : null}
          </div>
        ) : (
          <ul className="lista">
            {data.ultimosComprobantes.map((doc) => (
              <li key={doc.id}>
                <Link href={`/comprobantes/${doc.id}`} className="fila-dato">
                  <div className="fila-dato-cabecera">
                    <span className="fila-dato-titulo">
                      {doc.supplierName ?? 'Proveedor sin identificar'}
                    </span>
                    <span className="fila-dato-importe">
                      {doc.total ? formatARS(doc.total) : '—'}
                    </span>
                  </div>
                  <div className="fila-dato-meta">
                    <span>{doc.fullNumber}</span>
                    <span>{formatDateAr(doc.issueDate)}</span>
                    <span>{doc.branchName}</span>
                    <span>
                      {doc.itemCount} artículo{doc.itemCount === 1 ? '' : 's'}
                    </span>
                  </div>
                  <div className="fila-dato-meta mt">
                    <EtiquetaComprobante estado={doc.status} />
                    <EtiquetaControl estado={doc.checkState} />
                  </div>
                </Link>
              </li>
            ))}
          </ul>
        )}
      </div>

      {hasPermission(user, PERMISSIONS.COMPROBANTES_CARGAR) ? (
        <Link href="/nueva-compra" className="boton boton-bloque">
          Cargar un comprobante
        </Link>
      ) : null}
    </>
  );
}
