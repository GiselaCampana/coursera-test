import type { Metadata } from 'next';
import Link from 'next/link';
import { requireUserOrRedirect, hasPermission } from '@/lib/auth/session';
import { PERMISSIONS } from '@/lib/auth/permissions';
import { prisma } from '@/lib/db';
import { formatCorteAr } from '@/lib/datetime';
import { estadoDelControl } from '@/lib/services/stock-erp-control';
import { ControlPorArticulo } from './ControlPorArticulo';

export const metadata: Metadata = { title: 'Stock ERP · Control por artículo' };
export const dynamic = 'force-dynamic';

/**
 * Stock progresivo (22/12/2026): se pesan los artículos de a poco, sucursal por sucursal. Lo que
 * todavía no se pesó queda «sin control»: sus ventas y compras se registran y no mueven el libro.
 */
export default async function Page({
  searchParams,
}: {
  searchParams: Promise<{ sucursal?: string; buscar?: string }>;
}) {
  const user = await requireUserOrRedirect();
  if (!hasPermission(user, PERMISSIONS.STOCKERP_APERTURA_PREPARAR)) {
    return (
      <main className="contenido">
        <p className="mensaje mensaje-error">
          Tu usuario no puede pesar artículos. El permiso «stockerp.apertura.preparar» se pide desde
          Configuración → Roles.
        </p>
      </main>
    );
  }
  const { sucursal, buscar } = await searchParams;
  const sucursales = await prisma.branch.findMany({
    where: {
      active: true,
      ...(user.scopeAllBranches ? {} : { id: user.branchId ?? '__ninguna__' }),
    },
    orderBy: { name: 'asc' },
    select: { id: true, name: true },
  });
  const elegida = sucursales.find((s) => s.id === sucursal) ?? sucursales[0];
  const estado = elegida
    ? await estadoDelControl(user, { branchId: elegida.id, buscar, limite: 200 })
    : null;

  return (
    <main className="contenido">
      <p>
        <Link href="/stock-erp">← Todo Stock ERP</Link>
      </p>
      <h1>Control por artículo</h1>
      <p className="ayuda">
        Pesá los artículos de a poco: hoy diez, mañana veinte. Cargá el peso en el momento de pesar,
        porque ese es el corte de cada artículo: lo vendido o recibido antes ya está en el peso, y
        lo posterior mueve el libro. Lo que no se pesó queda <strong>sin control</strong> y no
        bloquea ventas ni compras.
      </p>
      <form method="get" className="fila-de-filtros" data-prueba="control-filtros">
        <label>
          Sucursal{' '}
          <select name="sucursal" defaultValue={elegida?.id}>
            {sucursales.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
          </select>
        </label>{' '}
        <label>
          Buscar <input name="buscar" defaultValue={buscar ?? ''} placeholder="Nombre o PLU" />
        </label>{' '}
        <button type="submit">Ver</button>
      </form>
      {estado && elegida ? (
        <>
          <p data-prueba="control-resumen">
            {elegida.name}: <strong>{estado.resumen.controlados}</strong> con control ·{' '}
            <strong>{estado.resumen.enConteo}</strong> pesados sin confirmar ·{' '}
            <strong>{estado.resumen.sinControl}</strong> sin control
            {estado.inicioDelControl
              ? ` · control iniciado el ${formatCorteAr(new Date(estado.inicioDelControl.desde))}${estado.inicioDelControl.ficticia ? ' (ensayo)' : ''}`
              : ' · todavía sin iniciar'}
          </p>
          <ControlPorArticulo
            branchId={elegida.id}
            filas={estado.filas}
            puedeConfirmar={hasPermission(user, PERMISSIONS.STOCKERP_APERTURA_CONFIRMAR)}
          />
        </>
      ) : (
        <p className="ayuda">No hay sucursales a tu alcance.</p>
      )}
    </main>
  );
}
