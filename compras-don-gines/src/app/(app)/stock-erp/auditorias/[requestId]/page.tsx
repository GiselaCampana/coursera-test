import type { Metadata } from 'next';
import Link from 'next/link';
import { requireUserOrRedirect, hasPermission } from '@/lib/auth/session';
import { PERMISSIONS } from '@/lib/auth/permissions';
import { verAuditoriaParaContar } from '@/lib/services/stock-erp-auditoria';
import { formatDateTimeAr } from '@/lib/datetime';
import { Contar } from './Contar';

export const metadata: Metadata = { title: 'Contar' };
export const dynamic = 'force-dynamic';

/**
 * **El recuento ciego.**
 *
 * Esta pantalla recibe `AuditoriaParaContar`, que es un tipo sin saldo esperado
 * y sin diferencia. No hay nada que filtrar acá porque no llega nada que
 * filtrar: el corte lo hace el servicio.
 *
 * Y si alguien escribe la dirección de una auditoría que no es suya, el
 * servicio contesta «no existe». No «no podés»: decir «no podés» ya confirmaría
 * que hay una auditoría con ese identificador, y de qué sucursal.
 */
export default async function PaginaContar({
  params,
}: {
  params: Promise<{ requestId: string }>;
}) {
  const { requestId } = await params;
  const user = await requireUserOrRedirect();

  if (!hasPermission(user, PERMISSIONS.STOCKERP_RECUENTO_CONTAR)) {
    return (
      <main className="contenido">
        <h1>Contar</h1>
        <p className="mensaje mensaje-error" data-prueba="sin-permiso">
          Tu usuario no tiene asignados recuentos.
        </p>
      </main>
    );
  }

  const auditoria = await verAuditoriaParaContar(user, requestId);
  const enviada = auditoria.estado === 'ENVIADA' || auditoria.estado === 'CERRADA';

  return (
    <main className="contenido">
      <p className="chico">
        <Link href="/stock-erp/auditorias">← Recuentos</Link>
      </p>
      <h1>Contar en {auditoria.sucursal}</h1>
      <p className="medio">
        Pedido para {formatDateTimeAr(auditoria.programadaPara)}
        {auditoria.venceEl ? ` · hasta ${formatDateTimeAr(auditoria.venceEl)}` : ''}
      </p>

      {auditoria.nota && (
        <p className="mensaje" data-prueba="nota">
          {auditoria.nota}
        </p>
      )}

      {enviada && (
        <p className="mensaje mensaje-ok" data-prueba="ya-enviada">
          Este recuento ya fue enviado. Quedó registrado tal como lo anotaste.
        </p>
      )}

      <Contar
        requestId={auditoria.id}
        articulos={auditoria.articulos}
        contados={auditoria.contados}
        total={auditoria.total}
        enviada={enviada}
      />
    </main>
  );
}
