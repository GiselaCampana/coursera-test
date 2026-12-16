import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { prisma } from '@/lib/db';
import { limpiarBase, sembrarEscenario, type Escenario } from './ayudas';
import { confirmDocument, createDocument } from '@/lib/services/documents';
import {
  anotarCostosDeFactura,
  anotarCargaInicial,
  bandejaDeCostos,
  vistaPreviaDeCargaInicial,
} from '@/lib/services/ventas/costos';
import { claveDeCosto, decisionPorResultado } from '@/lib/services/ventas/contrato';
import { Decimal } from '@/lib/money';

/**
 * **El costo de cada artículo hacia Ventas y Caja, con el contrato real.**
 *
 * `compras.catalogo` v1, leído del código de Ventas: sobre de ocho campos,
 * clave UUID, contenido estricto de cinco claves y un costo por PLU y versión.
 *
 * Lo que se mide acá:
 *
 *  - Una factura confirmada deja **un** costo por artículo, con la versión que
 *    le toca, y volver a confirmarla no agrega otra versión del mismo costo.
 *  - Lo que no se puede publicar queda **pendiente con su motivo**, nunca
 *    publicado a medias: PLU no numérico, unidad distinta, costo no positivo.
 *  - La carga inicial manda el último costo vigente con su fecha vieja en
 *    `vigente_desde` y emitido **hoy**, porque Ventas rechaza lo emitido antes
 *    del punto de corte de la conexión.
 *  - Nada sale a la red: el envío real está apagado.
 */

let escenario: Escenario;

beforeEach(async () => {
  await limpiarBase();
  escenario = await sembrarEscenario();
});

afterEach(() => {
  vi.unstubAllEnvs();
});

async function articulo(plu: string, unidad: 'KG' | 'UNIT' = 'KG') {
  /*
   * Vinculado al maestro de Ventas, porque sin vínculo no se publica nada.
   * Lo que se prueba acá es la forma del costo; el vínculo tiene su archivo.
   * El identificador de Ventas es distinto del código interno a propósito.
   */
  return prisma.product.create({
    data: {
      ventasArticuloId: `ventas-${plu}`,
      ventasPlu: Number(plu) || 1,
      ventasVinculo: 'VINCULADO',
      internalCode: plu,
      normalizedName: `ARTICULO FICTICIO ${plu}`,
      purchaseUnit: unidad,
      saleMode: 'AL_CORTE',
      active: true,
      targetMarginPct: '0.45',
      marginBasis: 'SOBRE_COSTO',
      cashDiscountPct: '0',
      roundingRule: 'NEAREST_100',
    },
  });
}

let numero = 80000;

async function factura(opciones: {
  branchId?: string;
  renglones: { productId: string; cantidad: string; precio: string; unidad?: 'KG' | 'UNIT' }[];
  modalidad?: 'GENERAL' | 'ENTREGA_DIRECTA';
  numero?: string;
  documentId?: string;
  fecha?: string;
  vencimiento?: string;
}) {
  const borrador = opciones.documentId
    ? { id: opciones.documentId }
    : await createDocument(escenario.admin, opciones.branchId ?? escenario.sucursales.devoto);
  const neto = opciones.renglones.reduce(
    (acc, r) => acc.plus(new Decimal(r.cantidad).mul(r.precio)),
    new Decimal(0),
  );
  const iva = neto.mul('0.21');
  return confirmDocument(escenario.admin, {
    documentId: borrador.id,
    supplierId: escenario.proveedorId,
    docType: 'FACTURA',
    letter: 'A',
    purchaseMode: opciones.modalidad,
    pointOfSale: '0004',
    number: opciones.numero ?? String(numero++),
    issueDate: opciones.fecha ?? '2026-09-24',
    printed: {
      netTotal: neto.toFixed(2),
      ivaTotal: iva.toFixed(2),
      total: neto.plus(iva).toFixed(2),
    },
    items: opciones.renglones.map((r, i) => ({
      lineNumber: i + 1,
      supplierCode: `X${i + 1}`,
      description: `ARTICULO FICTICIO ${i + 1}`,
      quantity: r.cantidad,
      unit: r.unidad ?? ('KG' as const),
      unitNetPrice: r.precio,
      discountPct: '0',
      ivaRate: '0.21',
      productId: r.productId,
      matchMethod: 'MANUAL',
      clasificacion: 'MERCADERIA' as const,
      expenseKind: null,
    })),
    payment: {
      dueDate: opciones.vencimiento ?? '2026-10-24',
      paymentMethod: 'TRANSFERENCIA',
      notes: null,
    },
  });
}

