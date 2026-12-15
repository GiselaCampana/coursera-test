import type { Metadata } from 'next';
import Link from 'next/link';
import { requireUserOrRedirect, hasPermission } from '@/lib/auth/session';
import { PERMISSIONS } from '@/lib/auth/permissions';
import { prisma } from '@/lib/db';
import { formatDateTimeAr } from '@/lib/datetime';
import { Pedir } from './Pedir';

export const metadata: Metadata = { title: 'Pedir un recuento' };
export const dynamic = 'force-dynamic';

/**
 * **Pedir una auditoría.** Sólo los propietarios.
 *
 * Acá sí se ve el estado de lo pedido —quién, cuándo, cuánto lleva contado—
 * porque es de quien pide. Lo que NO se ve todavía es el resultado: aceptar,
 * clasificar la diferencia y aprobar el ajuste son de la entrega siguiente,
 * junto con las tolerancias. Mostrar la diferencia acá sin tolerancias detrás
 * sería invitar a tratar cualquier desvío como una merma, que es exactamente lo
 * que Gisela pidió no hacer.
 */
export default async function PaginaPedirAuditoria() {
  const user = await requireUserOrRedirect();

  if (!hasPermission(user, PERMISSIONS.STOCKERP_RECUENTO_SOLICITAR)) {
    return (
      <main className="contenido">
        <h1>Pedir un recuento</h1>
        <p className="mensaje mensaje-error" data-prueba="sin-permiso">
          Pedir auditorías de existencias es de los propietarios. El permiso
          «stockerp.recuento.solicitar» se asigna desde Configuración → Roles.
        </p>
      </main>
    );
  }

  const [sucursales, articulos, familias, personas, pedidas] = await Promise.all([
    prisma.branch.findMany({ orderBy: { name: 'asc' }, select: { id: true, name: true } }),
    prisma.product.findMany({
      where: { active: true, stockConfig: { status: 'APROBADA' } },
      orderBy: { normalizedName: 'asc' },
      select: {
        id: true,
        internalCode: true,
        normalizedName: true,
        category: true,
        family: { select: { name: true } },
      },
    }),
    prisma.productFamily.findMany({ orderBy: { name: 'asc' }, select: { id: true, name: true } }),
    prisma.user.findMany({
      where: { active: true },
      orderBy: { name: 'asc' },
      select: { id: true, name: true, branchId: true },
    }),
    prisma.stockAuditRequest.findMany({
      orderBy: { createdAt: 'desc' },
      take: 20,
      include: {
        branch: { select: { name: true } },
        assignedTo: { select: { name: true } },
        items: { select: { productId: true } },
        session: { select: { countLines: { select: { productId: true } } } },
      },
    }),
  ]);

  const rubros = [...new Set(articulos.map((a) => a.category).filter((c): c is string => !!c))];

  return (
    <main className="contenido">
      <p className="chico">
        <Link href="/stock-erp/auditorias">← Recuentos</Link>
      </p>
      <h1>Pedir un recuento</h1>
      <p className="medio">
        El recuento es ciego: quien cuenta ve el artículo y un campo vacío, nunca lo que el libro
        dice que tendría que haber.
      </p>

      <Pedir
        sucursales={sucursales}
        articulos={articulos.map((a) => ({
          id: a.id,
          plu: a.internalCode,
          nombre: a.normalizedName,
          rubro: a.category,
          familia: a.family?.name ?? null,
        }))}
        rubros={rubros}
        familias={familias.map((f) => ({ id: f.id, nombre: f.name }))}
        personas={personas.map((p) => ({ id: p.id, nombre: p.name, sucursal: p.branchId }))}
      />

      <h2>Últimos pedidos</h2>
      {pedidas.length === 0 ? (
        <p className="mensaje" data-prueba="sin-pedidos">
          Todavía no pediste ninguno.
        </p>
      ) : (
        <ul className="lista" data-prueba="pedidas">
          {pedidas.map((a) => {
            const contadas = new Set(a.session?.countLines.map((l) => l.productId) ?? []);
            const contados = a.items.filter((i) => contadas.has(i.productId)).length;
            return (
              <li key={a.id}>
                <div className="fila-dato">
                  <div className="fila-dato-cabecera">
                    <span className="fila-dato-titulo">{a.branch.name}</span>
                    <span className="etiqueta-estado estado-neutro">{a.status}</span>
                  </div>
                  <div className="fila-dato-meta">
                    <span>
                      {contados} de {a.items.length} contados
                    </span>
                    <span>{a.assignedTo?.name ?? 'El turno'}</span>
                    <span>{formatDateTimeAr(a.scheduledFor)}</span>
                  </div>
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </main>
  );
}
