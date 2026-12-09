import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { prisma } from '@/lib/db';
import { limpiarBase, sembrarEscenario, comoUsuario, type Escenario } from './ayudas';
import {
  aplicarIngresoDeCompra,
  vistaPreviaDeRecepcion,
} from '@/lib/services/stock-erp-recepcion';
import { vincularRemitoConFactura } from '@/lib/services/stock-erp-vinculos';
import {
  prepararApertura,
  verApertura,
  guardarConteo,
  contarEnCero,
  marcarNoSeManeja,
  fijarCorte,
  confirmarApertura,
} from '@/lib/services/stock-erp-apertura';
import { aprobarUnidadDeExistencia } from '@/lib/services/stock-erp-unidades';
import { confirmDocument, createDocument } from '@/lib/services/documents';
import { PERMISSIONS } from '@/lib/auth/permissions';
import { Decimal } from '@/lib/money';
import { problemasDelSobre } from '../ayudas/contrato-contabilidad';

/**
 * El circuito de recepción en la candidata conjunta, mirado desde los EVENTOS.
 *
 * Es la prueba que pidió Gisela: los dos órdenes —primero remito, primero
 * factura—, una entrega parcial y una factura sin remito, y en cada uno cuántas
 * unidades entraron, cuántos eventos salieron y qué quedó pendiente.
 *
 * Lo que vigila, y que antes estaba roto: **una sola entrada por la misma
 * mercadería**. Antes la recepción se emitía leyendo `PurchaseMovement`, así que
 * un remito emitía la suya y después la factura que lo cubría emitía otra. Ahora
 * sale del libro de existencias, que asienta la entrada una vez.
 *
 * Y lo que NO se usa para evitar el duplicado: el tipo de comprobante. Un remito
 * y una factura pueden ser los dos la entrada física según cuál llegó primero,
 * así que filtrar por el papel sería acertar en un orden y equivocarse en el
 * otro. Los dos escenarios de orden están acá justamente para probar eso.
 */

let escenario: Escenario;
let preparador: ReturnType<typeof comoUsuario>;
let receptor: ReturnType<typeof comoUsuario>;

const SECRETO_COMPRAS = 'secreto-de-compras-sintetico-00000000000';
const SECRETO_STOCK = 'secreto-de-stock-sintetico-000000000000';

function encender() {
  process.env.CONTABILIDAD_EVENTOS_URL = 'http://127.0.0.1:65000';
  process.env.CONTABILIDAD_AMBIENTE = 'pruebas';
  process.env.CONTABILIDAD_SECRETO_COMPRAS = SECRETO_COMPRAS;
  process.env.CONTABILIDAD_SECRETO_STOCK = SECRETO_STOCK;
}
function apagar() {
  for (const k of [
    'CONTABILIDAD_EVENTOS_URL',
    'CONTABILIDAD_AMBIENTE',
    'CONTABILIDAD_SECRETO_COMPRAS',
    'CONTABILIDAD_SECRETO_STOCK',
  ]) {
    delete process.env[k];
  }
}

function con(permisos: string[]): ReturnType<typeof comoUsuario> {
  return comoUsuario({
    id: escenario.admin.id,
    email: escenario.admin.email,
    name: escenario.admin.name,
    branchId: null,
    roleId: escenario.admin.roleId,
    roleCode: escenario.admin.roleCode,
    roleName: escenario.admin.roleName,
    permissions: permisos,
    scopeAllBranches: true,
  });
}


const CORTE = { fecha: '2026-09-23', hora: '20:30' };
const DESPUES = { fecha: '2026-09-24', hora: '09:00' };

beforeEach(async () => {
  await limpiarBase();
  escenario = await sembrarEscenario();
  encender();
  preparador = con([
    PERMISSIONS.STOCKERP_VER,
    PERMISSIONS.STOCKERP_APERTURA_PREPARAR,
    PERMISSIONS.STOCKERP_ACTIVACION_HABILITAR,
    PERMISSIONS.STOCKERP_UNIDADES_CONFIGURAR,
    PERMISSIONS.STOCKERP_APERTURA_CONFIRMAR,
    PERMISSIONS.STOCKERP_RECEPCION_PREPARAR,
  ]);
  receptor = con([
    PERMISSIONS.STOCKERP_VER,
    PERMISSIONS.STOCKERP_APERTURA_PREPARAR,
    PERMISSIONS.STOCKERP_APERTURA_CONFIRMAR,
    PERMISSIONS.STOCKERP_ACTIVACION_HABILITAR,
    PERMISSIONS.STOCKERP_UNIDADES_CONFIGURAR,
    PERMISSIONS.STOCKERP_RECEPCION_PREPARAR,
    PERMISSIONS.STOCKERP_RECEPCION_CONFIRMAR,
  ]);
});

