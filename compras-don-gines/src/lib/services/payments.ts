import 'server-only';
import { prisma } from '@/lib/db';
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from '@/lib/errors';
import { PERMISSIONS } from '@/lib/auth/permissions';
import { branchScopeFilter, hasPermission, type AuthUser } from '@/lib/auth/session';
import { money, toDecimal } from '@/lib/money';
import { ahora, arToday, parseArDate, toISODate } from '@/lib/datetime';
import {
  computePaymentStatus,
  describeTerm,
  PAYMENT_METHODS,
  remainingAmount,
  type PaymentStatus,
  type TermType,
} from '@/lib/domain/payments';
import { Decimal } from '@/lib/money';

/** Cero, para ir sumando importes del calendario. */
const ZERO_PAGOS = new Decimal(0);
import { AUDIT_ACTIONS, recordAudit } from '@/lib/services/audit';
import { creditoAplicadoA } from '@/lib/services/notas-credito';
import {
  encolarPagoParaContabilidad,
  sePublicaAContabilidad,
} from '@/lib/services/contabilidad';

/**
 * Lo que de verdad hay que pagar de cada comprobante agendado.
 *
 * Es lo previsto menos las notas de crédito confirmadas que lo corrigen. Sin
 * esto la agenda muestra el importe de la factura y alguien transfiere de más:
 * la nota de crédito existe, está cargada, y vive en otra pantalla.
 *
 * Nunca da negativo. Una nota de crédito mayor que la factura que corrige deja
 * el comprobante en cero y el excedente queda en el saldo del proveedor, que es
 * donde corresponde: no se le puede cobrar plata a una factura.
 */
async function importesAPagar(
  schedules: { id: string; documentId: string; plannedAmount: { toString(): string } }[],
): Promise<Map<string, { credito: Decimal; aPagar: Decimal }>> {
  const creditos = await creditoAplicadoA([...new Set(schedules.map((s) => s.documentId))]);
  return new Map(
    schedules.map((s) => {
      const credito = creditos.get(s.documentId) ?? new Decimal(0);
      const neto = toDecimal(s.plannedAmount.toString()).minus(credito);
      return [s.id, { credito, aPagar: neto.isNegative() ? new Decimal(0) : money(neto) }];
    }),
  );
}

/**
 * Pone al día los estados de la agenda.
 *
 * Un pago pasa a "vence hoy" o "vencido" por el paso del tiempo, no por una
 * acción de nadie, así que hace falta recalcularlo al consultar. Los pagados y
 * los cancelados no se tocan: ya son estados finales.
 */
export async function refreshPaymentStatuses(now: Date = ahora()): Promise<number> {
  const today = arToday(now);
  /*
   * Entran también los pendientes de programación.
   *
   * Uno al que Administración le acaba de poner fecha ya tiene estado puesto
   * por esa operación, pero si quedara alguno con fecha y el estado viejo —una
   * corrección a mano en la base, una migración— acá se endereza. Y los que
   * siguen sin fecha vuelven a dar PENDIENTE_DE_PROGRAMACION, así que no se
   * mueven: el paso del tiempo no vence un pago que nadie programó.
   */
  const open = await prisma.paymentSchedule.findMany({
    where: {
      status: { in: ['PENDIENTE_DE_PROGRAMACION', 'AGENDADO', 'VENCE_HOY', 'VENCIDO'] },
    },
    select: {
      id: true,
      documentId: true,
      dueDate: true,
      plannedAmount: true,
      paidAmount: true,
      status: true,
    },
  });

  /*
   * El estado se calcula contra lo que hay que pagar, no contra lo facturado.
   *
   * Una factura de $100.000 con una nota de crédito de $12.000 queda saldada
   * pagando $88.000. Si el estado se calculara contra los $100.000, ese
   * comprobante seguiría figurando como pendiente para siempre.
   */
  const netos = await importesAPagar(open);

  const updates = open
    .map((schedule) => ({
      id: schedule.id,
      current: schedule.status,
      next: computePaymentStatus(
        {
          dueDate: schedule.dueDate,
          plannedAmount: (netos.get(schedule.id)?.aPagar ?? toDecimal(schedule.plannedAmount.toString())).toString(),
          paidAmount: schedule.paidAmount.toString(),
        },
        now,
      ),
    }))
    .filter((u) => u.current !== u.next);

  if (updates.length === 0) return 0;
  await prisma.$transaction(
    updates.map((u) =>
      prisma.paymentSchedule.update({ where: { id: u.id }, data: { status: u.next } }),
    ),
  );
  void today;
  return updates.length;
}

