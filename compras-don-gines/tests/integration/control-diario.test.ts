import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { prisma } from '@/lib/db';
import { confirmDocument, createDocument } from '@/lib/services/documents';
import { encolarControlDiario, diasSinControl } from '@/lib/services/contabilidad/control-diario';
import { problemasDelSobre } from '../ayudas/contrato-contabilidad';
import { limpiarBase, sembrarEscenario, type Escenario } from './ayudas';

/**
 * El control diario de conciliación de Compras.
 *
 * Contabilidad no puede saber si le falta algo: una factura que nunca sale de
 * nuestra bandeja no deja un hueco visible del otro lado, simplemente no está.
 * El silencio y el «no hubo movimiento» se ven idénticos. Este evento es lo
 * que los distingue, y por eso su control de integridad queda CON_ERRORES
 * mientras no llegue.
 *
 * Lo que se prueba acá es que el sobre **valide contra el contrato real** —el
 * mismo archivo que usa Contabilidad— y que informe lo que no se envió, que es
 * lo único que hace útil a un control.
 */

let escenario: Escenario;

beforeEach(async () => {
  await limpiarBase();
  escenario = await sembrarEscenario();
  process.env.CONTABILIDAD_EVENTOS_URL = 'https://contabilidad.example.invalid';
  process.env.CONTABILIDAD_AMBIENTE = 'homologacion';
  process.env.CONTABILIDAD_CLAVE_DE_ENVIO = 'clave-de-prueba-0123456789abcdef';
  process.env.CONTABILIDAD_SECRETO_COMPRAS = 'secreto-de-prueba-compras-0123456789abcdef';
});

afterEach(() => {
  delete process.env.CONTABILIDAD_EVENTOS_URL;
  delete process.env.CONTABILIDAD_AMBIENTE;
  delete process.env.CONTABILIDAD_CLAVE_DE_ENVIO;
  delete process.env.CONTABILIDAD_SECRETO_COMPRAS;
});

const FECHA = '2026-08-25';

async function facturaConfirmada(numero: string) {
  const doc = await createDocument(escenario.admin, escenario.sucursales.devoto);
  await confirmDocument(escenario.admin, {
    documentId: doc.id,
    supplierId: escenario.proveedorErrecaldeId,
    docType: 'FACTURA',
    letter: 'A',
    pointOfSale: '0003',
    number: numero,
    issueDate: FECHA,
    printed: {
      netTotal: '10000.00',
      ivaTotal: '2100.00',
      perceptionsTotal: '0',
      total: '12100.00',
      lineCount: 1,
    },
    items: [
      {
        lineNumber: 1,
        supplierCode: 'ART-00758',
        description: 'QUESO SARDO BLOQUE',
        quantity: '1',
        unit: 'KG' as const,
        unitNetPrice: '10000.00',
        grossSubtotal: '10000.00',
        discountPct: '0',
        ivaRate: '0.21',
      },
    ],
    payment: { dueDate: '2026-09-25', paymentMethod: 'TRANSFERENCIA', notes: null },
  });
  return doc.id;
}

/** La sucursal tal como viaja en los sobres, para pedir el control de ella. */
async function sucursalDeLosSobres(): Promise<string | null> {
  const fila = await prisma.integrationOutbox.findFirst({
    where: { tipo: 'FACTURA_PROVEEDOR' },
  });
  const meta = (fila?.sobre as { metadatos?: { sucursal?: string | null } })?.metadatos;
  return meta?.sucursal ?? null;
}

describe('el sobre del control vale contra el contrato real', () => {
  it('valida sin un solo problema', async () => {
    await facturaConfirmada('00099101');
    const sucursal = await sucursalDeLosSobres();

    await prisma.$transaction(async (tx) => {
      const r = await encolarControlDiario(tx, FECHA, sucursal);
      expect(r.encolado).toBe(true);
      expect(r.operaciones).toBe(1);
    });

    const control = await prisma.integrationOutbox.findFirst({
      where: { tipo: 'CONTROL_CONCILIACION' },
    });
    expect(control).not.toBeNull();
    expect(problemasDelSobre(control!.sobre)).toEqual([]);
  });

  it('la clave no lleva el reloj, así que dos llamadas no son dos controles', async () => {
    /*
     * Una clave con la hora adentro es una clave distinta en cada reintento, y
     * entonces no deduplica nada: Contabilidad recibiría un control nuevo por
     * cada intento en vez de reconocer el mismo.
     */
    await facturaConfirmada('00099102');
    const sucursal = await sucursalDeLosSobres();

    await prisma.$transaction((tx) => encolarControlDiario(tx, FECHA, sucursal));
    await prisma.$transaction((tx) => encolarControlDiario(tx, FECHA, sucursal));

    const controles = await prisma.integrationOutbox.findMany({
      where: { tipo: 'CONTROL_CONCILIACION' },
    });
    expect(controles).toHaveLength(1);
    expect(controles[0].eventKey).not.toMatch(/\d{2}:\d{2}/);
    expect(controles[0].eventKey).toContain(FECHA);
  });

  it('una generación nueva sí es otra foto del mismo día', async () => {
    await facturaConfirmada('00099103');
    const sucursal = await sucursalDeLosSobres();
    await prisma.$transaction((tx) => encolarControlDiario(tx, FECHA, sucursal, 1));
    await prisma.$transaction((tx) => encolarControlDiario(tx, FECHA, sucursal, 2));
    const controles = await prisma.integrationOutbox.findMany({
      where: { tipo: 'CONTROL_CONCILIACION' },
    });
    expect(controles).toHaveLength(2);
  });
});