/* ========================================================================== *
 * El sobre, contra el contrato real
 * ========================================================================== */

describe('el sobre que espera Ventas', () => {
  it('una factura deja un costo por artículo, con el sobre exacto del contrato', async () => {
    const p = await articulo('9601');
    const r = await factura({ renglones: [{ productId: p.id, cantidad: '10', precio: '9200' }] });

    const filas = await prisma.ventasCostPublication.findMany();
    expect(filas.length).toBe(1);
    const fila = filas[0]!;
    expect(fila.plu).toBe(9601);
    expect(fila.version).toBe(1);
    expect(fila.origen).toBe('COMPRA');
    expect(fila.documentId).toBe(r.documentId);
    expect(fila.estado, 'anotado, no enviado').toBe('PENDIENTE');

    const sobre = fila.sobre as Record<string, unknown>;
    expect(Object.keys(sobre).sort()).toEqual(
      ['ambiente', 'clave', 'contenido', 'contrato', 'emitidoEn', 'sintetico', 'tipo', 'version'],
    );
    expect(sobre.contrato).toBe('compras.catalogo');
    expect(sobre.version).toBe(1);
    expect(sobre.tipo).toBe('COSTO');
    expect(sobre.sintetico).toBe(true);
    expect(String(sobre.clave)).toMatch(/^[0-9a-f-]{36}$/i);

    const contenido = sobre.contenido as Record<string, unknown>;
    expect(Object.keys(contenido).sort()).toEqual([
      'costo',
      'marcaje_previsto',
      'plu',
      'version',
      'vigente_desde',
    ]);
    expect(contenido.plu).toBe(9601);
    expect(contenido.version).toBe(1);
    expect(String(contenido.costo)).toMatch(/^\d{1,14}(\.\d{1,4})?$/);
    expect(contenido.marcaje_previsto, 'no se inventa el marcaje').toBe(null);
    expect(String(contenido.vigente_desde).slice(0, 10)).toBe('2026-09-24');
  });

  it('la clave es determinista: el mismo costo reintentado lleva la misma', async () => {
    const p = await articulo('9602');
    await factura({ renglones: [{ productId: p.id, cantidad: '5', precio: '1000' }] });
    const fila = await prisma.ventasCostPublication.findFirstOrThrow();
    expect(fila.publicacionId).toBe(claveDeCosto(p.id, 1));
    expect(claveDeCosto(p.id, 1)).toBe(claveDeCosto(p.id, 1));
    expect(claveDeCosto(p.id, 1)).not.toBe(claveDeCosto(p.id, 2));
  });

  it('publica el costo comercial y guarda el neto al lado', async () => {
    /*
     * El costo comercial —neto con bonificaciones, IVA y percepciones— es el
     * que mira un propietario para poner precio, y es el que viaja. El neto se
     * guarda porque el mismo campo de Ventas alimenta el margen sobre venta
     * neta, y ahí el término correcto es el otro.
     */
    const p = await articulo('9603');
    const r = await factura({ renglones: [{ productId: p.id, cantidad: '10', precio: '9200' }] });
    const item = await prisma.documentItem.findFirstOrThrow({ where: { documentId: r.documentId } });
    const fila = await prisma.ventasCostPublication.findFirstOrThrow();

    expect(fila.costo.toFixed(4), '9.200 + 21 % de IVA').toBe('11132.0000');
    expect(fila.costo.toFixed(4)).toBe(new Decimal(item.unitCost.toString()).toFixed(4));
    expect(fila.costoNeto?.toFixed(4), 'el neto, guardado y sin publicar').toBe('9200.0000');

    const contenido = (fila.sobre as Record<string, unknown>).contenido as Record<string, unknown>;
    expect(contenido.costo, 'lo que viaja es el comercial').toBe('11132.0000');
    expect(Object.keys(contenido), 'y el contenido sigue teniendo cinco claves').toHaveLength(5);
  });
});