export interface ConfirmPaymentInput {
  scheduleId: string;
  effectiveDate: string;
  paymentMethod: string;
  reference?: string | null;
  notes?: string | null;
  /** Importe pagado. Si no viene, se toma el saldo pendiente completo. */
  amount?: string | null;
}

/**
 * Registra un pago efectivamente realizado.
 *
 * La fecha prevista NO se pisa con la efectiva: son dos datos distintos y los
 * dos quedan. Cada confirmación genera un evento, así que el historial completo
 * se conserva y el modelo admite pagos parciales.
 */
export async function confirmPayment(user: AuthUser, input: ConfirmPaymentInput) {
  if (!hasPermission(user, PERMISSIONS.PAGOS_CONFIRMAR)) {
    throw new ForbiddenError('Tu usuario no puede confirmar pagos.');
  }

  const schedule = await prisma.paymentSchedule.findUnique({
    where: { id: input.scheduleId },
    include: { document: { include: { supplier: true, branch: true } } },
  });
  if (!schedule) throw new NotFoundError('No encontramos ese pago en la agenda.');
  if (schedule.status === 'PAGADO') throw new ConflictError('Ese pago ya estaba confirmado.');
  if (schedule.status === 'CANCELADO') throw new ConflictError('Ese pago está cancelado.');

  const effectiveDate = parseArDate(input.effectiveDate);
  if (!effectiveDate) throw new ValidationError('La fecha efectiva del pago no es válida.');
  if (effectiveDate.getTime() > arToday().getTime()) {
    throw new ValidationError('La fecha efectiva del pago no puede ser futura.');
  }
  if (!input.paymentMethod?.trim()) {
    throw new ValidationError('Indicá con qué forma de pago se abonó.');
  }

  // Lo que falta pagar es lo previsto menos las notas de crédito menos lo ya
  // pagado. Sin descontar el crédito, la aplicación deja pagar de más.
  const neto = (await importesAPagar([schedule])).get(schedule.id)!;
  const pending = remainingAmount({
    plannedAmount: neto.aPagar.toString(),
    paidAmount: schedule.paidAmount.toString(),
  });
  const amount = input.amount ? money(input.amount) : pending;
  if (amount.lte(0)) throw new ValidationError('El importe del pago tiene que ser mayor a cero.');
  if (amount.gt(pending)) {
    throw new ValidationError(
      'El importe informado supera el saldo pendiente del comprobante.',
    );
  }

  const newPaid = money(toDecimal(schedule.paidAmount.toString()).plus(amount));
  const status = computePaymentStatus({
    dueDate: schedule.dueDate,
    plannedAmount: neto.aPagar.toString(),
    paidAmount: newPaid,
  });

  let motivoSinPublicar: string | null = null;
  const updated = await prisma.$transaction(async (tx) => {
    const evento = await tx.paymentEvent.create({
      data: {
        scheduleId: schedule.id,
        kind: 'CONFIRMACION',
        amount: amount.toString(),
        effectiveDate,
        paymentMethod: input.paymentMethod.trim(),
        reference: input.reference?.trim() || null,
        notes: input.notes?.trim() || null,
        userId: user.id,
      },
    });

    /*
     * Y el evento para Contabilidad, en esta misma transacción.
     *
     * El pago y su evento son el mismo hecho: si el proceso se cayera entre
     * registrar uno y encolar el otro, Contabilidad nunca se enteraría de un
     * pago que ya se hizo. Encolarlo es escribir una fila; el envío ocurre
     * aparte, así que esta transacción no espera a nadie.
     *
     * Si no se puede encolar —la publicación está apagada, o la forma de pago
     * no tiene equivalente en el contrato— se guarda el motivo y el pago se
     * registra igual. Un problema de integración no puede impedir registrar
     * plata que ya se movió.
     */
    if (sePublicaAContabilidad()) {
      const r = await encolarPagoParaContabilidad(tx, evento.id);
      if (!r.encolado) motivoSinPublicar = r.motivo ?? 'no se encoló';
    }

    return tx.paymentSchedule.update({
      where: { id: schedule.id },
      data: { paidAmount: newPaid.toString(), status },
    });
  });

  await recordAudit({
    userId: user.id,
    action: AUDIT_ACTIONS.PAYMENT_CONFIRMED,
    entity: 'PaymentSchedule',
    entityId: schedule.id,
    after: {
      comprobante: schedule.document.fullNumber,
      proveedor: schedule.document.supplier?.tradeName ?? null,
      importe: amount.toString(),
      notaDeCreditoAplicada: neto.credito.gt(0) ? neto.credito.toFixed(2) : null,
      fechaEfectiva: effectiveDate.toISOString().slice(0, 10),
      // Puede no haber habido fecha prevista: se pagó sin programar.
      fechaPrevista: schedule.dueDate ? schedule.dueDate.toISOString().slice(0, 10) : null,
      /*
       * Por qué este pago no se le informó a Contabilidad, cuando no se le
       * informó. Queda en la auditoría y no sólo en un log: si no se publica,
       * el pago no aparece en ningún control diario, así que sin esta
       * constancia el hueco sería invisible.
       */
      contabilidadSinPublicar: motivoSinPublicar,
      formaDePago: input.paymentMethod.trim(),
      referencia: input.reference?.trim() || null,
    },
  });

  return updated;
}

