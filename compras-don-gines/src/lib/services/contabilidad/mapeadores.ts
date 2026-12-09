import 'server-only';
import type { Prisma } from '@prisma/client';
import { toISODate } from '@/lib/datetime';
import { CONTRATO_COMPRAS } from './configuracion';
import { clave, type Sobre } from './sobre';

/**
 * De nuestras filas al sobre del contrato. Funciones puras.
 *
 * No leen la base, no escriben, no tocan la red: reciben lo ya consultado y
 * devuelven el sobre. Así se pueden probar contra el esquema del contrato sin
 * levantar nada, y así el que encola dentro de una transacción no arrastra
 * consultas nuevas adentro de ella.
 *
 * Todo importe viaja como **cadena**. El contrato acepta número o cadena, y la
 * cadena es la única que conserva los centavos tal como se guardaron: pasar un
 * Decimal por `Number` para serializarlo es cómo se pierde un centavo que
 * después nadie encuentra.
 */

/** Lo que el mapeador de factura necesita tener ya consultado. */
export interface FacturaParaContabilidad {
  id: string;
  docType: string;
  letter: string | null;
  fullNumber: string;
  issueDate: Date | null;
  /**
   * El vencimiento DEL COMPROBANTE: emisión más el plazo del proveedor.
   *
   * Es un dato de la factura. Cuándo decidimos pagarla es otra cosa y vive en
   * `paymentSchedule.dueDate`. El esquema lo dice con todas las letras, y
   * confundirlos ya fue un error una vez acá adentro.
   */
  appliedDueDate: Date | null;
  status: string;
  total: Prisma.Decimal | null;
  supplierId: string | null;
  creditReason: string | null;
  relatedDocumentId: string | null;
  branch: { stockKey: string | null; code: string };
  items: {
    id: string;
    lineNumber: number;
    description: string;
    quantity: Prisma.Decimal;
    unit: string;
    unitNetPrice: Prisma.Decimal;
    discountAmount: Prisma.Decimal;
    netAmount: Prisma.Decimal;
    ivaRate: Prisma.Decimal;
    ivaAmount: Prisma.Decimal;
    perceptionAmount: Prisma.Decimal;
    unitCost: Prisma.Decimal;
    productId: string | null;
    expenseKind: string | null;
    stockReturn: boolean;
  }[];
  taxLines: {
    kind: string;
    label: string;
    rate: Prisma.Decimal;
    base: Prisma.Decimal | null;
    amount: Prisma.Decimal;
  }[];
  paymentSchedule: {
    id: string;
    dueDate: Date | null;
    dueDateProvisional: boolean;
    plannedAmount: Prisma.Decimal;
    paidAmount: Prisma.Decimal;
    events: {
      id: string;
      kind: string;
      amount: Prisma.Decimal | null;
      effectiveDate: Date | null;
      paymentMethod: string | null;
      reference: string | null;
    }[];
  } | null;
}

const texto = (d: Prisma.Decimal | null | undefined): string | null =>
  d === null || d === undefined ? null : d.toString();

const textoObligatorio = (d: Prisma.Decimal): string => d.toString();

/**
 * El sobre de una factura de proveedor recién validada.
 *
 * **Viaja una vez, al validarse, y sin sus pagos.** Es lo que pidió
 * Contabilidad y además es lo correcto: el comprobante y el pago son dos hechos
 * económicos distintos, con fechas distintas, y cada uno lleva su propio
 * evento. Por eso `paymentSchedule.events` sale vacío acá incluso si hubiera
 * alguno: los pagos van en `PAGO_PROVEEDOR`.
 *
 * La `generacion` es 0 y no se mueve. Un comprobante validado no se recalcula:
 * si hay que corregirlo se lo anula y se carga otro, y eso son otros dos
 * hechos con sus propias claves.
 */