/* ========================================================================== *
 * Versiones
 * ========================================================================== */

describe('un costo versionado por PLU', () => {
  it('la segunda factura del mismo artículo publica la versión 2', async () => {
    const p = await articulo('9610');
    await factura({ numero: '81001', renglones: [{ productId: p.id, cantidad: '10', precio: '9200' }] });
    await factura({ numero: '81002', renglones: [{ productId: p.id, cantidad: '10', precio: '10120' }] });

    const filas = await prisma.ventasCostPublication.findMany({ orderBy: { version: 'asc' } });
    expect(filas.map((f) => f.version)).toEqual([1, 2]);
    expect(filas[0]!.publicacionId).not.toBe(filas[1]!.publicacionId);
  });

  it('anotar dos veces la misma factura no agrega otra versión', async () => {
    const p = await articulo('9611');
    const r = await factura({
      numero: '81010',
      renglones: [{ productId: p.id, cantidad: '10', precio: '9200' }],
    });
    const segunda = await anotarCostosDeFactura(prisma, r.documentId);
    expect(segunda.publicados.length).toBe(0);
    expect(segunda.pendientes[0]!.motivo).toBe('YA_PUBLICADO');
    expect(await prisma.ventasCostPublication.count()).toBe(1);
  });
});

/* ========================================================================== *
 * Lo que no se publica
 * ========================================================================== */

describe('lo que queda pendiente, con su motivo', () => {
  it('un artículo sin vínculo con Ventas no se publica', async () => {
    const p = await articulo('9630');
    await prisma.product.update({
      where: { id: p.id },
      data: { ventasArticuloId: null, ventasPlu: null, ventasVinculo: 'PENDIENTE' },
    });
    await factura({ renglones: [{ productId: p.id, cantidad: '10', precio: '9200' }] });
    expect(await prisma.ventasCostPublication.count(), 'publicar no da de alta nada').toBe(0);
  });

  it('una unidad distinta a la del artículo no se convierte sola', async () => {
    /*
     * Confirmar ya frena el caso —«viene en kilos y el artículo se lleva en
     * unidades»—, así que la discrepancia se fabrica después: el artículo pasa
     * a unidades con el renglón ya guardado en kilos. La publicación tiene que
     * frenarlo igual, sin convertir nada por su cuenta.
     */
    const p = await articulo('9620');
    const r = await factura({ renglones: [{ productId: p.id, cantidad: '10', precio: '9200' }] });
    expect(await prisma.ventasCostPublication.count()).toBe(1);

    await prisma.product.update({ where: { id: p.id }, data: { purchaseUnit: 'UNIT' } });
    const otra = await anotarCostosDeFactura(prisma, r.documentId);
    expect(otra.publicados.length).toBe(0);
    expect(otra.pendientes[0]!.motivo).toBe('UNIDAD_DISTINTA_A_LA_DEL_ARTICULO');
    expect(await prisma.ventasCostPublication.count()).toBe(1);
  });

  it('con la anotación apagada no se escribe nada y la factura se confirma igual', async () => {
    vi.stubEnv('VENTAS_PUBLICACION_COSTOS', '0');
    const p = await articulo('9630');
    const r = await factura({ renglones: [{ productId: p.id, cantidad: '10', precio: '9200' }] });
    expect(await prisma.document.count({ where: { id: r.documentId, status: 'VALIDADO' } })).toBe(1);
    expect(await prisma.ventasCostPublication.count()).toBe(0);
  });
});