describe('qué informa, que es lo que lo hace útil', () => {
  it('informa las operaciones con su estado, incluidas las que no se enviaron', async () => {
    /*
     * Informar sólo lo enviado convertiría el control en un espejo de lo que
     * Contabilidad ya tiene. Lo único que importa es lo que NO llegó.
     */
    await facturaConfirmada('00099104');
    const sucursal = await sucursalDeLosSobres();

    await prisma.integrationOutbox.updateMany({
      where: { tipo: 'FACTURA_PROVEEDOR' },
      data: { estado: 'AGOTADO', ultimoError: 'Contabilidad no contestó' },
    });

    await prisma.$transaction((tx) => encolarControlDiario(tx, FECHA, sucursal));
    const control = await prisma.integrationOutbox.findFirst({
      where: { tipo: 'CONTROL_CONCILIACION' },
    });
    const contenido = (control!.sobre as { contenido: { operaciones: { estadoEnvio: string; motivo?: string }[] } })
      .contenido;

    expect(contenido.operaciones).toHaveLength(1);
    expect(contenido.operaciones[0].estadoEnvio).toBe('ERROR');
    expect(contenido.operaciones[0].motivo).toContain('no contestó');
    expect(problemasDelSobre(control!.sobre)).toEqual([]);
  });

  it('totaliza por tipo, y no informa los tipos sin una sola operación', async () => {
    await facturaConfirmada('00099105');
    await facturaConfirmada('00099106');
    const sucursal = await sucursalDeLosSobres();

    await prisma.$transaction((tx) => encolarControlDiario(tx, FECHA, sucursal));
    const control = await prisma.integrationOutbox.findFirst({
      where: { tipo: 'CONTROL_CONCILIACION' },
    });
    const totales = (control!.sobre as { contenido: { totales: { porTipo: { tipo: string; operaciones: number; importe: string }[] } } })
      .contenido.totales;

    expect(totales.porTipo).toHaveLength(1);
    expect(totales.porTipo[0].tipo).toBe('FACTURA_PROVEEDOR');
    expect(totales.porTipo[0].operaciones).toBe(2);
    // Dos facturas de 12.100: el control suma lo que se generó.
    expect(totales.porTipo[0].importe).toBe('24200.00');
  });

  it('un día sin operaciones SÍ genera control, y va vacío', async () => {
    /*
     * Esta prueba decía lo contrario, y la decisión que fijaba estaba mal.
     *
     * Mi razonamiento era que un control vacío no agrega información. Es falso:
     * agrega «estoy vivo y ese día no hubo nada», que es exactamente lo que un
     * control de integridad necesita para no confundir «no hubo movimiento» con
     * «el origen se cayó». Lo pidió Contabilidad después de la prueba conjunta,
     * con el mismo argumento con el que yo había justificado que el control
     * exista.
     */
    const r = await prisma.$transaction((tx) => encolarControlDiario(tx, '2026-01-01', null));
    expect(r.encolado).toBe(true);
    expect(r.operaciones).toBe(0);

    const fila = await prisma.integrationOutbox.findFirstOrThrow({
      where: { tipo: 'CONTROL_CONCILIACION' },
    });
    const c = (
      fila.sobre as unknown as {
        contenido: { operaciones: unknown[]; totales: { porTipo: unknown[] } };
      }
    ).contenido;
    expect(c.operaciones).toEqual([]);
    expect(c.totales.porTipo).toEqual([]);
    // Y vacío igual tiene que validar contra el contrato.
    expect(problemasDelSobre(fila.sobre)).toEqual([]);
  });
});

