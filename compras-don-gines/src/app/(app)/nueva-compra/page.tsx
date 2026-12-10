import type { Metadata } from 'next';
import { redirect } from 'next/navigation';
import { requireUserOrRedirect, hasPermission } from '@/lib/auth/session';
import { PERMISSIONS } from '@/lib/auth/permissions';
import { prisma } from '@/lib/db';
import { arTodayISO } from '@/lib/datetime';
import { env } from '@/lib/env';
import { NuevaCompra } from './NuevaCompra';

export const metadata: Metadata = { title: 'Nueva compra' };
export const dynamic = 'force-dynamic';

/**
 * `?comprobante=<id>` reabre un comprobante que quedó en revisión.
 *
 * Hace falta y no es comodidad: cuando la lectura no alcanza, el comprobante
 * queda guardado en REQUIERE_REVISION con su imagen. Sin esta puerta, cerrar la
 * pestaña lo dejaba varado —existía, tenía la foto, y no había forma de volver
 * a entrar a completarlo—, así que «se puede cargar a mano» habría sido cierto
 * sólo mientras no se recargara la página.
 */
export default async function PaginaNuevaCompra({
  searchParams,
}: {
  searchParams: Promise<{ comprobante?: string }>;
}) {
  const user = await requireUserOrRedirect();
  const { comprobante } = await searchParams;
  if (!hasPermission(user, PERMISSIONS.COMPROBANTES_CARGAR)) redirect('/');

  const [branches, suppliers, products, comprasAnteriores] = await Promise.all([
    prisma.branch.findMany({
      where: {
        active: true,
        ...(user.scopeAllBranches ? {} : { id: user.branchId ?? '__ninguna__' }),
      },
      orderBy: { name: 'asc' },
      select: { id: true, name: true },
    }),
    prisma.supplier.findMany({
      where: { active: true },
      orderBy: { tradeName: 'asc' },
      select: { id: true, tradeName: true, cuit: true },
    }),
    prisma.product.findMany({
      where: { active: true },
      orderBy: { normalizedName: 'asc' },
      select: {
        id: true,
        internalCode: true,
        normalizedName: true,
        purchaseUnit: true,
        defaultSupplierId: true,
        /*
         * Los códigos con que cada proveedor factura este artículo.
         *
         * Van al selector para poder buscarlo escribiendo el código que se ve
         * en el papel: es lo que uno tiene delante cuando está revisando la
         * factura, y muchas veces se recuerda antes que el PLU.
         */
        aliases: {
          select: { supplierId: true, supplierCode: true },
        },
      },
    }),
    prisma.purchaseMovement.groupBy({
      by: ['productId', 'supplierId'],
      where: {
        productId: { not: null },
        supplierId: { not: null },
        document: { status: 'VALIDADO', docType: 'FACTURA' },
        ...(user.scopeAllBranches ? {} : { branchId: user.branchId ?? '__ninguna__' }),
      },
    }),
  ]);

  const proveedoresPorProducto = new Map<string, Set<string>>();
  for (const { productId, supplierId } of comprasAnteriores) {
    if (!productId || !supplierId) continue;
    const proveedores = proveedoresPorProducto.get(productId) ?? new Set<string>();
    proveedores.add(supplierId);
    proveedoresPorProducto.set(productId, proveedores);
  }

  return (
    <NuevaCompra
      sucursales={branches.map((b) => ({ id: b.id, nombre: b.name }))}
      sucursalPorDefecto={user.scopeAllBranches ? (branches[0]?.id ?? '') : (user.branchId ?? '')}
      proveedores={suppliers.map((s) => ({ id: s.id, nombre: s.tradeName, cuit: s.cuit }))}
      productos={products.map((p) => {
        const proveedores = proveedoresPorProducto.get(p.id) ?? new Set<string>();
        if (p.defaultSupplierId) proveedores.add(p.defaultSupplierId);
        for (const alias of p.aliases) {
          if (alias.supplierId) proveedores.add(alias.supplierId);
        }

        return {
          id: p.id,
          codigo: p.internalCode,
          nombre: p.normalizedName,
          unidadCompra: p.purchaseUnit,
          codigosDeProveedor: p.aliases
            .map((a) => a.supplierCode)
            .filter((c): c is string => Boolean(c)),
          proveedorIds: [...proveedores],
        };
      })}
      hoy={arTodayISO()}
      puedeForzar={hasPermission(user, PERMISSIONS.COMPROBANTES_ANULAR)}
      /*
       * Quién decide cuándo y cómo se paga.
       *
       * Es el mismo permiso que hace falta para mover una fecha ya agendada.
       * Tenerlo partido —cualquiera podía fijarla al cargar, sólo
       * Administración podía cambiarla después— era la misma decisión con dos
       * reglas distintas, y la más débil ganaba porque era la primera.
       *
       * La pantalla lo usa para no mostrar campos que el servidor va a
       * rechazar. El freno de verdad está en `confirmDocument`.
       */
      puedeProgramarPagos={hasPermission(user, PERMISSIONS.PAGOS_REPROGRAMAR)}
      maximoIntentos={env.ocrMaxAttempts}
      comprobanteId={comprobante?.trim() || null}
    />
  );
}