/**
 * Decide —o cambia— cuándo y cómo se paga un comprobante.
 *
 * Es la misma operación en los dos casos y por eso no son dos funciones: poner
 * la primera fecha de una factura pendiente de programación y mover la de una
 * ya agendada son el mismo acto, lo hace la misma persona y queda el mismo
 * evento. Lo único que cambia es que en el primero no hay fecha anterior.
 *
 * `paymentMethod` es obligatorio cuando el comprobante todavía no tiene una:
 * no se puede dejar una factura con fecha y sin forma de pago, porque después
 * nadie sabe si falta el dato o si alguien lo decidió así.
 */
export async function reschedulePayment(
  user: AuthUser,
  scheduleId: string,
  newDueDateISO: string,
  reason?: string,
  paymentMethod?: string | null,
) {
  if (!hasPermission(user, PERMISSIONS.PAGOS_REPROGRAMAR)) {
    throw new ForbiddenError('Tu usuario no puede reprogramar pagos.');
  }
  const schedule = await prisma.paymentSchedule.findUnique({ where: { id: scheduleId } });
  if (!schedule) throw new NotFoundError('No encontramos ese pago en la agenda.');
  if (schedule.status === 'PAGADO') throw new ConflictError('Ese pago ya está confirmado.');

  const dueDate = parseArDate(newDueDateISO);
  if (!dueDate) throw new ValidationError('La nueva fecha de pago no es válida.');

  /*
   * La forma de pago: la que llega, o la que ya tenía. Nunca una por omisión.
   *
   * Si el comprobante venía sin forma —se guardó sin programar— hay que
   * elegirla acá. Rellenarla con "Transferencia" sería volver a poner el dato
   * inventado que esto vino a sacar, y encima en el momento en que alguien está
   * tomando la decisión de verdad.
   */
  const formaElegida = paymentMethod?.trim() || null;
  if (formaElegida && !(PAYMENT_METHODS as readonly string[]).includes(formaElegida)) {
    throw new ValidationError(`«${formaElegida}» no es una forma de pago del sistema.`);
  }
  const formaFinal = formaElegida ?? schedule.plannedPaymentMethod;
  if (!formaFinal) {
    throw new ValidationError(
      'Este comprobante todavía no tiene forma de pago. Elegila junto con la fecha: no hay ' +
        'ninguna por omisión.',
    );
  }

  const status = computePaymentStatus({
    dueDate,
    plannedAmount: schedule.plannedAmount.toString(),
    paidAmount: schedule.paidAmount.toString(),
  });

  const programaPorPrimeraVez = !schedule.dueDate;

  const updated = await prisma.$transaction(async (tx) => {
    await tx.paymentEvent.create({
      data: {
        scheduleId,
        kind: 'REPROGRAMACION',
        effectiveDate: dueDate,
        paymentMethod: formaFinal,
        notes: reason?.trim() || null,
        userId: user.id,
      },
    });
    return tx.paymentSchedule.update({
      where: { id: scheduleId },
      data: {
        dueDate,
        plannedPaymentMethod: formaFinal,
        status,
        /*
         * Una fecha decidida por una persona ya no es provisoria.
         *
         * La marca existe para las de "factura contra factura", que son una
         * estimación de cuándo pasa el camión. En cuanto alguien pone una fecha
         * a mano, deja de ser una estimación del sistema.
         */
        dueDateProvisional: false,
      },
    });
  });

  await recordAudit({
    userId: user.id,
    action: AUDIT_ACTIONS.PAYMENT_RESCHEDULED,
    entity: 'PaymentSchedule',
    entityId: scheduleId,
    reason: reason?.trim() || null,
    before: {
      /*
       * Programar por primera vez deja constancia de que no había nada antes.
       *
       * No es lo mismo que reprogramar: ninguna fecha se cambió, se decidió una
       * que faltaba. Un `before` con la fecha en nulo y el motivo dicho es lo
       * que permite distinguirlo después sin tener que deducirlo.
       */
      fechaDePago: schedule.dueDate ? schedule.dueDate.toISOString().slice(0, 10) : null,
      formaDePago: schedule.plannedPaymentMethod,
      estado: schedule.status,
    },
    after: {
      fechaDePago: dueDate.toISOString().slice(0, 10),
      formaDePago: formaFinal,
      estado: status,
      primeraProgramacion: programaPorPrimeraVez ? 'sí' : 'no',
    },
  });
  return updated;
}

