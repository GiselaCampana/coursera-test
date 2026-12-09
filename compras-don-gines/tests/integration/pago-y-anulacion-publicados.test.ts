import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { prisma } from '@/lib/db';
import { limpiarBase, sembrarEscenario, type Escenario } from './ayudas';
import { confirmDocument, createDocument, voidDocument } from '@/lib/services/documents';
import { confirmPayment } from '@/lib/services/payments';
import { enviarPendientes } from '@/lib/services/contabilidad';
import { encolarControlDiario } from '@/lib/services/contabilidad/control-diario';
import { firmar, canonico } from '@/lib/services/contabilidad/sobre';
import { problemasDelSobre } from '../ayudas/contrato-contabilidad';

/**
 * Los publicadores de pago y anulación.
 *
 * Eran los dos huecos que encontró Contabilidad: figuraban en la lista de tipos
 * del control diario y ningún código los emitía. Y el efecto era peor que un
 * faltante, porque el control filtra los tipos con cero operaciones: un pago
 * hecho no generaba evento **ni aparecía en ningún control**. No se veía un
 * hueco; no se veía nada.
 *
 * Todo sintético y sin red.
 */

let escenario: Escenario;

const SECRETO = 'secreto-de-compras-sintetico-00000000000';

function encender() {
  process.env.CONTABILIDAD_EVENTOS_URL = 'http://127.0.0.1:65000';
  process.env.CONTABILIDAD_AMBIENTE = 'pruebas';
  process.env.CONTABILIDAD_SECRETO_COMPRAS = SECRETO;
}
function apagar() {
  for (const k of [
    'CONTABILIDAD_EVENTOS_URL',
    'CONTABILIDAD_AMBIENTE',
    'CONTABILIDAD_SECRETO_COMPRAS',
  ]) {
    delete process.env[k];
  }
}

/** Un receptor que verifica la firma y deduplica por clave. */
function contabilidadDeJuguete() {
  const asientos = new Map<string, { canonico: string; veces: number }>();
  const pedidos: { clave: string; tipo: string; status: number }[] = [];
  const fake = (async (_u: string | URL | Request, init?: RequestInit) => {
    const { sobre, firma } = JSON.parse(String(init?.body)) as {
      sobre: Record<string, unknown>;
      firma: string;
    };
    const reg = (status: number, estado: string) => {
      pedidos.push({ clave: String(sobre.clave), tipo: String(sobre.tipo), status });
      return new Response(JSON.stringify({ estado }), {
        status,
        headers: { 'content-type': 'application/json' },
      });
    };
    if (firmar(sobre as never, SECRETO) !== firma) return reg(401, 'FIRMA_INVALIDA');
    const cuerpo = canonico(sobre);
    const previo = asientos.get(String(sobre.clave));
    if (!previo) {
      asientos.set(String(sobre.clave), { canonico: cuerpo, veces: 1 });
      return reg(200, 'PROCESADO');
    }
    if (previo.canonico !== cuerpo) return reg(422, 'CONFLICTO');
    previo.veces += 1;
    return reg(200, 'DUPLICADO');
  }) as unknown as typeof fetch;
  return { fake, pedidos, asientos: () => asientos.size, asiento: (k: string) => asientos.get(k) };
}

const RENGLON = {
  lineNumber: 1,
  supplierCode: 'ART-00228',
  description: 'CREMOSO PUNTA DEL AGUA',
  quantity: '10',
  unit: 'KG' as const,
  unitNetPrice: '10000',
  grossSubtotal: '100000',
  discountPct: '0',
  ivaRate: '0.21',
};
const PIE = {
  netTotal: '100000',
  ivaTotal: '21000',
  perceptionsTotal: '0',
  total: '121000',
  lineCount: 1,
};

let numero = 0;

/** Una factura confirmada con su pago agendado. */
async function facturaConAgenda() {
  numero += 1;
  const doc = await createDocument(escenario.admin, escenario.sucursales.devoto);
  const r = await confirmDocument(escenario.admin, {
    documentId: doc.id,
    supplierId: escenario.proveedorErrecaldeId,
    docType: 'FACTURA',
    letter: 'A',
    pointOfSale: '0003',
    number: String(70000 + numero),
    issueDate: '2026-08-10',
    printed: PIE,
    items: [{ ...RENGLON, productId: escenario.productos['1001'] }],
    payment: { dueDate: '2026-09-10', paymentMethod: 'TRANSFERENCIA', notes: null },
  });
  return { documentId: doc.id, scheduleId: r.paymentScheduleId! };
}

