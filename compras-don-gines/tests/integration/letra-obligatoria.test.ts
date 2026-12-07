import { describe, it, expect, beforeEach } from 'vitest';
import { prisma } from '@/lib/db';
import { ValidationError } from '@/lib/errors';
import { confirmDocument, createDocument } from '@/lib/services/documents';
import { limpiarBase, sembrarEscenario, type Escenario } from './ayudas';

/**
 * La letra del comprobante, exigida en el servidor.
 *
 * La pantalla ya marca el campo y no deja seguir. Este archivo prueba la otra
 * mitad, que es la que importa cuando la pantalla no está: una pantalla vieja
 * en caché, un script, alguien probando la API. El camino existía y estaba
 * abierto —`Document.letter` es nulable y nada lo exigía— así que una factura
 * sin letra se confirmaba, quedaba bien en Compras, y se trababa en
 * Contabilidad sin crédito fiscal y sin costo.
 *
 * Y la otra mitad de la regla: **el remito sigue su camino sin letra**. No es
 * una excepción tolerada, es que no es un comprobante fiscal.
 */

let escenario: Escenario;

beforeEach(async () => {
  await limpiarBase();
  escenario = await sembrarEscenario();
});

const RENGLON = {
  lineNumber: 1,
  supplierCode: 'ART-00758',
  description: 'QUESO SARDO BLOQUE',
  quantity: '2',
  unit: 'KG' as const,
  unitNetPrice: '10000.00',
  grossSubtotal: '20000.00',
  discountPct: '0',
  ivaRate: '0.21',
};

const PIE = {
  netTotal: '20000.00',
  ivaTotal: '4200.00',
  perceptionsTotal: '0',
  total: '24200.00',
  lineCount: 1,
};

function entrada(documentId: string, extra: Record<string, unknown>) {
  return {
    documentId,
    supplierId: escenario.proveedorErrecaldeId,
    pointOfSale: '0003',
    number: '00099001',
    issueDate: '2026-08-25',
    printed: PIE,
    items: [RENGLON],
    payment: { dueDate: '2026-09-25', paymentMethod: 'TRANSFERENCIA', notes: null },
    ...extra,
  } as Parameters<typeof confirmDocument>[1];
}

describe('1. una factura sin letra no se confirma, y el borrador queda', () => {
  it('el servidor la rechaza y dice dónde mirar', async () => {
    const doc = await createDocument(escenario.admin, escenario.sucursales.devoto);

    await expect(
      confirmDocument(escenario.admin, entrada(doc.id, { docType: 'FACTURA', letter: null })),
    ).rejects.toThrow(ValidationError);

    await expect(
      confirmDocument(escenario.admin, entrada(doc.id, { docType: 'FACTURA', letter: '  ' })),
    ).rejects.toThrow(/al lado del número/);
  });

  it('y el comprobante sigue en borrador, sin renglones a medio escribir', async () => {
    /*
     * Esto es lo que hace que el freno sea usable: el rechazo no deja el
     * comprobante en un estado intermedio. Quien carga completa la letra y
     * vuelve a confirmar sobre el mismo borrador.
     */
    const doc = await createDocument(escenario.admin, escenario.sucursales.devoto);
    await expect(
      confirmDocument(escenario.admin, entrada(doc.id, { docType: 'FACTURA', letter: null })),
    ).rejects.toThrow(ValidationError);

    const guardado = await prisma.document.findUnique({
      where: { id: doc.id },
      include: { items: true },
    });
    expect(guardado?.status).toBe('BORRADOR');
    expect(guardado?.items).toHaveLength(0);
    expect(guardado?.letter).toBeNull();
  });
});

describe('2. completada la letra, la misma factura se confirma', () => {
  it('sobre el mismo borrador, sin volver a empezar', async () => {
    const doc = await createDocument(escenario.admin, escenario.sucursales.devoto);

    await expect(
      confirmDocument(escenario.admin, entrada(doc.id, { docType: 'FACTURA', letter: null })),
    ).rejects.toThrow(ValidationError);

    const resultado = await confirmDocument(
      escenario.admin,
      entrada(doc.id, { docType: 'FACTURA', letter: 'A' }),
    );
    expect(resultado.documentId).toBe(doc.id);

    const guardado = await prisma.document.findUnique({ where: { id: doc.id } });
    expect(guardado?.status).toBe('VALIDADO');
    expect(guardado?.letter).toBe('A');
  });

  it('la letra se guarda sin espacios y en mayúscula', async () => {
    const doc = await createDocument(escenario.admin, escenario.sucursales.devoto);
    await confirmDocument(escenario.admin, entrada(doc.id, { docType: 'FACTURA', letter: ' b ' }));
    const guardado = await prisma.document.findUnique({ where: { id: doc.id } });
    expect(guardado?.letter).toBe('B');
  });
});

describe('3. el remito sigue su flujo, sin letra', () => {
  it('se confirma igual que antes', async () => {
    /*
     * El remito no es un comprobante fiscal: mueve mercadería y deja el dinero
     * para la factura. Pedirle letra sería mandar a inventar un dato que el
     * papel no trae.
     */
    const doc = await createDocument(escenario.admin, escenario.sucursales.devoto);
    const resultado = await confirmDocument(
      escenario.admin,
      entrada(doc.id, { docType: 'REMITO', letter: null }),
    );
    expect(resultado.documentId).toBe(doc.id);

    const guardado = await prisma.document.findUnique({ where: { id: doc.id } });
    expect(guardado?.status).toBe('VALIDADO');
    expect(guardado?.docType).toBe('REMITO');
    expect(guardado?.letter).toBeNull();
  });
});