/* ========================================================================== *
 * Carga inicial
 * ========================================================================== */

describe('carga inicial del último costo vigente', () => {
  it('la vista previa trae el último costo por artículo, con fecha y comprobante', async () => {
    const p = await articulo('9640');
    await factura({
      numero: '82001',
      fecha: '2026-08-01',
      renglones: [{ productId: p.id, cantidad: '10', precio: '8000' }],
    });
    await factura({
      numero: '82002',
      fecha: '2026-09-01',
      renglones: [{ productId: p.id, cantidad: '10', precio: '9000' }],
    });
    /* Las dos facturas ya publicaron su costo: la carga inicial no repite. */
    const vista = await vistaPreviaDeCargaInicial();
    expect(vista.filas.length).toBe(1);
    expect(vista.filas[0]!.plu).toBe('9640');
    expect(vista.filas[0]!.fecha.slice(0, 10)).toBe('2026-09-01');
    expect(vista.filas[0]!.comprobante).toBe('0004-82002');
    expect(vista.filas[0]!.pendientePor).toBe('YA_PUBLICADO');
    expect(vista.filas[0]!.baseDelCosto).toBe('COSTO_DEL_HISTORIAL');
    expect(vista.filas[0]!.costo, 'el comercial, igual que en una compra nueva: 9.000 + 21 %').toBe('10890.0000');
    expect(vista.filas[0]!.costoNeto, 'y el neto, con su renglón a la vista').toBe('9000.0000');
    expect(vista.publicables).toBe(0);
  });

  it('un costo histórico sin publicar sale con su fecha vieja y emitido hoy', async () => {
    const p = await articulo('9641');
    /* Un costo que existe en el historial pero nunca se publicó a Ventas. */
    await prisma.costHistory.create({
      data: {
        productId: p.id,
        supplierId: escenario.proveedorId,
        date: new Date('2026-03-15T12:00:00Z'),
        kind: 'COMPRA',
        unitNetPrice: '7000',
        unitCost: '8470',
      },
    });

    const vista = await vistaPreviaDeCargaInicial();
    expect(vista.publicables).toBe(1);
    expect(vista.filas[0]!.baseDelCosto).toBe('COSTO_DEL_HISTORIAL');
    expect(
      vista.filas[0]!.costoNeto,
      'sin su renglón no se puede establecer el neto, y no se inventa',
    ).toBe(null);

    const r = await anotarCargaInicial();
    expect(r.publicados.length).toBe(1);
    expect(r.publicados[0]!.version).toBe(1);

    const fila = await prisma.ventasCostPublication.findFirstOrThrow();
    expect(fila.origen).toBe('CARGA_INICIAL');
    expect(fila.documentId).toBe(null);
    expect(fila.costo.toFixed(4), 'el costo comercial del historial').toBe('8470.0000');
    expect(fila.costoNeto, 'sin renglón, el neto queda sin establecer').toBe(null);
    const sobre = fila.sobre as Record<string, unknown>;
    const contenido = sobre.contenido as Record<string, unknown>;
    expect(String(contenido.vigente_desde).slice(0, 10), 'la vigencia es la vieja').toBe('2026-03-15');
    expect(
      new Date(String(sobre.emitidoEn)).getTime(),
      'emitido hoy, o Ventas lo rechaza por el punto de corte',
    ).toBeGreaterThan(new Date('2026-09-01').getTime());
  });

  it('la carga inicial no vuelve a publicar lo que ya salió', async () => {
    const p = await articulo('9642');
    await prisma.costHistory.create({
      data: {
        productId: p.id,
        date: new Date('2026-03-15T12:00:00Z'),
        kind: 'COMPRA',
        unitNetPrice: '7000',
        unitCost: '8470',
      },
    });
    await anotarCargaInicial();
    const segunda = await anotarCargaInicial();
    expect(segunda.publicados.length).toBe(0);
    expect(segunda.pendientes[0]!.motivo).toBe('YA_PUBLICADO');
    expect(await prisma.ventasCostPublication.count()).toBe(1);
  });
});

