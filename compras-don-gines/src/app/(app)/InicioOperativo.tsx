import Link from 'next/link';
import { PERMISSIONS } from '@/lib/auth/permissions';
import { hasAnyPermission, hasPermission, branchScopeFilter, type AuthUser } from '@/lib/auth/session';
import { prisma } from '@/lib/db';
import { formatDateAr } from '@/lib/datetime';
import { listadoDeRecepciones } from '@/lib/services/stock-erp-recepcion';
import { misAuditorias } from '@/lib/services/stock-erp-auditoria';

/**
 * El inicio de quien trabaja en el local.
 *
 * Lo que tiene adelante es lo que está por hacer: sacarle una foto al
 * comprobante que acaba de llegar, terminar algo que dejó a medias, controlar
 * lo que descargaron del camión. En ese orden, porque es el orden en el que
 * pasan las cosas en el mostrador.
 *
 * Lo que NO tiene: vencimientos, deuda con proveedores, compras valorizadas,
 * productos con aumento, marcajes, rentabilidad ni el atajo a Admin. No están
 * escondidos: este usuario no tiene esos permisos y las pantallas los exigen en
 * el servidor. Esta pantalla sólo deja de ofrecer lo que de todos modos no
 * podría abrir.
 *
 * La foto es un botón grande y es el primero. En un teléfono, con una caja de
 * mercadería en la otra mano, la diferencia entre un toque y tres es si la
 * factura se carga o queda para después.
 */
export async function InicioOperativo({ user }: { user: AuthUser }) {
  const puedeCargar = hasPermission(user, PERMISSIONS.COMPROBANTES_CARGAR);
  /*
   * Cualquiera de los dos permisos abre la bandeja de recepciones.
   *
   * Acá decía sólo `stockerp.ver`, y eso dejó de alcanzar cuando el perfil
   * operativo pasó a tener `stockerp.recepcion.ver` en su lugar: el indicador
   * «Para recibir» desaparecía justo para la gente que recibe la mercadería.
   */
  const puedeRecibir = hasAnyPermission(user, [
    PERMISSIONS.STOCKERP_RECEPCION_VER,
    PERMISSIONS.STOCKERP_VER,
  ]);
  const puedeContar = hasPermission(user, PERMISSIONS.STOCKERP_RECUENTO_CONTAR);

  const [sinTerminar, aRevisar, recepciones, auditorias] = await Promise.all([
    prisma.document.findMany({
      where: { ...branchScopeFilter(user), status: 'BORRADOR' },
      orderBy: { updatedAt: 'desc' },
      take: 5,
      select: { id: true, fullNumber: true, updatedAt: true, supplier: { select: { tradeName: true } } },
    }),
    prisma.document.count({
      where: { ...branchScopeFilter(user), status: 'REQUIERE_REVISION' },
    }),
    puedeRecibir
      ? listadoDeRecepciones(user, {}).catch(() => null)
      : Promise.resolve(null),
    puedeContar ? misAuditorias(user).catch(() => []) : Promise.resolve([]),
  ]);

  const pendientesDeRecibir = recepciones?.pendientes?.length ?? 0;
  /*
   * Cuántos recuentos le pidieron. El número es de SU trabajo, no del libro: no
   * dice qué hay que contar ni cuánto tendría que haber.
   */
  const recuentosPedidos = auditorias.length;

  return (
    <>
      <h1>Hola, {user.name.split(' ')[0]}</h1>
      <p className="medio">
        {user.branchName ? `Sucursal ${user.branchName}.` : 'Sin sucursal asignada.'}
      </p>

      {puedeCargar ? (
        <p className="mb">
          <Link href="/nueva-compra" className="boton boton-bloque boton-principal">
            Fotografiar factura o remito
          </Link>
        </p>
      ) : null}

      {puedeCargar ? (
        <p className="ayuda mb">
          Desde el teléfono se abre la cámara. También podés subir una imagen o un PDF, o cargar la
          compra a mano eligiendo el proveedor.
        </p>
      ) : null}

      {sinTerminar.length > 0 ? (
        <div className="card">
          <div className="card-titulo">
            <h2>Cargas sin terminar</h2>
            <Link href="/comprobantes?estado=BORRADOR" className="chico">
              Ver todas
            </Link>
          </div>
          <ul className="lista">
            {sinTerminar.map((doc) => (
              <li key={doc.id}>
                <Link href={`/comprobantes/${doc.id}`} className="fila-dato">
                  <div className="fila-dato-cabecera">
                    <span className="fila-dato-titulo">
                      {doc.supplier?.tradeName ?? 'Proveedor sin identificar'}
                    </span>
                    <span className="chico">{formatDateAr(doc.updatedAt)}</span>
                  </div>
                  <div className="chico">{doc.fullNumber ?? 'Sin número todavía'}</div>
                </Link>
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      <div className="indicadores">
        <Link
          href="/comprobantes?estado=REQUIERE_REVISION"
          className={`indicador ${aRevisar > 0 ? 'atencion' : ''}`}
        >
          <div className="indicador-etiqueta">A revisar</div>
          <div className="indicador-valor">{aRevisar}</div>
          <div className="indicador-detalle">comprobantes tuyos</div>
        </Link>

        {puedeRecibir ? (
          <Link
            href="/stock-erp/recepciones"
            className={`indicador ${pendientesDeRecibir > 0 ? 'atencion' : ''}`}
          >
            <div className="indicador-etiqueta">Para recibir</div>
            <div className="indicador-valor">{pendientesDeRecibir}</div>
            <div className="indicador-detalle">mercadería por controlar</div>
          </Link>
        ) : null}

        {puedeContar ? (
          <Link
            href="/stock-erp/auditorias"
            className={`indicador ${recuentosPedidos > 0 ? 'atencion' : ''}`}
          >
            <div className="indicador-etiqueta">Para contar</div>
            <div className="indicador-valor">{recuentosPedidos}</div>
            <div className="indicador-detalle">recuentos que te pidieron</div>
          </Link>
        ) : null}
      </div>

      {puedeCargar ? (
        <p className="mb">
          <Link href="/comprobantes" className="boton boton-secundario boton-bloque">
            Ver mis comprobantes
          </Link>
        </p>
      ) : null}
    </>
  );
}
