import { NextResponse } from 'next/server';
import { requireUser } from '@/lib/auth/session';
import { ValidationError } from '@/lib/errors';
import { suggestDueDate } from '@/lib/services/documents';
import { describeTerm } from '@/lib/domain/payments';
import { handle } from '@/lib/api';
import { toISODate } from '@/lib/datetime';
import { ultimosPreciosAbonados } from '@/lib/services/precios-abonados';

/**
 * Fecha de pago sugerida para un proveedor y una fecha de emisión.
 * Se consulta cuando cambia el proveedor o la fecha en la pantalla de revisión.
 */
export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  return handle(async () => {
    const user = await requireUser();
    const { id } = await params;
    const fecha = new URL(request.url).searchParams.get('fecha');
    if (!fecha) throw new ValidationError('Falta la fecha de emisión del comprobante.');

    const { dueDate, term, conditions } = await suggestDueDate(id, fecha);
    const preciosAbonados = await ultimosPreciosAbonados(user, id);
    return NextResponse.json({
      /*
       * Nulo cuando no hay nada que sugerir, y la pantalla deja el campo vacío.
       *
       * Acá se devolvía la fecha de emisión y «Transferencia» para cualquier
       * proveedor sin condición configurada. La pantalla los presentaba como
       * una sugerencia del sistema, y lo que el operador veía era una fecha y
       * una forma de pago ya elegidas por alguien. No las había elegido nadie.
       */
      vencimiento: dueDate ? toISODate(dueDate) : null,
      /* El tipo de plazo, para que la pantalla sepa si es contra factura. */
      tipoPlazo: term?.termType ?? null,
      plazo: term ? describeTerm(term) : 'Sin condición configurada',
      formaDePago: term?.paymentMethod ?? null,
      ivaTasa: conditions.tax?.ivaRate ?? null,
      iibbTasa: conditions.tax?.iibbRate ?? null,
      preciosAbonados,
    });
  });
}