/* ========================================================================== *
 * Compra general
 * ========================================================================== */

describe('compra general', () => {
  it('se confirma sin asignarle un local, con una sola factura y una sola deuda', async () => {
    const p = await articulo('9650');
    const r = await factura({
      modalidad: 'GENERAL',
      renglones: [{ productId: p.id, cantidad: '10', precio: '9200' }],
    });
    const doc = await prisma.document.findUniqueOrThrow({ where: { id: r.documentId } });
    expect(doc.purchaseMode).toBe('GENERAL');
    expect(await prisma.paymentSchedule.count({ where: { documentId: r.documentId } })).toBe(1);
    expect(await prisma.document.count({ where: { status: 'VALIDADO' } })).toBe(1);
  });

  it('la sucursal de carga no habilita un duplicado de la misma factura general', async () => {
    const p = await articulo('9651');
    await factura({
      modalidad: 'GENERAL',
      numero: '83001',
      branchId: escenario.sucursales.devoto,
      renglones: [{ productId: p.id, cantidad: '10', precio: '9200' }],
    });
    await expect(
      factura({
        modalidad: 'GENERAL',
        numero: '83001',
        branchId: escenario.sucursales.pueyrredon,
        renglones: [{ productId: p.id, cantidad: '10', precio: '9200' }],
      }),
    ).rejects.toThrow();
    expect(await prisma.document.count({ where: { status: 'VALIDADO' } })).toBe(1);
  });

  it('sin modalidad declarada sigue siendo entrega directa', async () => {
    const p = await articulo('9652');
    const r = await factura({ renglones: [{ productId: p.id, cantidad: '5', precio: '1000' }] });
    const doc = await prisma.document.findUniqueOrThrow({ where: { id: r.documentId } });
    expect(doc.purchaseMode).toBe('ENTREGA_DIRECTA');
  });
});

/* ========================================================================== *
 * La bandeja y las respuestas
 * ========================================================================== */

describe('la bandeja', () => {
  it('muestra lo anotado y dice que el envío está apagado', async () => {
    const p = await articulo('9660');
    await factura({ renglones: [{ productId: p.id, cantidad: '10', precio: '9200' }] });
    const b = await bandejaDeCostos();
    expect(b.contrato).toBe('compras.catalogo v1');
    expect(b.envioEncendido).toBe(false);
    expect(b.filas.length).toBe(1);
    expect(b.filas[0]!.estado).toBe('PENDIENTE');
  });

  it('cada respuesta de Ventas decide si se reintenta', () => {
    expect(decisionPorResultado('APLICADA')).toBe('ENVIADO');
    expect(decisionPorResultado('YA_RECIBIDA')).toBe('ENVIADO');
    expect(decisionPorResultado('EN_REVISION')).toBe('REVISION');
    expect(decisionPorResultado('IGNORADA_VERSION_ANTERIOR')).toBe('REVISION');
    expect(decisionPorResultado('RECHAZADA', 'SIN_CONEXION_ACTIVA')).toBe('REINTENTAR');
    expect(decisionPorResultado('RECHAZADA', 'FIRMA_INVALIDA')).toBe('REVISION');
    expect(decisionPorResultado('RECHAZADA', 'ANTERIOR_AL_PUNTO_DE_CORTE')).toBe('REVISION');
  });
});

/* ========================================================================== *
 * La vigencia, en hora argentina
 * ========================================================================== */

