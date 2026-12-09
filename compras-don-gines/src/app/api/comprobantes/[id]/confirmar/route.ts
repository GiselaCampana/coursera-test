import { NextResponse } from 'next/server';
import { requireUser } from '@/lib/auth/session';
import { confirmDocument, type ConfirmDocumentInput } from '@/lib/services/documents';
import {
  confirmarNotaDeCredito,
  type ConfirmCreditNoteInput,
} from '@/lib/services/notas-credito';
import { handle, readJson } from '@/lib/api';
import { toISODate } from '@/lib/datetime';

export const maxDuration = 60;

type Entrada =
  | (Omit<ConfirmDocumentInput, 'documentId'> & { docType?: 'FACTURA' | 'REMITO' })
  | (Omit<ConfirmCreditNoteInput, 'documentId'> & { docType: 'NOTA_CREDITO' });

/**
 * Confirma el comprobante.
 *
 * El backend vuelve a calcular y a controlar todos los importes con los datos
 * que llegan: si no cierran, no guarda, diga lo que diga el frontend.
 *
 * Una nota de crédito va por otro camino porque hace otra cosa: no se agenda
 * para pagar, resta en la cuenta corriente, y mueve mercadería sólo en los
 * renglones donde se declaró que volvió.
 */
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  return handle(async () => {
    const user = await requireUser();
    const { id } = await params;
    const body = await readJson<Entrada>(request);

    if (body.docType === 'NOTA_CREDITO') {
      const nota = body as Omit<ConfirmCreditNoteInput, 'documentId'>;
      const result = await confirmarNotaDeCredito(user, { ...nota, documentId: id });
      return NextResponse.json({
        documentId: result.documentId,
        estado: result.report.state,
        forzado: result.forced,
        tipo: 'NOTA_CREDITO',
        credito: result.credito as string | null,
        renglonesConDevolucion: result.renglonesConDevolucion,
        // Una nota de crédito no genera agenda: no se paga, se descuenta.
        pago: null as { id: string; fechaDePago: string | null } | null,
      });
    }

    const result = await confirmDocument(user, {
      ...(body as Omit<ConfirmDocumentInput, 'documentId'>),
      documentId: id,
    });

    return NextResponse.json({
      documentId: result.documentId,
      estado: result.report.state,
      forzado: result.forced,
      tipo: result.paymentScheduleId ? 'FACTURA' : 'REMITO',
      credito: null,
      renglonesConDevolucion: 0,
      /*
       * Dos nulos distintos, y los dos son reales.
       *
       * `pago` entero va nulo en un REMITO: no genera agenda, porque la deuda
       * nace de la factura. Y `fechaDePago` va nula cuando la factura se guardó
       * sin programar el pago, que es un estado legítimo —PENDIENTE_DE_PROGRAMACION—
       * y no un dato que falte.
       *
       * Las dos ramas traían uno de los dos casos. Quedarse con cualquiera de
       * las dos versiones perdía el otro, y los dos están probados.
       */
      pago: result.paymentScheduleId
        ? {
            id: result.paymentScheduleId,
            fechaDePago: result.dueDate ? toISODate(result.dueDate) : null,
          }
        : null,
    });
  });
}