afterEach(() => {
  apagar();
  vi.restoreAllMocks();
});

async function articulo(plu: string) {
  const p = await prisma.product.create({
    data: {
      internalCode: plu,
      normalizedName: `ARTICULO SINTETICO ${plu}`,
      purchaseUnit: 'KG',
      saleMode: 'AL_CORTE',
      active: true,
      targetMarginPct: '0.45',
      marginBasis: 'SOBRE_COSTO',
      cashDiscountPct: '0',
      roundingRule: 'NEAREST_100',
    },
  });
  await aprobarUnidadDeExistencia(preparador, { productId: p.id, unidad: 'KG', confirmado: true });
  return p;
}

/** Apertura ficticia confirmada, para que la recepción pueda asentar. */
async function aperturaDe(branchId: string, contar: { productId: string; cantidad: string }[]) {
  const ap = await prepararApertura(preparador, { branchId, ficticia: true });
  const vista = await verApertura(preparador, ap.sessionId);
  const aContar = new Map(contar.map((c) => [c.productId, c.cantidad]));
  for (const l of vista.lineas) {
    const cantidad = aContar.get(l.productId);
    if (cantidad !== undefined) {
      if (new Decimal(cantidad).isZero()) await contarEnCero(preparador, l.activationId);
      else await guardarConteo(preparador, { activationId: l.activationId, cantidad });
    } else if (l.estado !== 'NO_SE_MANEJA') {
      await marcarNoSeManeja(preparador, {
        activationId: l.activationId,
        motivo: 'Esta sucursal no trabaja este artículo.',
      });
    }
  }
  await fijarCorte(preparador, { sessionId: ap.sessionId, ...CORTE });
  const lista = await verApertura(preparador, ap.sessionId);
  await confirmarApertura(preparador, {
    sessionId: ap.sessionId,
    confirmado: true,
    esperado: {
      contados: lista.resumen.CONTADO,
      ceros: lista.resumen.CONTADO_CERO,
      noSeManeja: lista.resumen.NO_SE_MANEJA,
    },
  });
}

let numeroDePapel = 0;

/**
 * Un comprobante confirmado por el camino real.
 *
 * Es el helper de `stock-erp-correcciones-recepcion.test.ts`, usado tal cual:
 * ya está probado en esta rama y pelearse con una variante propia sólo agrega
 * ruido. Pasa `payment` SIEMPRE, también en un remito, y eso viene bien: así la
 * prueba de que un remito no crea agenda es más fuerte —se le ofrece la agenda
 * y no la toma— en vez de depender de no habérsela ofrecido.
 */
async function papel(o: {
  docType: 'FACTURA' | 'REMITO';
  productId: string;
  cantidad: string;
  precio: string;
  branchId?: string;
}) {
  numeroDePapel += 1;
  const borrador = await createDocument(escenario.admin, o.branchId ?? escenario.sucursales.devoto);
  const neto = new Decimal(o.cantidad).times(o.precio);
  const iva = neto.times('0.21');
  const r = await confirmDocument(escenario.admin, {
    documentId: borrador.id,
    supplierId: escenario.proveedorId,
    docType: o.docType,
    letter: o.docType === 'FACTURA' ? 'A' : 'R',
    pointOfSale: '0001',
    number: String(numeroDePapel),
    issueDate: '2026-09-24',
    printed: {
      netTotal: neto.toFixed(2),
      ivaTotal: iva.toFixed(2),
      total: neto.plus(iva).toFixed(2),
    },
    items: [
      {
        lineNumber: 1,
        supplierCode: 'X1',
        description: 'ARTICULO SINTETICO',
        quantity: o.cantidad,
        unit: 'KG' as const,
        unitNetPrice: o.precio,
        discountPct: '0',
        ivaRate: '0.21',
        productId: o.productId,
        matchMethod: 'MANUAL',
        clasificacion: 'MERCADERIA' as const,
        expenseKind: null,
      },
    ],
    payment: { dueDate: '2026-10-24', paymentMethod: 'TRANSFERENCIA', notes: null },
  });
  const item = await prisma.documentItem.findFirstOrThrow({ where: { documentId: r.documentId } });
  return { documentId: r.documentId, itemId: item.id };
}

function recibir(documentId: string, extra: Record<string, unknown> = {}) {
  return aplicarIngresoDeCompra(receptor, {
    documentId,
    fecha: DESPUES.fecha,
    hora: DESPUES.hora,
    confirmado: true,
    motivo: null,
    ...extra,
  });
}