export async function cancelPayment(user: AuthUser, scheduleId: string, reason: string) {
  if (!hasPermission(user, PERMISSIONS.PAGOS_REPROGRAMAR)) {
    throw new ForbiddenError('Tu usuario no puede cancelar pagos.');
  }
  const clean = reason?.trim() ?? '';
  if (clean.length < 5) throw new ValidationError('Explicá el motivo de la cancelación.');

  const schedule = await prisma.paymentSchedule.findUnique({ where: { id: scheduleId } });
  if (!schedule) throw new NotFoundError('No encontramos ese pago en la agenda.');
  if (schedule.status === 'PAGADO') throw new ConflictError('Ese pago ya está confirmado.');

  const updated = await prisma.$transaction(async (tx) => {
    await tx.paymentEvent.create({
      data: { scheduleId, kind: 'CANCELACION', notes: clean, userId: user.id },
    });
    return tx.paymentSchedule.update({ where: { id: scheduleId }, data: { status: 'CANCELADO' } });
  });

  await recordAudit({
    userId: user.id,
    action: AUDIT_ACTIONS.PAYMENT_CANCELLED,
    entity: 'PaymentSchedule',
    entityId: scheduleId,
    reason: clean,
  });
  return updated;
}

/** Agenda agrupada por estado, respetando el alcance por sucursal del usuario. */
export async function listPayments(user: AuthUser) {
  /*
   * El permiso, acá y no sólo en la pantalla.
   *
   * Era el único de los tres caminos de la agenda que no lo exigía: `getPaymentCalendar` y
   * `getProximosPagos` lo piden desde siempre, y éste confiaba en que `/pagos` ya lo había
   * comprobado. Mientras el único que llamaba era esa pantalla no se notaba; lo que pasa con una
   * puerta así es que un día la usa otro —una acción de servidor, una ruta nueva— y nadie se
   * acuerda de que la cerradura estaba del otro lado.
   */
  if (!hasPermission(user, PERMISSIONS.PAGOS_VER)) {
    throw new ForbiddenError('Tu usuario no puede ver la agenda de pagos.');
  }
  await refreshPaymentStatuses();
  const scope = branchScopeFilter(user);

  const schedules = await prisma.paymentSchedule.findMany({
    where: {
      document: {
        ...scope,
        status: { in: ['VALIDADO'] },
      },
    },
    include: {
      document: { include: { supplier: true, branch: true } },
      events: { orderBy: { createdAt: 'desc' }, include: { user: { select: { name: true } } } },
    },
    /*
     * Sin fecha primero. Postgres pone los nulos al final con ASC, y lo que
     * falta decidir es justamente lo que hay que ver antes.
     */
    orderBy: [{ dueDate: { sort: 'asc', nulls: 'first' } }],
  });

  /*
   * Cada comprobante viaja con el crédito que tiene aplicado y con lo que queda
   * por pagar de él. Los tres números juntos, porque la pantalla necesita poder
   * decir "la factura es de $100.000, la nota de crédito descuenta $12.000, hay
   * que transferir $88.000": mostrar sólo el último no dejaría explicar de
   * dónde salió.
   */
  const netos = await importesAPagar(schedules);
  const conCredito = schedules.map((s) => {
    const neto = netos.get(s.id)!;
    return {
      ...s,
      creditoAplicado: neto.credito.toFixed(2),
      importeAPagar: neto.aPagar.toFixed(2),
    };
  });

  return {
    /*
     * Primero lo que espera una decisión, no lo que espera una fecha.
     *
     * Son facturas que ya son deuda y de las que todavía no se sabe cuándo se
     * pagan. Si quedaran mezcladas al final de la lista, la cola de trabajo de
     * Administración sería invisible y el sistema habría cambiado una fecha
     * inventada por un olvido.
     */
    pendientesDeProgramacion: conCredito.filter(
      (s) => s.status === 'PENDIENTE_DE_PROGRAMACION',
    ),
    venceHoy: conCredito.filter((s) => s.status === 'VENCE_HOY'),
    vencidos: conCredito.filter((s) => s.status === 'VENCIDO'),
    proximos: conCredito.filter((s) => s.status === 'AGENDADO'),
    pagados: conCredito.filter((s) => s.status === 'PAGADO').reverse(),
    cancelados: conCredito.filter((s) => s.status === 'CANCELADO'),
  };
}

