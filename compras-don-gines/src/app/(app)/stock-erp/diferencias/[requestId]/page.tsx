import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { requireUserOrRedirect, hasPermission } from '@/lib/auth/session';
import { PERMISSIONS } from '@/lib/auth/permissions';
import { verAuditoriaParaResolver } from '@/lib/services/stock-erp-auditoria-resolucion';
import { CATEGORIAS_DE_MERMA } from '@/lib/services/stock-erp-correcciones';
import { NotFoundError } from '@/lib/errors';
import { formatARS } from '@/lib/money';
import { formatDateTimeAr } from '@/lib/datetime';
import { Resolver } from './Resolver';

export const metadata: Metadata = { title: 'Resolver diferencias' };
export const dynamic = 'force-dynamic';

/**
 * **La auditoría enviada, con todo a la vista.** Pantalla de propietarios.
 *
 * El contraste con `/stock-erp/auditorias/[requestId]` es el punto de la
 * entrega: misma auditoría, misma tabla por abajo, y dos vistas que no se
 * parecen en nada. Allá el que cuenta ve un artículo y un campo vacío; acá
 * están el saldo del libro, lo contado, la diferencia, la tolerancia y lo que
 * esa diferencia vale.
 */
export default async function PaginaResolver({
  params,
}: {
  params: Promise<{ requestId: string }>;
}) {
  const { requestId } = await params;
  const user = await requireUserOrRedirect();

  if (!hasPermission(user, PERMISSIONS.STOCKERP_RECUENTO_RESOLVER)) {
    return (
      <main className="contenido">
        <h1>Diferencias</h1>
        <p className="mensaje mensaje-error" data-prueba="sin-permiso">
          Resolver las diferencias de una auditoría lo deciden los propietarios. El permiso
          «stockerp.recuento.resolver» se asigna desde Configuración → Roles.
        </p>
      </main>
    );
  }

  let auditoria;
  try {
    auditoria = await verAuditoriaParaResolver(user, requestId);
  } catch (e) {
    if (e instanceof NotFoundError) notFound();
    throw e;
  }

  const conDiferencia = auditoria.lineas.filter((l) => l.diferencia !== '0');
  const pesosAlCosto = auditoria.lineas
    .filter((l) => l.valorAlCosto !== null && l.diferencia.startsWith('-'))
    .reduce((t, l) => t + Number(l.valorAlCosto), 0);

  return (
    <main className="contenido">
      <h1>{auditoria.sucursal}</h1>
      <p className="medio">
        Contada por {auditoria.lineas[0]?.contadoPor ?? 'el turno'} ·{' '}
        {auditoria.enviadaEl ? `Enviada el ${formatDateTimeAr(auditoria.enviadaEl)}` : 'Sin enviar'}
      </p>

      <div className="resumen" data-prueba="resumen">
        <p>
          {auditoria.contados} de {auditoria.pedidos} artículos contados ·{' '}
          <span data-prueba="con-diferencia">{conDiferencia.length} con diferencia</span> ·{' '}
          <span data-prueba="pendientes">{auditoria.pendientes} sin resolver</span>
        </p>
        {pesosAlCosto < 0 && (
          <p data-prueba="faltante-valorizado">
            Lo que falta, al costo: {formatARS(Math.abs(pesosAlCosto).toFixed(2))}
          </p>
        )}
      </div>

      {auditoria.nota && <p className="medio">Nota del pedido: «{auditoria.nota}»</p>}

      <Resolver
        requestId={auditoria.id}
        branchId={auditoria.branchId}
        puedeAjustar={hasPermission(user, PERMISSIONS.STOCKERP_AJUSTE)}
        causas={CATEGORIAS_DE_MERMA.map((c) => ({ valor: c.valor, etiqueta: c.etiqueta }))}
        lineas={auditoria.lineas.map((l) => ({
          lineaId: l.lineaId,
          productId: l.productId,
          plu: l.plu,
          articulo: l.articulo,
          unidad: l.unidad === 'KG' ? 'kg' : 'u',
          esperado: l.esperado,
          contado: l.contado,
          diferencia: l.diferencia,
          diferenciaPct: l.diferenciaPct,
          clase: l.clase,
          margen: l.margen,
          toleranciaAlcance: l.toleranciaAlcance,
          valorAlCosto: l.valorAlCosto ? formatARS(l.valorAlCosto.replace('-', '')) : null,
          valorDeVenta: l.valorDeVenta ? formatARS(l.valorDeVenta.replace('-', '')) : null,
          contadoPor: l.contadoPor,
          observaciones: l.observaciones,
          resuelta: l.resolucion
            ? {
                decision: l.resolucion.decision,
                causa: l.resolucion.causa,
                nota: l.resolucion.nota,
                quien: l.resolucion.decidioPor,
              }
            : null,
        }))}
      />

      <p className="medio">
        <Link href="/stock-erp/diferencias">← Volver a las auditorías enviadas</Link>
      </p>
    </main>
  );
}