describe('el pago a proveedor', () => {
  beforeEach(async () => {
    await limpiarBase();
    escenario = await sembrarEscenario();
    encender();
  });
  afterEach(apagar);

  it('al confirmar un pago queda su evento, válido contra el contrato', async () => {
    const { documentId, scheduleId } = await facturaConAgenda();
    await confirmPayment(escenario.admin, {
      scheduleId,
      effectiveDate: '2026-09-09',
      paymentMethod: 'TRANSFERENCIA',
      reference: 'TR-0001',
    });

    const fila = await prisma.integrationOutbox.findFirstOrThrow({
      where: { tipo: 'PAGO_PROVEEDOR' },
    });
    expect(fila.contrato).toBe('contabilidad.compras');
    expect(problemasDelSobre(fila.sobre)).toEqual([]);

    const sobre = fila.sobre as unknown as {
      metadatos: { sistemaOrigen: string; fechaEconomica: string; dependeDe?: string[] };
      contenido: {
        id: string;
        numero: string;
        fecha: string;
        medios: { forma: string; medio: string; importe: string }[];
        retenciones: unknown[];
        aplicaciones: { comprobanteId: string; importe: string }[];
      };
    };
    expect(sobre.metadatos.sistemaOrigen).toBe('COMPRAS');
    // La fecha EFECTIVA del pago, no la prevista: el hecho es cuándo se pagó.
    expect(sobre.metadatos.fechaEconomica).toBe('2026-09-09');
    // Y depende de su comprobante: un pago sin su factura no se aplica a nada.
    expect(sobre.metadatos.dependeDe).toEqual([`compras:doc:${documentId}:0`]);

    expect(sobre.contenido.numero).toBe('TR-0001');
    expect(sobre.contenido.medios).toHaveLength(1);
    expect(sobre.contenido.medios[0].forma).toBe('TRANSFERENCIA');
    expect(sobre.contenido.retenciones).toEqual([]);
    expect(sobre.contenido.aplicaciones).toEqual([
      { comprobanteId: documentId, importe: sobre.contenido.medios[0].importe },
    ]);
  });

  it('la clave es por EVENTO de pago: dos pagos parciales son dos eventos', async () => {
    /*
     * Si la clave fuera por agenda, el segundo pago parcial chocaría con el
     * primero: el receptor lo rechazaría por ser la misma clave con otro
     * contenido, o —peor— lo tomaría por duplicado y perdería el pago.
     */
    const { scheduleId } = await facturaConAgenda();
    await confirmPayment(escenario.admin, {
      scheduleId,
      effectiveDate: '2026-09-08',
      paymentMethod: 'TRANSFERENCIA',
      amount: '50000',
    });
    await confirmPayment(escenario.admin, {
      scheduleId,
      effectiveDate: '2026-09-09',
      paymentMethod: 'EFECTIVO',
      amount: '50000',
    });

    const filas = await prisma.integrationOutbox.findMany({
      where: { tipo: 'PAGO_PROVEEDOR' },
      orderBy: { createdAt: 'asc' },
    });
    expect(filas).toHaveLength(2);
    expect(new Set(filas.map((f) => f.eventKey)).size).toBe(2);
    for (const f of filas) expect(problemasDelSobre(f.sobre)).toEqual([]);

    const formas = filas.map(
      (f) =>
        (f.sobre as unknown as { contenido: { medios: { forma: string }[] } }).contenido.medios[0]
          .forma,
    );
    expect(formas).toEqual(['TRANSFERENCIA', 'EFECTIVO']);
  });

  it('un ECHEQ viaja como CHEQUE, y el dato exacto no se pierde', async () => {
    /*
     * El contrato no tiene ECHEQ. Un echeq ES un cheque, electrónico, así que
     * la traducción no afirma nada falso; y el valor nuestro viaja en `medio`,
     * que es texto libre, así que del otro lado se ve que fue un echeq.
     */
    const { scheduleId } = await facturaConAgenda();
    await confirmPayment(escenario.admin, {
      scheduleId,
      effectiveDate: '2026-09-09',
      paymentMethod: 'ECHEQ',
      reference: 'E-123',
    });

    const fila = await prisma.integrationOutbox.findFirstOrThrow({
      where: { tipo: 'PAGO_PROVEEDOR' },
    });
    const m = (
      fila.sobre as unknown as { contenido: { medios: { forma: string; medio: string }[] } }
    ).contenido.medios[0];
    expect(m.forma).toBe('CHEQUE');
    expect(m.medio).toContain('ECHEQ');
    expect(m.medio).toContain('E-123');
    expect(problemasDelSobre(fila.sobre)).toEqual([]);
  });

  it('DEBITO_AUTOMATICO no se publica, el pago SÍ se registra, y el motivo queda auditado', async () => {
    /*
     * El contrato cierra la forma en cuatro valores y ninguno es un débito
     * automático. Mandar TRANSFERENCIA sería afirmar que el pago se hizo de una
     * forma en que no se hizo, y en un pago eso termina en una cuenta
     * equivocada.
     *
     * Lo que NO puede pasar es que el problema de integración impida registrar
     * plata que ya se movió. Así que el pago se registra, no se publica, y el
     * motivo queda en la auditoría: si no quedara, el hueco sería invisible,
     * porque un tipo sin operaciones no aparece en el control diario.
     */
    const { scheduleId } = await facturaConAgenda();
    await expect(
      confirmPayment(escenario.admin, {
        scheduleId,
        effectiveDate: '2026-09-09',
        paymentMethod: 'DEBITO_AUTOMATICO',
      }),
    ).resolves.toBeTruthy();

    // El pago quedó registrado.
    const agenda = await prisma.paymentSchedule.findUniqueOrThrow({ where: { id: scheduleId } });
    expect(agenda.status).toBe('PAGADO');
    expect(await prisma.paymentEvent.count({ where: { kind: 'CONFIRMACION' } })).toBe(1);

    // Y no se publicó.
    expect(await prisma.integrationOutbox.count({ where: { tipo: 'PAGO_PROVEEDOR' } })).toBe(0);

    // Pero el motivo está escrito, no perdido.
    const auditoria = await prisma.auditLog.findFirstOrThrow({
      where: { action: 'pago.confirmado' },
      orderBy: { createdAt: 'desc' },
    });
    const after = auditoria.after as { contabilidadSinPublicar?: string | null };
    expect(after.contabilidadSinPublicar).toContain('DEBITO_AUTOMATICO');
  });

  it('una cancelación de agenda NO se publica como pago', async () => {
    /*
     * `PaymentEvent` guarda también CANCELACION y REPROGRAMACION, que son
     * decisiones sobre la agenda y no plata que se movió. Publicarlas como
     * PAGO_PROVEEDOR le haría registrar a Contabilidad un pago que no ocurrió.
     */
    const { scheduleId } = await facturaConAgenda();
    const { cancelPayment } = await import('@/lib/services/payments');
    await cancelPayment(escenario.admin, scheduleId, 'La compra se anuló con el proveedor.');

    expect(await prisma.paymentEvent.count({ where: { kind: 'CANCELACION' } })).toBe(1);
    expect(await prisma.integrationOutbox.count({ where: { tipo: 'PAGO_PROVEEDOR' } })).toBe(0);
  });
});