/**
 * Confirma la fecha de un pago "factura contra factura" contra la factura real.
 *
 * Mientras la siguiente factura no llega, el pago está agendado para el día en
 * que se la espera: una estimación. Cuando llega de verdad, esa fecha deja de
 * ser una suposición y hay que llevarla al día que corresponde.
 *
 * No lo hace solo, y es a propósito. Que haya entrado otra factura del proveedor
 * no significa que el pago se haga ese día —puede haber pasado el camión sin
 * cobrar, o haberse acordado otra cosa—, así que esto se ofrece y lo decide una
 * persona. Lo que sí hace es traer la fecha correcta para no tener que buscarla.
 *
 * Reutiliza `reschedulePayment`, así que queda el evento de reprogramación y el
 * asiento de auditoría con la fecha anterior y la nueva, igual que cualquier
 * otro cambio de fecha.
 */
export async function confirmarFechaContraFactura(user: AuthUser, scheduleId: string) {
  const schedule = await prisma.paymentSchedule.findUnique({
    where: { id: scheduleId },
    include: { document: { select: { supplierId: true, issueDate: true, id: true } } },
  });
  if (!schedule) throw new NotFoundError('No encontramos ese pago en la agenda.');
  if (!schedule.dueDateProvisional) {
    throw new ConflictError('Ese pago no tiene una fecha provisoria que confirmar.');
  }
  if (!schedule.document.supplierId || !schedule.document.issueDate) {
    throw new ConflictError('El comprobante no tiene proveedor o fecha de emisión.');
  }

  const siguiente = await siguienteFacturaDe(
    schedule.document.supplierId,
    schedule.document.issueDate,
    schedule.document.id,
  );
  if (!siguiente) {
    throw new ConflictError(
      'Todavía no hay una factura posterior de este proveedor: la fecha sigue siendo provisoria.',
    );
  }

  const actualizado = await reschedulePayment(
    user,
    scheduleId,
    toISODate(siguiente.issueDate!),
    `Llegó la factura ${siguiente.fullNumber ?? 'siguiente'} del proveedor.`,
  );

  // Ya no es una estimación: la factura que la definía existe.
  await prisma.paymentSchedule.update({
    where: { id: scheduleId },
    data: { dueDateProvisional: false },
  });

  return actualizado;
}

/**
 * La primera factura validada del proveedor posterior a una fecha dada.
 *
 * Se piden sólo las validadas: un borrador o algo que quedó a revisar todavía
 * puede cambiar de fecha o no llegar a existir, y no puede mover un pago.
 */