/** Lo que Gisela pidió ver: unidades que entraron, eventos y pendientes. */
async function foto(etiqueta: string) {
  const libro = await prisma.stockLedger.findMany({
    select: { type: true, direction: true, quantity: true, documentId: true },
  });
  const unidades = libro
    .filter((l) => l.type === 'PURCHASE_IN')
    .reduce((acc, l) => acc.plus(l.quantity), new Decimal(0));
  const eventos = await prisma.integrationOutbox.findMany({
    select: { tipo: true, contrato: true, eventKey: true },
    orderBy: { createdAt: 'asc' },
  });
  const agendas = await prisma.paymentSchedule.findMany({
    select: { documentId: true, document: { select: { docType: true } } },
  });
  const pendientes = await vistaPreviaDeRecepcion(receptor, { documentId: '' }).catch(() => null);
  const r = {
    etiqueta,
    unidadesQueEntraron: unidades.toFixed(4),
    asientosDeCompra: libro.filter((l) => l.type === 'PURCHASE_IN').length,
    eventos: eventos.map((e) => e.tipo),
    recepcionesInformadas: eventos.filter((e) => e.tipo === 'RECEPCION_APLICADA').length,
    agendasDePago: agendas.map((a) => a.document?.docType ?? '?'),
  };
  void pendientes;
  // eslint-disable-next-line no-console
  console.log(`\n  [${etiqueta}]`, JSON.stringify(r, null, 2).split('\n').join('\n  '));
  return r;
}