describe('qué días quedaron sin control', () => {
  it('incluye el día con operaciones y los días quietos de la ventana', async () => {
    /*
     * Antes esta prueba esperaba UN día: el de la factura. Ahora también vienen
     * los días quietos, porque un día sin operaciones manda control vacío.
     *
     * Lo que sí está acotado es cuántos: los días quietos se informan sólo
     * dentro de la ventana reciente —31 días por omisión—, mientras los días
     * CON operaciones van siempre, por viejos que sean. Sin ese corte, la
     * primera corrida sobre una base con historia mandaba un control por cada
     * día desde la primera operación: lo medí y daban 129.
     */
    await facturaConfirmada('00099107');
    const pendientes = await diasSinControl('2026-12-31');

    // El día de la factura está, aunque quede fuera de la ventana.
    expect(pendientes.map((p) => p.fecha)).toContain(FECHA);
    // Todos arrancan en la generación 1.
    expect(pendientes.every((p) => p.generacion === 1)).toBe(true);
    // Y la cantidad está acotada por la ventana, no por la historia.
    expect(pendientes.length).toBeLessThanOrEqual(33);
    expect(pendientes.length).toBeGreaterThan(1);
  });

  it('un día ya controlado no se repite', async () => {
    await facturaConfirmada('00099108');
    const sucursal = await sucursalDeLosSobres();
    await prisma.$transaction((tx) => encolarControlDiario(tx, FECHA, sucursal));

    const pendientes = await diasSinControl('2026-12-31');
    expect(pendientes.map((p) => p.fecha)).not.toContain(FECHA);
  });

  it('un día ya controlado VUELVE con generación 2 si aparece una operación nueva', async () => {
    /*
     * El hueco que encontró Contabilidad en la prueba conjunta. Una factura de
     * ayer confirmada hoy, sobre un día ya controlado, no se informaba nunca:
     * del otro lado quedaba como NO_INFORMADA_POR_ORIGEN y nadie podía
     * cerrarla.
     *
     * Ahora el control recuerda QUÉ CLAVES informó, así que una clave que no
     * estaba en la foto anterior dispara una foto nueva, con generación mayor.
     * La generación va en la clave del control, así que no choca con la
     * anterior y Contabilidad se queda con la última.
     */
    await facturaConfirmada('00099109');
    const sucursal = await sucursalDeLosSobres();
    await prisma.$transaction((tx) => encolarControlDiario(tx, FECHA, sucursal));
    expect((await diasSinControl('2026-12-31')).map((p) => p.fecha)).not.toContain(FECHA);

    // Y ahora llega una operación del mismo día, después del control.
    await facturaConfirmada('00099110');

    const pendientes = await diasSinControl('2026-12-31');
    const delDia = pendientes.filter((p) => p.fecha === FECHA);
    expect(delDia).toHaveLength(1);
    expect(delDia[0].generacion).toBe(2);
  });
});

describe('el envío inmediato al confirmar', () => {
  /*
   * Apagado por omisión a propósito: encendido siempre, haría no determinista
   * todo lo que mire la bandeja justo después de confirmar, empezando por las
   * pruebas con las que Contabilidad valida el contrato.
   */
  it('apagado, el evento espera en la bandeja', async () => {
    delete process.env.CONTABILIDAD_ENVIO_INMEDIATO;
    await facturaConfirmada('00099201');
    const fila = await prisma.integrationOutbox.findFirst({ where: { tipo: 'FACTURA_PROVEEDOR' } });
    expect(fila?.estado).toBe('PENDIENTE');
    expect(fila?.intentos).toBe(0);
  });

  it('encendido, se intenta enseguida y el intento queda registrado', async () => {
    /*
     * El destino de prueba no existe, así que el intento falla: lo que importa
     * es que se haya INTENTADO sin que nadie llamara a la ruta, y que el fallo
     * no haya roto el guardado de la factura.
     */
    process.env.CONTABILIDAD_ENVIO_INMEDIATO = '1';
    const documentId = await facturaConfirmada('00099202');

    const guardada = await prisma.document.findUnique({ where: { id: documentId } });
    expect(guardada?.status).toBe('VALIDADO');

    await new Promise((r) => setTimeout(r, 1500));
    const fila = await prisma.integrationOutbox.findFirst({ where: { tipo: 'FACTURA_PROVEEDOR' } });
    expect(fila?.intentos ?? 0).toBeGreaterThan(0);
    delete process.env.CONTABILIDAD_ENVIO_INMEDIATO;
  });
});