export async function siguienteFacturaDe(
  supplierId: string,
  despuesDe: Date,
  excepto: string,
): Promise<{ id: string; fullNumber: string | null; issueDate: Date | null } | null> {
  return prisma.document.findFirst({
    where: {
      supplierId,
      status: 'VALIDADO',
      id: { not: excepto },
      issueDate: { gt: despuesDe },
    },
    orderBy: { issueDate: 'asc' },
    select: { id: true, fullNumber: true, issueDate: true },
  });
}

// ---------------------------------------------------------------------------
// Agenda vista como calendario
// ---------------------------------------------------------------------------

export interface FiltrosDeAgenda {
  supplierId?: string;
  branchId?: string;
  status?: string;
  paymentMethod?: string;
}

export interface PagoDelCalendario {
  scheduleId: string;
  documentId: string;
  documentNumber: string;
  supplierName: string | null;
  branchName: string;
  /** Lo que falta pagar. Un pago parcial sigue en la agenda por el saldo. */
  saldo: string;
  plannedAmount: string;
  /** Notas de crédito confirmadas que descuentan de este comprobante. */
  creditoAplicado: string;
  paidAmount: string;
  status: PaymentStatus;
  /** Con qué se decidió pagar, o `null` si todavía no se decidió. */
  paymentMethod: string | null;
  condicion: string;
  /** ¿La fecha es todavía una estimación? Sólo con "factura contra factura". */
  provisoria: boolean;
}

export interface DiaDelCalendario {
  /** "YYYY-MM-DD". */
  fecha: string;
  /** Suma de los saldos pendientes de ese día. */
  aPagar: string;
  /** Suma de lo ya pagado de los comprobantes que vencen ese día. */
  pagado: string;
  cantidad: number;
  /** El estado más urgente del día, para poder marcarlo de un vistazo. */
  estado: PaymentStatus | null;
  hayProvisorias: boolean;
  pagos: PagoDelCalendario[];
}

export interface CalendarioDePagos {
  /** Mes que se está mirando, "YYYY-MM". */
  mes: string;
  dias: DiaDelCalendario[];
  totales: {
    previsto: string;
    pagado: string;
    pendiente: string;
    vencido: string;
    comprobantes: number;
  };
}

/**
 * La agenda de pagos de un mes, agrupada por día.
 *
 * Es la misma información que la lista, mirada de otra forma: los mismos
 * comprobantes, los mismos importes y los mismos estados. Que salgan de una
 * sola consulta y de las mismas funciones del dominio es lo que hace que las
 * dos vistas no puedan discrepar; si el calendario tuviera su propia cuenta de
 * lo pendiente, tarde o temprano diría algo distinto que la lista y no habría
 * forma de saber cuál de las dos tiene razón.
 *
 * Los importes son **saldos**: un pago parcial sigue en la agenda por lo que
 * falta, no por lo que se facturó.
 */