export function sobreDeFactura(
  doc: FacturaParaContabilidad,
  opciones: {
    ambiente: string;
    sintetico: boolean;
    emitidoEn: Date;
    buyerCuit: string | null;
    /**
     * La clave del evento de devolución que acompaña a esta nota de crédito.
     *
     * Sólo para notas de crédito, y sólo cuando volvió mercadería. Lo pidió
     * Contabilidad: su criterio es que la devolución da las unidades y la nota
     * da el importe, **nunca los dos**, y para conciliarlas necesita poder ir
     * de una a la otra. La devolución ya apuntaba a la nota por `dependeDe`;
     * esto cierra el otro sentido.
     *
     * Nulo en una nota puramente financiera, que es el caso más común, y ése es
     * justamente el dato: nulo quiere decir «esta nota no mueve stock».
     */
    devolucionClave?: string | null;
  },
): Sobre {
  if (!doc.issueDate) {
    throw new Error(
      `El comprobante ${doc.fullNumber} no tiene fecha de emisión, así que no tiene fecha ` +
        'económica: no se puede armar su evento contable.',
    );
  }

  return {
    contrato: CONTRATO_COMPRAS.nombre,
    version: CONTRATO_COMPRAS.version,
    ambiente: opciones.ambiente,
    sintetico: opciones.sintetico,
    clave: clave('compras', 'doc', doc.id, 0),
    /*
     * El tipo sale del tipo del comprobante, los tres.
     *
     * Antes era `REMITO` o `FACTURA_PROVEEDOR`, con la factura de comodín. Una
     * nota de crédito pasada por acá salía rotulada `FACTURA_PROVEEDOR`: el
     * mismo contenido, con el signo de la factura, sumando donde tenía que
     * restar. No era alcanzable mientras las notas de crédito no se publicaran
     * —van por `confirmarNotaDeCredito`, que no encolaba nada— así que era una
     * trampa esperando a quien las conectara. Es exactamente lo que acabo de
     * hacer, así que la desarmo primero.
     *
     * El contenido de los tres es el mismo esquema en el contrato, y por eso
     * alcanza con el rótulo: `creditReason` y `relatedDocumentId` ya viajan.
     */
    tipo:
      doc.docType === 'REMITO'
        ? 'REMITO'
        : doc.docType === 'NOTA_CREDITO'
          ? 'NOTA_CREDITO_PROVEEDOR'
          : 'FACTURA_PROVEEDOR',
    emitidoEn: opciones.emitidoEn.toISOString(),
    metadatos: {
      sistemaOrigen: 'COMPRAS',
      operacion: { tipo: 'CONFIRMAR_COMPROBANTE', id: doc.id },
      comprobante: { tipo: doc.docType, numero: doc.fullNumber || null, id: doc.id },
      /*
       * La sucursal por su `stockKey` cuando lo tiene, y por su código cuando no.
       *
       * `stockKey` es el identificador acordado con los otros sistemas; el
       * código es el nuestro. Mandar el nuestro cuando no hay acordado es
       * preferible a mandar nulo: identifica la sucursal de forma estable y
       * Contabilidad puede mapearlo, mientras que un nulo pierde el dato.
       */
      sucursal: doc.branch.stockKey ?? doc.branch.code,
      entidadCuit: opciones.buyerCuit,
      fechaEconomica: toISODate(doc.issueDate),
      fechaRegistro: opciones.emitidoEn.toISOString(),
      dependeDe: [],
    },
    contenido: {
      id: doc.id,
      branchStockKey: doc.branch.stockKey,
      supplierId: doc.supplierId,
      docType: doc.docType,
      letter: doc.letter,
      creditReason: doc.creditReason,
      relatedDocumentId: doc.relatedDocumentId,
      fullNumber: doc.fullNumber,
      issueDate: doc.issueDate.toISOString(),
      /*
       * EL VENCIMIENTO DEL COMPROBANTE, que es un dato de la factura.
       *
       * Va acá, al lado de la emisión, y no dentro de `paymentSchedule`: no
       * depende de que alguien haya programado el pago. Una factura guardada
       * sin programar el pago igual vence, y Contabilidad necesita la fecha
       * para calcular la deuda vencida.
       *
       * `dueDateOrigin` dice de dónde salió, porque no es lo mismo una fecha
       * que leímos del papel que una que calculamos. Hoy siempre es
       * `PLAZO_DEL_PROVEEDOR`: el lector NO extrae el vencimiento impreso —no
       * hay ningún campo para eso— así que la fecha es emisión más el plazo
       * configurado del proveedor. Cuando el lector aprenda a leerlo, se suma
       * `IMPRESO` y Contabilidad ya sabe distinguirlos sin cambiar el contrato.
       *
       * Null cuando el proveedor no tiene plazo configurado: entonces el
       * comprobante no vence en ninguna fecha que el sistema pueda afirmar, y
       * afirmar la de emisión sería inventarse un acuerdo que no existe.
       */
      dueDate: doc.appliedDueDate ? toISODate(doc.appliedDueDate) : null,
      dueDateOrigin: doc.appliedDueDate ? 'PLAZO_DEL_PROVEEDOR' : null,
      status: doc.status,
      total: texto(doc.total),
      buyerCuit: opciones.buyerCuit,
      /*
       * La devolución que acompaña a esta nota, cuando hay una.
       *
       * Campo extra, que el contrato abierto admite. Va siempre en una nota de
       * crédito —con la clave o con nulo— y nunca en una factura: en una
       * factura el campo no significa nada, y un campo que a veces está y a
       * veces no obliga del otro lado a distinguir «no vino» de «vino vacío».
       */
      ...(doc.docType === 'NOTA_CREDITO'
        ? { devolucionClave: opciones.devolucionClave ?? null }
        : {}),
      items: doc.items.map((i) => ({
        id: i.id,
        lineNumber: i.lineNumber,
        description: i.description,
        quantity: textoObligatorio(i.quantity),
        unit: i.unit,
        unitNetPrice: textoObligatorio(i.unitNetPrice),
        discountAmount: textoObligatorio(i.discountAmount),
        netAmount: textoObligatorio(i.netAmount),
        ivaRate: textoObligatorio(i.ivaRate),
        ivaAmount: textoObligatorio(i.ivaAmount),
        perceptionAmount: textoObligatorio(i.perceptionAmount),
        unitCost: textoObligatorio(i.unitCost),
        productId: i.productId,
        expenseKind: i.expenseKind,
        stockReturn: i.stockReturn,
      })),
      taxLines: doc.taxLines.map((t) => ({
        kind: t.kind,
        label: t.label,
        rate: textoObligatorio(t.rate),
        base: texto(t.base),
        amount: textoObligatorio(t.amount),
      })),
      /*
       * La agenda, sin sus eventos, y con fecha y forma que pueden faltar.
       *
       * Desde que el operador de sucursal puede guardar una factura sin
       * programar el pago, `dueDate` y `plannedPaymentMethod` son nulos
       * legítimos y el estado puede ser PENDIENTE_DE_PROGRAMACION. El contrato
       * no exige esos dos campos —sólo id, plannedAmount, paidAmount y
       * events— así que no hay que inventarlos para que el sobre valide.
       */
      paymentSchedule: doc.paymentSchedule
        ? {
            id: doc.paymentSchedule.id,
            /*
             * CUÁNDO DECIDIMOS PAGAR. No es el vencimiento del comprobante.
             *
             * Se llamaban `dueDate` y `dueDateProvisional`, copiando el nombre
             * de la columna, y eso estaba mal: `PaymentSchedule.dueDate` es «la
             * fecha en que DECIDIMOS pagar», mientras el vencimiento de la
             * factura vive en `Document.appliedDueDate` y viaja aparte, arriba.
             * Mandar la fecha elegida bajo el nombre del vencimiento le hacía
             * calcular a Contabilidad la deuda vencida contra una decisión
             * nuestra; y una factura guardada sin programar el pago llegaba sin
             * vencimiento aunque lo tuviéramos.
             *
             * `plannedPaymentDateProvisional` es la estimación de ESTA fecha, no
             * del vencimiento: sólo pasa con «factura contra factura», donde
             * hasta que llega la próxima factura lo único que hay es la fecha en
             * que se la espera.
             *
             * Nulos legítimos: nadie la programó todavía.
             */
            plannedPaymentDate: doc.paymentSchedule.dueDate
              ? toISODate(doc.paymentSchedule.dueDate)
              : null,
            plannedPaymentDateProvisional: doc.paymentSchedule.dueDateProvisional,
            plannedAmount: textoObligatorio(doc.paymentSchedule.plannedAmount),
            paidAmount: textoObligatorio(doc.paymentSchedule.paidAmount),
            events: [],
          }
        : null,
    },
  };
}
