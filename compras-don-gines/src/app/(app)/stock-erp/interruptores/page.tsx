import type { Metadata } from 'next';
import { requireUserOrRedirect, hasPermission } from '@/lib/auth/session';
import { PERMISSIONS } from '@/lib/auth/permissions';
import { panelDeInterruptores } from '@/lib/services/stock-erp-interruptores';
import { EnPreparacion } from '../EnPreparacion';
import { Interruptores } from './Interruptores';

export const metadata: Metadata = { title: 'Stock ERP · Interruptores' };
export const dynamic = 'force-dynamic';

/**
 * **Dónde se enciende el módulo.**
 *
 * Los cuatro interruptores existían desde su fase, cada uno con su permiso, su
 * motivo obligatorio y su auditoría. Lo que faltaba era esta pantalla: todas
 * las demás MOSTRABAN si estaban encendidos y ninguna los encendía, así que el
 * módulo no se podía poner en marcha desde la aplicación.
 *
 * No hay un botón que encienda los cuatro juntos, y no es un olvido: cada uno
 * es una decisión distinta, en un momento distinto. Las aperturas se encienden
 * el día que las sucursales están contadas y se apagan después; las recepciones
 * no deberían encenderse hasta que las ventas descuenten.
 */
export default async function Page() {
  const user = await requireUserOrRedirect();

  if (!hasPermission(user, PERMISSIONS.STOCKERP_MODULO_CONFIGURAR)) {
    return (
      <main className="contenido">
        <EnPreparacion />
        <p className="mensaje mensaje-error" data-prueba="sin-permiso">
          Tu usuario no puede encender ni apagar las partes de Stock ERP. El permiso
          «stockerp.modulo.configurar» se pide desde Configuración → Roles.
        </p>
      </main>
    );
  }

  const interruptores = await panelDeInterruptores(user);

  return (
    <main className="contenido">
      <EnPreparacion />

      <h1>Interruptores del módulo</h1>
      <p className="medio">
        Cada uno decide si esa parte de Stock ERP <strong>escribe el libro de existencias</strong>.
        Apagados, las pantallas se usan igual y no asientan nada.
      </p>
      <p className="chico">
        Encender o apagar exige escribir por qué, y queda registrado con tu nombre y la fecha. No
        hay forma de cambiarlos desde afuera de acá: no existe variable de entorno que los toque.
      </p>

      <Interruptores interruptores={interruptores} />
    </main>
  );
}