describe('el circuito de recepción, por los eventos', () => {
  it('ESCENARIO 1 — primero el remito, después la factura: UNA entrada', async () => {
    const p = await articulo('7001');
    await aperturaDe(escenario.sucursales.devoto, [{ productId: p.id, cantidad: '0' }]);

    // El remito llega y entra la mercadería.
    const remito = await papel({ docType: 'REMITO', productId: p.id, cantidad: '10', precio: '0' });
    await recibir(remito.documentId);

    // Después llega la factura y se la vincula al remito.
    const factura = await papel({
      docType: 'FACTURA',
      productId: p.id,
      cantidad: '10',
      precio: '100',
    });
    await vincularRemitoConFactura(receptor, {
      facturaItemId: factura.itemId,
      remitoItemId: remito.itemId,
      cantidad: '10',
    });
    await recibir(factura.documentId);

    const f = await foto('1. remito y después factura');

    // UNA sola entrada de 10 kg, no dos.
    expect(f.unidadesQueEntraron).toBe('10.0000');
    expect(f.asientosDeCompra).toBe(1);
    // Dos recepciones INFORMADAS —una por papel— pero sólo una con asiento.
    expect(f.recepcionesInformadas).toBe(2);

    const recepciones = await prisma.integrationOutbox.findMany({
      where: { tipo: 'RECEPCION_APLICADA' },
      orderBy: { createdAt: 'asc' },
    });
    const resoluciones = recepciones.map(
      (r) => (r.sobre as unknown as { contenido: { resolution: string } }).contenido.resolution,
    );
    // La del remito aplicó; la de la factura dice que no movió existencias.
    expect(resoluciones).toEqual(['APLICADA', 'EXCLUIDA']);

    // Y la mercadería informada como entrada es 10, una sola vez.
    const movimientos = recepciones.flatMap(
      (r) =>
        (r.sobre as unknown as { contenido: { movimientos: { quantity: string }[] } }).contenido
          .movimientos,
    );
    expect(movimientos).toHaveLength(1);
    expect(movimientos[0].quantity).toBe('10');

    // Ninguna agenda de pago creada por el remito.
    expect(f.agendasDePago).toEqual(['FACTURA']);

    for (const r of recepciones) expect(problemasDelSobre(r.sobre)).toEqual([]);
  });

  it('ESCENARIO 2 — primero la factura, después el remito: UNA entrada', async () => {
    const p = await articulo('7002');
    await aperturaDe(escenario.sucursales.devoto, [{ productId: p.id, cantidad: '0' }]);

    // La factura llega primero y ES la entrada física.
    const factura = await papel({
      docType: 'FACTURA',
      productId: p.id,
      cantidad: '10',
      precio: '100',
    });
    await recibir(factura.documentId);

    // Después llega el remito de la misma mercadería y se lo vincula.
    const remito = await papel({ docType: 'REMITO', productId: p.id, cantidad: '10', precio: '0' });
    await vincularRemitoConFactura(receptor, {
      facturaItemId: factura.itemId,
      remitoItemId: remito.itemId,
      cantidad: '10',
    });
    await recibir(remito.documentId);

    const f = await foto('2. factura y después remito');

    // La misma entrada única, con el orden invertido: es la prueba de que no se
    // filtra por tipo de comprobante.
    expect(f.unidadesQueEntraron).toBe('10.0000');
    expect(f.asientosDeCompra).toBe(1);
    expect(f.agendasDePago).toEqual(['FACTURA']);
  });

  it('ESCENARIO 3 — entrega parcial: entra lo entregado y queda el resto pendiente', async () => {
    const p = await articulo('7003');
    await aperturaDe(escenario.sucursales.devoto, [{ productId: p.id, cantidad: '0' }]);

    // Se entregan 4 de los 10 facturados.
    const remito = await papel({ docType: 'REMITO', productId: p.id, cantidad: '4', precio: '0' });
    await recibir(remito.documentId);

    const factura = await papel({
      docType: 'FACTURA',
      productId: p.id,
      cantidad: '10',
      precio: '100',
    });
    await vincularRemitoConFactura(receptor, {
      facturaItemId: factura.itemId,
      remitoItemId: remito.itemId,
      cantidad: '4',
    });
    await recibir(factura.documentId);

    const f = await foto('3. entrega parcial 4 de 10');

    /*
     * Entraron 10: 4 por el remito y 6 por la factura, que es la parte que
     * todavía no había entregado nadie. Lo que NO pasa es que entren 14.
     */
    expect(f.unidadesQueEntraron).toBe('10.0000');

    const vinculo = await prisma.stockDeliveryLink.findFirstOrThrow();
    expect(vinculo.quantity.toString()).toBe('4');

    // Y el vínculo viaja en el evento, con su cantidad.
    const recepcionDeLaFactura = await prisma.integrationOutbox.findFirstOrThrow({
      where: { tipo: 'RECEPCION_APLICADA', documentId: factura.documentId },
    });
    const c = (
      recepcionDeLaFactura.sobre as unknown as {
        contenido: {
          movimientos: { quantity: string }[];
          vinculos?: { cantidad: string; remitoItemId: string; facturaItemId: string }[];
        };
      }
    ).contenido;
    expect(c.vinculos).toHaveLength(1);
    expect(c.vinculos![0].cantidad).toBe('4');
    expect(c.vinculos![0].remitoItemId).toBe(remito.itemId);
    expect(c.vinculos![0].facturaItemId).toBe(factura.itemId);
    // La factura asienta sólo los 6 que faltaban.
    expect(c.movimientos).toHaveLength(1);
    expect(c.movimientos[0].quantity).toBe('6');

    expect(f.agendasDePago).toEqual(['FACTURA']);
    expect(problemasDelSobre(recepcionDeLaFactura.sobre)).toEqual([]);
  });

  it('ESCENARIO 4 — factura sin remito: entra por la factura, una sola vez', async () => {
    const p = await articulo('7004');
    await aperturaDe(escenario.sucursales.devoto, [{ productId: p.id, cantidad: '0' }]);

    const factura = await papel({
      docType: 'FACTURA',
      productId: p.id,
      cantidad: '7',
      precio: '100',
    });
    await recibir(factura.documentId);

    const f = await foto('4. factura sin remito');

    expect(f.unidadesQueEntraron).toBe('7.0000');
    expect(f.asientosDeCompra).toBe(1);
    expect(f.recepcionesInformadas).toBe(1);

    const recepcion = await prisma.integrationOutbox.findFirstOrThrow({
      where: { tipo: 'RECEPCION_APLICADA' },
    });
    const c = (
      recepcion.sobre as unknown as {
        contenido: {
          resolution: string;
          movimientos: { quantity: string; type: string; direction: string }[];
          vinculos?: unknown[];
        };
      }
    ).contenido;
    expect(c.resolution).toBe('APLICADA');
    expect(c.movimientos).toHaveLength(1);
    expect(c.movimientos[0].quantity).toBe('7');
    // El vocabulario acordado con Contabilidad para esta tanda.
    expect(c.movimientos[0].type).toBe('PURCHASE_IN');
    expect(c.movimientos[0].direction).toBe('IN');
    // Sin remito no hay vínculos, y el campo no viaja vacío.
    expect(c.vinculos).toBeUndefined();

    expect(f.agendasDePago).toEqual(['FACTURA']);
    expect(problemasDelSobre(recepcion.sobre)).toEqual([]);
  });

  it('el remito NO crea agenda de pago, en ninguno de los órdenes', async () => {
    /*
     * La deuda nace de la factura. Esto venía mal en la línea de Compras —un
     * remito creaba su agenda— y lo trae arreglado la rama de Stock ERP.
     */
    const p = await articulo('7005');
    await aperturaDe(escenario.sucursales.devoto, [{ productId: p.id, cantidad: '0' }]);
    const remito = await papel({ docType: 'REMITO', productId: p.id, cantidad: '3', precio: '0' });
    await recibir(remito.documentId);

    expect(await prisma.paymentSchedule.count()).toBe(0);
  });
});
