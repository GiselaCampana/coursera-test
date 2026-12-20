import type { Metadata } from 'next';
import Link from 'next/link';
import { requireUserOrRedirect, hasPermission } from '@/lib/auth/session';
import { PERMISSIONS } from '@/lib/auth/permissions';
import { prisma } from '@/lib/db';
import {
  pendientesDeCaja,
  deficitTeorico,
  interruptorDeMovimientosDeCaja,
} from '@/lib/services/stock-erp-caja';
import { Resolver } from './Resolver';

export const metadata: Metadata = { title: 'Stock ERP · Movimientos de la Caja' };
export const dynamic = 'force-dynamic';

/**
 * **Lo que vendió la Caja sin existencia registrada** (20/12/2026).
 *
 * Ninguna venta se bloquea ni se pierde: si el libro no tiene saldo para
 * descontarla, queda acá pendiente de conciliación, con su déficit teórico.
 * Nada se ajusta solo: lo decide una persona con el permiso de ajuste.
 */
export default async function Page() {
  const user = await requireUserOrRedirect();
  if (!hasPermission(user, PERMISSIONS.STOCKERP_VER)) {
    return (
      <main className="contenido">
        <p className="mensaje mensaje-error">Tu usuario no puede ver Stock ERP.</p>
      </main>
    );
  }
  const [pendientes, interruptor, sucursales, recientes] = await Promise.all([
    pendientesDeCaja(user),
    interruptorDeMovimientosDeCaja(),
    prisma.branch.findMany({ select: { id: true, name: true }, orderBy: { name: 'asc' } }),
    prisma.stockCajaMovimiento.groupBy({ by: ['estado'], _count: { _all: true } }),
  ]);
  const deficits = await Promise.all(
    sucursales.map(async (s) => ({ sucursal: s.name, d: await deficitTeorico(s.id) })),
  );
  const productos = new Map(
    (
      await prisma.product.findMany({
        where: { id: { in: deficits.flatMap((x) => [...x.d.keys()]) } },
        select: { id: true, internalCode: true, normalizedName: true },
      })
    ).map((p) => [p.id, p]),
  );
  const puedeResolver = hasPermission(user, PERMISSIONS.STOCKERP_AJUSTE);
  return (
    <main className="contenido">
      <p className="chico">
        <Link href="/stock-erp">← Stock ERP</Link>
      </p>
      <h1>Movimientos de la Caja</h1>
      <p>
        Interruptor: <strong>{interruptor.encendido ? 'encendido' : 'apagado'}</strong>
        {interruptor.motivo ? ` · ${interruptor.motivo}` : ''}
      </p>
      <p className="chico">
        {recientes.map((r) => `${r.estado}: ${r._count._all}`).join(' · ') || 'Todavía no llegó nada.'}
      </p>

      <h2>Déficit teórico</h2>
      {deficits.every((x) => x.d.size === 0) ? (
        <p>Sin déficit: todo lo vendido tenía saldo registrado.</p>
      ) : (
        <table className="tabla" data-prueba="deficit-teorico">
          <thead>
            <tr>
              <th>Sucursal</th>
              <th>Artículo</th>
              <th>Vendido sin saldo</th>
            </tr>
          </thead>
          <tbody>
            {deficits.flatMap((x) =>
              [...x.d].map(([pid, v]) => (
                <tr key={`${x.sucursal}-${pid}`}>
                  <td>{x.sucursal}</td>
                  <td>
                    {productos.get(pid)?.internalCode} {productos.get(pid)?.normalizedName}
                  </td>
                  <td>{v.pendienteSalida.minus(v.pendienteEntrada).toFixed(3)}</td>
                </tr>
              )),
            )}
          </tbody>
        </table>
      )}

      <h2>Pendientes de conciliación ({pendientes.length})</h2>
      {pendientes.length === 0 && <p>No hay pendientes.</p>}
      <ul className="lista" data-prueba="pendientes-caja">
        {pendientes.map((p) => (
          <li key={p.id}>
            <strong>{p.sucursal}</strong> · {new Date(p.ocurrido).toLocaleString('es-AR')} ·{' '}
            {p.elaboracion ? `Elaboración ${p.elaboracion}` : `Venta ${p.venta ?? '—'}`}
            {p.renglon ? ` · renglón ${p.renglon}` : ''}
            <br />
            {p.lineas.map((l) => `PLU ${l.plu} ${l.direccion === 'OUT' ? '−' : '+'}${l.cantidad} ${l.unidad}`).join(' · ')}
            <br />
            <span className="chico">{p.detalle}</span>
            {puedeResolver && <Resolver id={p.id} />}
          </li>
        ))}
      </ul>
    </main>
  );
}