describe('desde cuándo rige el costo', () => {
  it('viaja el instante en que empezó el día de la factura en Buenos Aires', async () => {
    /*
     * La factura es del 12/12. Mandada como medianoche UTC, la ficha de
     * propietarios —que muestra en hora argentina— decía «vigente desde
     * 11/12», porque la medianoche UTC del 12 son las 21:00 del 11 acá.
     */
    const p = await articulo('9670');
    await factura({
      fecha: '2026-12-12',
      vencimiento: '2027-01-12',
      renglones: [{ productId: p.id, cantidad: '10', precio: '9200' }],
    });
    const fila = await prisma.ventasCostPublication.findFirstOrThrow();
    const contenido = (fila.sobre as Record<string, unknown>).contenido as Record<string, unknown>;

    expect(contenido.vigente_desde).toBe('2026-12-12T03:00:00.000Z');
    expect(
      new Date(String(contenido.vigente_desde)).toLocaleDateString('es-AR', {
        timeZone: 'America/Argentina/Buenos_Aires',
        day: '2-digit',
        month: '2-digit',
        year: 'numeric',
      }),
      'lo que va a leer un propietario',
    ).toBe('12/12/2026');
  });

  it('la carga inicial usa el mismo criterio para la fecha vieja', async () => {
    const p = await articulo('9671');
    await prisma.costHistory.create({
      data: {
        productId: p.id,
        supplierId: escenario.proveedorId,
        /* Un costo viejo anotado a mediodía: el día es el 15, no el 14. */
        date: new Date('2026-03-15T12:00:00Z'),
        kind: 'COMPRA',
        unitNetPrice: '7000',
        unitCost: '8470',
      },
    });
    await anotarCargaInicial();

    const fila = await prisma.ventasCostPublication.findFirstOrThrow();
    const contenido = (fila.sobre as Record<string, unknown>).contenido as Record<string, unknown>;
    expect(contenido.vigente_desde).toBe('2026-03-15T03:00:00.000Z');
  });
});

/* ========================================================================== *
 * A quién se le pone el costo: el identificador estable
 * ========================================================================== */

describe('el destino del costo', () => {
  it('con la extensión encendida viaja el identificador del maestro', async () => {
    vi.stubEnv('VENTAS_CONTRATO_COSTO_V2', '1');
    const p = await prisma.product.update({
      where: { id: (await articulo('9680')).id },
      /* Un identificador con la forma que exige el contrato de Ventas. */
      data: { ventasArticuloId: '7f3b1c20-9d44-4a1e-8b77-2c5e9a104d31' },
    });
    await factura({ renglones: [{ productId: p.id, cantidad: '10', precio: '9200' }] });

    const fila = await prisma.ventasCostPublication.findFirstOrThrow();
    const contenido = (fila.sobre as Record<string, unknown>).contenido as Record<string, unknown>;
    expect(contenido.articulo_id).toBe('7f3b1c20-9d44-4a1e-8b77-2c5e9a104d31');
    expect(contenido.costo_margen, 'los dos campos son la misma extensión').toBe('9200.0000');
    expect(contenido.plu, 'el PLU sigue viajando, informativo').toBe(9680);
  });

  it('sin la extensión el contenido queda en las cinco claves de v1', async () => {
    const p = await articulo('9681');
    await factura({ renglones: [{ productId: p.id, cantidad: '10', precio: '9200' }] });
    const fila = await prisma.ventasCostPublication.findFirstOrThrow();
    const contenido = (fila.sobre as Record<string, unknown>).contenido as Record<string, unknown>;
    expect(Object.keys(contenido).sort()).toEqual([
      'costo',
      'marcaje_previsto',
      'plu',
      'version',
      'vigente_desde',
    ]);
  });

  it('un identificador que el contrato rechazaría no se manda: queda pendiente', async () => {
    /*
     * Ventas valida `articulo_id` como UUID y rechaza el costo entero si no lo
     * es. Mandarlo sin el identificador sería volver a publicar por PLU.
     */
    vi.stubEnv('VENTAS_CONTRATO_COSTO_V2', '1');
    const p = await articulo('9682');
    const r = await factura({ renglones: [{ productId: p.id, cantidad: '10', precio: '9200' }] });
    expect(await prisma.ventasCostPublication.count()).toBe(0);

    const otra = await anotarCostosDeFactura(prisma, r.documentId);
    expect(otra.publicados.length).toBe(0);
    expect(otra.pendientes[0]!.motivo).toBe('ARTICULO_SIN_IDENTIFICADOR_VALIDO');
  });
});