export async function getPaymentCalendar(
  user: AuthUser,
  mes: string,
  filtros: FiltrosDeAgenda = {},
): Promise<CalendarioDePagos> {
  if (!hasPermission(user, PERMISSIONS.PAGOS_VER)) {
    throw new ForbiddenError('Tu usuario no puede ver la agenda de pagos.');
  }
  await refreshPaymentStatuses();

  const [anio, mesNumero] = mes.split('-').map(Number);
  if (!anio || !mesNumero || mesNumero < 1 || mesNumero > 12) {
    throw new ValidationError('El mes tiene que venir como "AAAA-MM".');
  }
  const desde = new Date(Date.UTC(anio, mesNumero - 1, 1));
  const hasta = new Date(Date.UTC(anio, mesNumero, 1));

  const schedules = await prisma.paymentSchedule.findMany({
    where: {
      dueDate: { gte: desde, lt: hasta },
      ...(filtros.status ? { status: filtros.status as PaymentStatus } : {}),
      ...(filtros.paymentMethod ? { plannedPaymentMethod: filtros.paymentMethod } : {}),
      document: {
        ...branchScopeFilter(user),
        status: 'VALIDADO',
        ...(filtros.supplierId ? { supplierId: filtros.supplierId } : {}),
        ...(filtros.branchId ? { branchId: filtros.branchId } : {}),
      },
    },
    include: {
      document: {
        select: {
          id: true,
          fullNumber: true,
          appliedTermType: true,
          appliedTermDays: true,
          supplier: { select: { tradeName: true } },
          branch: { select: { name: true } },
        },
      },
    },
    orderBy: [{ dueDate: 'asc' }],
  });

  const netos = await importesAPagar(schedules.map((s) => ({ ...s, documentId: s.document.id })));

  const porDia = new Map<string, DiaDelCalendario>();
  let previsto = ZERO_PAGOS;
  let pagado = ZERO_PAGOS;
  let vencido = ZERO_PAGOS;

  for (const s of schedules) {
    /*
     * El calendario es por día, así que sólo entra lo que tiene día.
     *
     * La consulta ya los dejó afuera: comparar una fecha nula contra un rango
     * nunca da verdadero, así que un pago pendiente de programación no cae en
     * ningún mes. Lo que no tiene fecha no se puede poner en una cuadrícula de
     * fechas; se ve en la lista de Pagos, que es donde se lo programa.
     */
    if (!s.dueDate) continue;
    const fecha = toISODate(s.dueDate);
    const neto = netos.get(s.id)!;
    const saldo = remainingAmount({
      plannedAmount: neto.aPagar.toString(),
      paidAmount: s.paidAmount.toString(),
    });

    const condicion = s.document.appliedTermType
      ? describeTerm({
          termType: s.document.appliedTermType as TermType,
          days: s.document.appliedTermDays,
        })
      : 'Sin condición';

    const pago: PagoDelCalendario = {
      scheduleId: s.id,
      documentId: s.document.id,
      documentNumber: s.document.fullNumber ?? 'sin número',
      supplierName: s.document.supplier?.tradeName ?? null,
      branchName: s.document.branch.name,
      saldo: saldo.toFixed(2),
      plannedAmount: s.plannedAmount.toFixed(2),
      creditoAplicado: neto.credito.toFixed(2),
      paidAmount: s.paidAmount.toFixed(2),
      status: s.status as PaymentStatus,
      paymentMethod: s.plannedPaymentMethod,
      condicion,
      provisoria: s.dueDateProvisional,
    };

    const dia = porDia.get(fecha) ?? {
      fecha,
      aPagar: '0.00',
      pagado: '0.00',
      cantidad: 0,
      estado: null,
      hayProvisorias: false,
      pagos: [],
    };
    dia.pagos.push(pago);
    dia.cantidad += 1;
    dia.aPagar = toDecimal(dia.aPagar).plus(saldo).toFixed(2);
    dia.pagado = toDecimal(dia.pagado).plus(s.paidAmount.toString()).toFixed(2);
    dia.hayProvisorias = dia.hayProvisorias || s.dueDateProvisional;
    dia.estado = masUrgente(dia.estado, s.status as PaymentStatus);
    porDia.set(fecha, dia);

    // Lo previsto es lo que hay que pagar, ya descontadas las notas de crédito.
    previsto = previsto.plus(neto.aPagar);
    pagado = pagado.plus(s.paidAmount.toString());
    if (s.status === 'VENCIDO') vencido = vencido.plus(saldo);
  }

  return {
    mes,
    dias: [...porDia.values()].sort((a, b) => a.fecha.localeCompare(b.fecha)),
    totales: {
      previsto: previsto.toFixed(2),
      pagado: pagado.toFixed(2),
      // Lo pendiente es lo previsto menos lo pagado, no una suma aparte: así no
      // puede quedar una tercera cuenta que no cierre con las otras dos.
      pendiente: previsto.minus(pagado).toFixed(2),
      vencido: vencido.toFixed(2),
      comprobantes: schedules.length,
    },
  };
}

/**
 * Los pagos de los próximos días, para la operación del día a día.
 *
 * Es la misma consulta del calendario mirada como agenda corta: quien abre la
 * aplicación a la mañana quiere saber qué hay que pagar esta semana, no navegar
 * un mes. Se incluye lo vencido porque sigue habiendo que pagarlo.
 */
