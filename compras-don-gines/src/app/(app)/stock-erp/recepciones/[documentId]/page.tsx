import type { Metadata } from 'next';
import Link from 'next/link';
import { requireUserOrRedirect, hasAnyPermission, hasPermission } from '@/lib/auth/session';
import { PERMISSIONS } from '@/lib/auth/permissions';
import {
  vistaPreviaDeRecepcion,
  interruptorDeRecepcionesReales,
} from '@/lib/services/stock-erp-recepcion';
import { prisma } from '@/lib/db';
import { arTodayISO, horaArgentinaISO } from '@/lib/datetime';
import { EnPreparacion } from '../../EnPreparacion';
import { Recibir } from './Recibir';

export const metadata: Metadata = { title: 'Stock ERP · Recepción' };
export const dynamic = 'force-dynamic';

/**
 * La vista previa de una recepción, y su confirmación.
 *
 * **Abrir esta pantalla no escribe nada.** Ni una marca de visto, ni un
 * contador, ni una reserva. Dos personas pueden mirarla al mismo tiempo y ven
 * lo mismo, y ninguna de las dos cambió nada por haber mirado.
 *
 * La fecha de recepción no viene cargada con la del comprobante: se propone
 * «ahora», que es lo que suele ser verdad cuando alguien está descargando el
 * camión. La del papel se muestra al lado, como dato, y nunca se copia sola.
 */
export default async function Page({ params }: { params: Promise<{ documentId: string }> }) {
  const { documentId } = await params;
  const user = await requireUserOrRedirect();

  if (!hasAnyPermission(user, [PERMISSIONS.STOCKERP_RECEPCION_VER, PERMISSIONS.STOCKERP_VER])) {
    return (
      <main className="contenido">
        <p className="mensaje mensaje-error">
          Tu usuario no puede ver Stock ERP. El permiso «stockerp.ver» se pide desde Configuración →
          Roles.
        </p>
      </main>
    );
  }

  const previa = await vistaPreviaDeRecepcion(user, { documentId });
  const interruptor = await interruptorDeRecepcionesReales();

  /*
   * Las sucursales a las que se puede mandar lo que entró, sin la de acá.
   *
   * Se consultan en la pantalla y no en la vista previa de la recepción porque
   * no tienen nada que ver con recibir: son para el viaje posterior, que es
   * otro hecho. La lista se arma igual para todos; quién puede usarla lo
   * decide el permiso, y el servicio lo vuelve a exigir.
   */
  const puedeTrasladar = hasPermission(user, PERMISSIONS.STOCKERP_TRASLADO_PREPARAR);
  const sucursalesParaTrasladar = puedeTrasladar
    ? (
        await prisma.branch.findMany({
          where: { id: { not: previa.branchId } },
          orderBy: { name: 'asc' },
          select: { id: true, name: true },
        })
      ).map((b) => ({ id: b.id, nombre: b.name }))
    : [];

  return (
    <main className="contenido">
      <EnPreparacion>
        Recibir una compra suma mercadería al libro; todavía nada la descuenta.
      </EnPreparacion>

      <p className="chico">
        <Link href="/stock-erp/recepciones">← Recepciones</Link>
      </p>
      <h1 style={{ overflowWrap: 'anywhere' }}>
        {previa.proveedor} · {previa.numero}
      </h1>

      <Recibir
        previa={previa}
        puedePreparar={hasPermission(user, PERMISSIONS.STOCKERP_RECEPCION_PREPARAR)}
        puedeConfirmar={hasPermission(user, PERMISSIONS.STOCKERP_RECEPCION_CONFIRMAR)}
        puedeExcepcion={hasPermission(user, PERMISSIONS.STOCKERP_EXCEPCION_HISTORICA)}
        interruptorEncendido={interruptor.encendido}
        /*
         * Se PROPONE «ahora», calculado en el servidor. Nunca la fecha del
         * comprobante: una factura de agosto recibida en septiembre entraría en
         * el mes equivocado, y quien mira el campo ya cargado no lo revisa.
         */
        fechaPropuesta={arTodayISO()}
        horaPropuesta={horaArgentinaISO()}
        puedeTrasladar={puedeTrasladar}
        sucursalesParaTrasladar={sucursalesParaTrasladar}
      />
    </main>
  );
}