describe('la anulación de un comprobante', () => {
  beforeEach(async () => {
    await limpiarBase();
    escenario = await sembrarEscenario();
    encender();
  });
  afterEach(apagar);

  it('al anular queda su evento, con el motivo, válido contra el contrato', async () => {
    const { documentId } = await facturaConAgenda();
    await voidDocument(escenario.admin, documentId, 'Se cargó dos veces por error del operador.');

    const fila = await prisma.integrationOutbox.findFirstOrThrow({
      where: { tipo: 'COMPROBANTE_ANULADO' },
    });
    expect(fila.eventKey).toBe(`compras:anulacion:${documentId}:0`);
    expect(problemasDelSobre(fila.sobre)).toEqual([]);

    const sobre = fila.sobre as unknown as {
      metadatos: { fechaEconomica: string; dependeDe?: string[] };
      contenido: {
        documentoId: string;
        motivo: string;
        comprobanteTipo: string;
        emitidoOriginalmente: string | null;
      };
    };
    expect(sobre.contenido.documentoId).toBe(documentId);
    expect(sobre.contenido.motivo).toContain('dos veces');
    expect(sobre.contenido.comprobanteTipo).toBe('FACTURA');
    expect(sobre.contenido.emitidoOriginalmente).toBe('2026-08-10');
    expect(sobre.metadatos.dependeDe).toEqual([`compras:doc:${documentId}:0`]);
  });

  it('la fecha económica es la de la ANULACIÓN, no la de emisión', async () => {
    /*
     * Anular es un hecho de hoy. Con la fecha de emisión, la anulación de una
     * factura de agosto caería en el control diario de agosto, que ya se cerró
     * y ya se informó.
     */
    const { documentId } = await facturaConAgenda();
    await voidDocument(escenario.admin, documentId, 'Motivo suficiente para anular.');

    const fila = await prisma.integrationOutbox.findFirstOrThrow({
      where: { tipo: 'COMPROBANTE_ANULADO' },
    });
    const meta = (fila.sobre as unknown as { metadatos: { fechaEconomica: string } }).metadatos;
    const doc = await prisma.document.findUniqueOrThrow({ where: { id: documentId } });

    expect(meta.fechaEconomica).toBe(doc.voidedAt!.toISOString().slice(0, 10));
    expect(meta.fechaEconomica).not.toBe('2026-08-10');
  });

  it('los dos tipos entran en el control diario, que antes no los veía', async () => {
    /*
     * El cierre del hueco que encontró Contabilidad. Antes estos dos tipos
     * estaban en la lista del control y nadie los emitía, así que el control
     * los filtraba por tener cero operaciones y el pago no aparecía en ninguna
     * parte.
     */
    const { documentId, scheduleId } = await facturaConAgenda();
    await confirmPayment(escenario.admin, {
      scheduleId,
      effectiveDate: '2026-09-09',
      paymentMethod: 'TRANSFERENCIA',
    });
    const otra = await facturaConAgenda();
    await voidDocument(escenario.admin, otra.documentId, 'Anulada para la prueba del control.');

    const sucursal = (
      await prisma.integrationOutbox.findFirstOrThrow({ where: { tipo: 'PAGO_PROVEEDOR' } })
    ).sobre as unknown as { metadatos: { sucursal: string | null; fechaEconomica: string } };

    const pago = await prisma.$transaction((tx) =>
      encolarControlDiario(tx, '2026-09-09', sucursal.metadatos.sucursal, 1, 'COMPRAS'),
    );
    expect(pago.encolado).toBe(true);

    const control = await prisma.integrationOutbox.findFirstOrThrow({
      where: { tipo: 'CONTROL_CONCILIACION' },
    });
    const tipos = (
      control.sobre as unknown as { contenido: { operaciones: { tipo: string }[] } }
    ).contenido.operaciones.map((o) => o.tipo);
    expect(tipos).toContain('PAGO_PROVEEDOR');
    expect(problemasDelSobre(control.sobre)).toEqual([]);
    void documentId;
  });

  it('el circuito completo se firma y el receptor lo acepta, sin duplicar asientos', async () => {
    const { documentId, scheduleId } = await facturaConAgenda();
    await confirmPayment(escenario.admin, {
      scheduleId,
      effectiveDate: '2026-09-09',
      paymentMethod: 'TRANSFERENCIA',
    });
    await voidDocument(escenario.admin, documentId, 'Anulada después de pagada, para la prueba.');

    const contabilidad = contabilidadDeJuguete();
    const resumen = await enviarPendientes({ hacerFetch: contabilidad.fake });

    // Factura, pago y anulación.
    expect(resumen.enviados).toBe(3);
    expect(resumen.revision).toBe(0);
    expect(contabilidad.pedidos.filter((p) => p.status !== 200)).toEqual([]);
    expect(contabilidad.pedidos.map((p) => p.tipo).sort()).toEqual([
      'COMPROBANTE_ANULADO',
      'FACTURA_PROVEEDOR',
      'PAGO_PROVEEDOR',
    ]);
    expect(contabilidad.asientos()).toBe(3);
  });
});