export async function getProximosPagos(
  user: AuthUser,
  dias = 7,
  filtros: FiltrosDeAgenda = {},
): Promise<DiaDelCalendario[]> {
  if (!hasPermission(user, PERMISSIONS.PAGOS_VER)) {
    throw new ForbiddenError('Tu usuario no puede ver la agenda de pagos.');
  }
  const hoy = arToday();
  const hasta = new Date(hoy.getTime() + dias * 86_400_000);

  /*
   * Se piden los dos meses que puede tocar la ventana y se filtra después.
   *
   * Una semana que empieza el 28 termina en el mes siguiente, y pedir "el mes
   * actual" perdería la mitad. Reutilizar el calendario mensual —en vez de
   * escribir otra consulta— es lo que garantiza que las dos vistas cuenten lo
   * mismo.
   */
  /*
   * Y también los meses donde puede haber quedado deuda vencida.
   *
   * Sin esto, el primer día de cada mes la lista perdía todo lo vencido del
   * mes anterior: "ayer" cae en otro mes, ese mes no se pedía, y la deuda
   * desaparecía de la pantalla sin dejar rastro. Justo el día 1, que es cuando
   * uno se sienta a ver qué quedó sin pagar del mes que cerró.
   *
   * El límite no lo pone una ventana inventada sino la deuda que de verdad
   * existe: se busca el vencimiento impago más viejo y se traen los meses desde
   * ahí. Si no hay nada vencido, no se pide ningún mes de más.
   */
  const masViejoImpago = await prisma.paymentSchedule.findFirst({
    where: {
      /*
       * Por la fecha y no por el estado.
       *
       * El estado lo pone al día `refreshPaymentStatuses`, que corre recién
       * dentro del calendario, o sea después de esta consulta: un pago que
       * venció ayer todavía puede figurar como AGENDADO. La fecha, en cambio,
       * ya es la que es.
       */
      dueDate: { lt: hoy },
      status: { notIn: ['PAGADO', 'CANCELADO'] },
      document: {
        ...branchScopeFilter(user),
        status: 'VALIDADO',
        ...(filtros.supplierId ? { supplierId: filtros.supplierId } : {}),
        ...(filtros.branchId ? { branchId: filtros.branchId } : {}),
      },
    },
    orderBy: { dueDate: 'asc' },
    select: { dueDate: true },
  });

  const meses = new Set([mesDe(hoy), mesDe(hasta)]);
  if (masViejoImpago) {
    /*
     * Un tope de doce meses hacia atrás. Una deuda más vieja que un año sigue
     * existiendo y sigue estando en la agenda del mes que le toca; lo que no
     * tiene sentido es hacer trece consultas cada vez que alguien abre la
     * pantalla de inicio para ver qué paga esta semana.
     */
    // Con fecha: la consulta filtró por `dueDate < hoy`, que excluye los nulos.
    const desde = new Date(masViejoImpago.dueDate!);
    for (let i = 0; i < 12; i++) {
      const mes = mesDe(desde);
      if (mes >= mesDe(hoy)) break;
      meses.add(mes);
      desde.setUTCMonth(desde.getUTCMonth() + 1);
    }
  }

  const dias_: DiaDelCalendario[] = [];
  for (const mes of meses) {
    const calendario = await getPaymentCalendar(user, mes, filtros);
    dias_.push(...calendario.dias);
  }

  const desdeISO = toISODate(hoy);
  const hastaISO = toISODate(hasta);
  return dias_
    .filter((d) => d.fecha <= hastaISO && (d.fecha >= desdeISO || tieneDeuda(d)))
    .sort((a, b) => a.fecha.localeCompare(b.fecha));
}

/** Un día pasado sigue importando si quedó algo sin pagar. */
function tieneDeuda(dia: DiaDelCalendario): boolean {
  return toDecimal(dia.aPagar).gt(0);
}

function mesDe(fecha: Date): string {
  return toISODate(fecha).slice(0, 7);
}

/**
 * Cuál de dos estados manda para pintar el día.
 *
 * Un día con un pago vencido y tres agendados es un día vencido: lo urgente no
 * se diluye porque haya compañía.
 */
function masUrgente(a: PaymentStatus | null, b: PaymentStatus): PaymentStatus {
  const orden: PaymentStatus[] = ['VENCIDO', 'VENCE_HOY', 'AGENDADO', 'PAGADO', 'CANCELADO'];
  if (!a) return b;
  return orden.indexOf(a) <= orden.indexOf(b) ? a : b;
}
