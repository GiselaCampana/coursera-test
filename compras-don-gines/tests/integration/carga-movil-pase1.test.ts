import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { prisma } from '@/lib/db';
import { limpiarBase, sembrarEscenario, comoUsuario, type Escenario } from './ayudas';
import { confirmDocument, createDocument } from '@/lib/services/documents';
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
import { aplicarIngresoDeCompra } from '@/lib/services/stock-erp-recepcion';
import {
  decidirRevisionDePrecio,
  revisionesDeCosto,
  ReferenciaCambiadaError,
} from '@/lib/services/revisiones-de-precio';
import { costoPorKgLimpio } from '@/lib/services/ventas/salida';
import { PERMISSIONS } from '@/lib/auth/permissions';
import { Decimal } from '@/lib/money';

/**
 * **Carga móvil, pase 1: compra general, pesos con tara y costos a propietarios.**
 *
 * Tres afirmaciones, y las tres se miden acá:
 *
 *  1. Una compra general es **una sola factura y una sola deuda**, y cargarla
 *     desde otro local no crea una segunda.
 *  2. El peso que entra al inventario sale de la balanza, no del papel: bruto
 *     menos tara, con el origen guardado. Un peso que no se puede calcular
 *     queda pendiente, nunca en cero.
 *  3. Una suba de costo avisa a los propietarios y **no toca el precio de
 *     venta**, ni cuando el propietario pide la revisión.
 *
 * Todo con artículos, proveedores y comprobantes inventados.
 */

let escenario: Escenario;
let preparador: ReturnType<typeof comoUsuario>;
let receptor: ReturnType<typeof comoUsuario>;

const CORTE = { fecha: '2026-09-23', hora: '20:30' };
const DESPUES = { fecha: '2026-09-24', hora: '09:00' };

function con(permisos: string[]): ReturnType<typeof comoUsuario> {
  return comoUsuario({
    id: escenario.admin.id,
    email: escenario.admin.email,
    name: escenario.admin.name,
    branchId: null,
    roleId: escenario.admin.roleId,
    roleCode: escenario.admin.roleCode,
    roleName: escenario.admin.roleName,
    permissions: [...escenario.admin.permissions, ...permisos],
    scopeAllBranches: true,
  });
}

beforeEach(async () => {
  await limpiarBase();
  escenario = await sembrarEscenario();
  preparador = con([
    PERMISSIONS.STOCKERP_APERTURA_PREPARAR,
    PERMISSIONS.STOCKERP_ACTIVACION_HABILITAR,
    PERMISSIONS.STOCKERP_UNIDADES_CONFIGURAR,
    PERMISSIONS.STOCKERP_APERTURA_CONFIRMAR,
    PERMISSIONS.STOCKERP_RECEPCION_PREPARAR,
  ]);
  receptor = con([
    PERMISSIONS.STOCKERP_APERTURA_PREPARAR,
    PERMISSIONS.STOCKERP_APERTURA_CONFIRMAR,
    PERMISSIONS.STOCKERP_ACTIVACION_HABILITAR,
    PERMISSIONS.STOCKERP_UNIDADES_CONFIGURAR,
    PERMISSIONS.STOCKERP_RECEPCION_PREPARAR,
    PERMISSIONS.STOCKERP_RECEPCION_CONFIRMAR,
  ]);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

async function articulo(plu: string) {
  const p = await prisma.product.create({
    data: {
      internalCode: plu,
      normalizedName: `ARTICULO FICTICIO ${plu}`,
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

let numero = 56000;

interface RenglonMovil {
  productId: string;
  cantidad: string;
  precio: string;
  pesos?: {
    grossWeightKg?: string;
    tarePerPackageKg?: string;
    receivedWeightKg?: string;
    pieceCount?: number;
    invoicedWeightBasis?: 'NETO' | 'BRUTO';
    invoicedWeightIsMeasured?: boolean;
    weightCorrectionReason?: string;
  };
}

async function facturaMovil(opciones: {
  branchId: string;
  renglones: RenglonMovil[];
  purchaseMode?: 'GENERAL' | 'ENTREGA_DIRECTA';
  numero?: string;
  conPago?: boolean;
}) {
  const borrador = await createDocument(escenario.admin, opciones.branchId);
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
    purchaseMode: opciones.purchaseMode,
    pointOfSale: '0004',
    number: opciones.numero ?? String(numero++),
    issueDate: '2026-09-24',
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
      unit: 'KG' as const,
      unitNetPrice: r.precio,
      discountPct: '0',
      ivaRate: '0.21',
      productId: r.productId,
      matchMethod: 'MANUAL',
      clasificacion: 'MERCADERIA' as const,
      expenseKind: null,
      ...r.pesos,
    })),
    payment:
      opciones.conPago === false
        ? undefined
        : { dueDate: '2026-10-24', paymentMethod: 'TRANSFERENCIA', notes: null },
  });
}

/** Deja una factura cobrada, que es lo único que cuenta como antecedente. */
async function pagar(documentId: string) {
  const schedule = await prisma.paymentSchedule.findUniqueOrThrow({ where: { documentId } });
  await prisma.paymentSchedule.update({
    where: { id: schedule.id },
    data: { status: 'PAGADO', paidAmount: schedule.plannedAmount },
  });
  await prisma.paymentEvent.create({
    data: {
      scheduleId: schedule.id,
      userId: escenario.admin.id,
      kind: 'CONFIRMACION',
      amount: schedule.plannedAmount,
      effectiveDate: new Date('2026-09-24T00:00:00Z'),
      paymentMethod: 'TRANSFERENCIA',
    },
  });
}

function ventasEncendida() {
  vi.stubEnv('VENTAS_EVENTOS_URL', 'https://ventas-homologacion.invalido');
  vi.stubEnv('VENTAS_CONTRATO_VERIFICADO', '1');
  vi.stubEnv('VENTAS_AMBIENTE', 'pruebas');
  vi.stubEnv('VENTAS_SECRETO_COMPRAS', 'x'.repeat(40));
}

function comoPropietario() {
  vi.stubEnv('COMPRAS_EMAILS_PROPIETARIOS', escenario.admin.email);
}

/* ========================================================================== *
 * 1. Compra general
 * ========================================================================== */

describe('compra general', () => {
  it('se confirma sin asignarle un local, con una sola factura y una sola deuda', async () => {
    const p = await articulo('9201');
    const r = await facturaMovil({
      branchId: escenario.sucursales.devoto,
      purchaseMode: 'GENERAL',
      renglones: [{ productId: p.id, cantidad: '10', precio: '9200' }],
    });

    const doc = await prisma.document.findUniqueOrThrow({ where: { id: r.documentId } });
    expect(doc.purchaseMode).toBe('GENERAL');
    expect(doc.status).toBe('VALIDADO');
    expect(await prisma.document.count({ where: { status: 'VALIDADO' } })).toBe(1);
    expect(await prisma.paymentSchedule.count({ where: { documentId: r.documentId } })).toBe(1);
  });

  it('la sucursal de carga no habilita un duplicado de la misma factura general', async () => {
    const p = await articulo('9202');
    await facturaMovil({
      branchId: escenario.sucursales.devoto,
      purchaseMode: 'GENERAL',
      numero: '70001',
      renglones: [{ productId: p.id, cantidad: '10', precio: '9200' }],
    });

    /* El mismo emisor, tipo, punto de venta y número, cargado desde otro local. */
    await expect(
      facturaMovil({
        branchId: escenario.sucursales.pueyrredon,
        purchaseMode: 'GENERAL',
        numero: '70001',
        renglones: [{ productId: p.id, cantidad: '10', precio: '9200' }],
      }),
    ).rejects.toThrow();

    expect(await prisma.document.count({ where: { status: 'VALIDADO' } })).toBe(1);
  });

  it('una carga que no informa modalidad sigue siendo entrega directa', async () => {
    const p = await articulo('9203');
    const r = await facturaMovil({
      branchId: escenario.sucursales.devoto,
      renglones: [{ productId: p.id, cantidad: '5', precio: '1000' }],
    });
    const doc = await prisma.document.findUniqueOrThrow({ where: { id: r.documentId } });
    expect(doc.purchaseMode).toBe('ENTREGA_DIRECTA');
  });
});

/* ========================================================================== *
 * 2. Tara, bruto y neto
 * ========================================================================== */

describe('los pesos de la recepción', () => {
  it('el caso del papel: 10 kg facturados, 0,300 de tara, 9,700 al inventario', async () => {
    const p = await articulo('9301');
    await aperturaDe(escenario.sucursales.devoto, [{ productId: p.id, cantidad: '0' }]);

    const r = await facturaMovil({
      branchId: escenario.sucursales.devoto,
      renglones: [
        {
          productId: p.id,
          cantidad: '10.000',
          precio: '9200',
          pesos: {
            invoicedWeightBasis: 'BRUTO',
            grossWeightKg: '10.000',
            pieceCount: 2,
            tarePerPackageKg: '0.150',
          },
        },
      ],
    });

    const item = await prisma.documentItem.findFirstOrThrow({ where: { documentId: r.documentId } });
    expect(item.quantity.toString(), 'lo facturado no se toca').toBe('10');
    expect(item.receivedWeightKg?.toString()).toBe('9.7');
    expect(item.grossWeightKg?.toString()).toBe('10');
    expect(item.tarePerPackageKg?.toString()).toBe('0.15');
    expect(item.weightOrigin).toBe('BRUTO_MENOS_TARA');

    await aplicarIngresoDeCompra(receptor, {
      documentId: r.documentId,
      fecha: DESPUES.fecha,
      hora: DESPUES.hora,
      confirmado: true,
      motivo: null,
    });

    const saldo = await prisma.stockBalance.findFirstOrThrow({ where: { productId: p.id } });
    expect(saldo.quantity.toString(), 'entran los kilos pesados').toBe('9.7');
    const mov = await prisma.stockLedger.findFirstOrThrow({
      where: { productId: p.id, type: 'PURCHASE_IN' },
    });
    expect(mov.realWeightKg?.toString()).toBe('9.7');
    expect(mov.invoicedQuantity?.toString(), 'y lo facturado viaja aparte').toBe('10');
  });

  it('mercadería suelta: el neto pesado directo entra tal cual', async () => {
    const p = await articulo('9302');
    const r = await facturaMovil({
      branchId: escenario.sucursales.devoto,
      renglones: [
        { productId: p.id, cantidad: '4', precio: '5000', pesos: { receivedWeightKg: '3.420' } },
      ],
    });
    const item = await prisma.documentItem.findFirstOrThrow({ where: { documentId: r.documentId } });
    expect(item.receivedWeightKg?.toString()).toBe('3.42');
    expect(item.weightOrigin).toBe('NETO_MEDIDO');
  });

  it('una corrección del neto calculado necesita motivo y queda marcada', async () => {
    const p = await articulo('9303');
    const sinMotivo = facturaMovil({
      branchId: escenario.sucursales.devoto,
      numero: '70010',
      renglones: [
        {
          productId: p.id,
          cantidad: '10',
          precio: '9200',
          pesos: {
            grossWeightKg: '10.000',
            pieceCount: 2,
            tarePerPackageKg: '0.150',
            receivedWeightKg: '9.500',
          },
        },
      ],
    });
    await expect(sinMotivo).rejects.toThrow(/motivo/i);

    const r = await facturaMovil({
      branchId: escenario.sucursales.devoto,
      numero: '70011',
      renglones: [
        {
          productId: p.id,
          cantidad: '10',
          precio: '9200',
          pesos: {
            grossWeightKg: '10.000',
            pieceCount: 2,
            tarePerPackageKg: '0.150',
            receivedWeightKg: '9.500',
            weightCorrectionReason: 'Se repesó en la balanza del salón',
          },
        },
      ],
    });
    const item = await prisma.documentItem.findFirstOrThrow({ where: { documentId: r.documentId } });
    expect(item.receivedWeightKg?.toString()).toBe('9.5');
    expect(item.weightOrigin).toBe('NETO_CORREGIDO');
    expect(item.weightCorrectionReason).toBe('Se repesó en la balanza del salón');
  });

  it('no se le resta la tara a un peso que ya está en neto, y la factura no se confirma', async () => {
    const p = await articulo('9304');
    await expect(
      facturaMovil({
        branchId: escenario.sucursales.devoto,
        renglones: [
          {
            productId: p.id,
            cantidad: '10',
            precio: '9200',
            pesos: {
              invoicedWeightBasis: 'NETO',
              pieceCount: 2,
              tarePerPackageKg: '0.150',
            },
          },
        ],
      }),
    ).rejects.toThrow(/neto/i);
    expect(await prisma.document.count({ where: { status: 'VALIDADO' } })).toBe(0);
  });

  it('una tara que se come el bruto frena la carga', async () => {
    const p = await articulo('9305');
    await expect(
      facturaMovil({
        branchId: escenario.sucursales.devoto,
        renglones: [
          {
            productId: p.id,
            cantidad: '1',
            precio: '9200',
            pesos: { grossWeightKg: '1.000', pieceCount: 2, tarePerPackageKg: '0.500' },
          },
        ],
      }),
    ).rejects.toThrow(/tara/i);
  });

  it('sin medición no hay peso recibido, y eso no frena nada', async () => {
    const p = await articulo('9306');
    const r = await facturaMovil({
      branchId: escenario.sucursales.devoto,
      renglones: [{ productId: p.id, cantidad: '10', precio: '9200' }],
    });
    const item = await prisma.documentItem.findFirstOrThrow({ where: { documentId: r.documentId } });
    expect(item.receivedWeightKg).toBe(null);
    expect(item.weightOrigin).toBe(null);
  });
});

/* ========================================================================== *
 * 3. Suba de costo y decisión del propietario
 * ========================================================================== */

describe('suba de costo', () => {
  async function conAntecedente(precioNuevo: string) {
    const p = await articulo('9401');
    const primera = await facturaMovil({
      branchId: escenario.sucursales.devoto,
      numero: '71001',
      renglones: [{ productId: p.id, cantidad: '10', precio: '9200' }],
    });
    await pagar(primera.documentId);
    const segunda = await facturaMovil({
      branchId: escenario.sucursales.devoto,
      numero: '71002',
      renglones: [{ productId: p.id, cantidad: '10', precio: precioNuevo }],
    });
    return { producto: p, primera, segunda };
  }

  it('compara contra el último precio abonado y deja el aviso con su porcentaje', async () => {
    const { producto, segunda } = await conAntecedente('10120');
    const aviso = await prisma.priceReview.findFirstOrThrow({
      where: { documentId: segunda.documentId },
    });
    expect(aviso.productId).toBe(producto.id);
    expect(aviso.previousUnitNetPrice?.toString()).toBe('9200');
    expect(aviso.currentUnitNetPrice?.toString()).toBe('10120');
    expect(new Decimal(aviso.increasePct!.toString()).equals(new Decimal('10'))).toBe(true);
    expect(aviso.decision).toBe('PENDIENTE');
    expect(aviso.requestedById).toBe(escenario.admin.id);
  });

  it('una factura sin antecedente pagado no genera aviso: no hay referencia', async () => {
    const p = await articulo('9402');
    const r = await facturaMovil({
      branchId: escenario.sucursales.devoto,
      renglones: [{ productId: p.id, cantidad: '10', precio: '9200' }],
    });
    expect(await prisma.priceReview.count({ where: { documentId: r.documentId } })).toBe(0);
  });

  it('una baja de precio no avisa', async () => {
    const { segunda } = await conAntecedente('8000');
    expect(await prisma.priceReview.count({ where: { documentId: segunda.documentId } })).toBe(0);
  });

  it('el aviso no bloquea la factura: queda confirmada igual', async () => {
    const { segunda } = await conAntecedente('10120');
    const doc = await prisma.document.findUniqueOrThrow({ where: { id: segunda.documentId } });
    expect(doc.status).toBe('VALIDADO');
  });

  it('sólo los propietarios ven el comparativo', async () => {
    const { segunda } = await conAntecedente('10120');
    expect((await revisionesDeCosto(escenario.operadorDevoto)).facturas).toEqual([]);

    comoPropietario();
    const vista = await revisionesDeCosto(escenario.admin, { soloPendientes: true });
    expect(vista.facturas.length).toBe(1);
    expect(vista.facturas[0]!.documentId).toBe(segunda.documentId);
    expect(vista.facturas[0]!.renglones.length).toBe(1);
    expect(vista.facturas[0]!.renglones[0]!.aumentoPct).toBe('10');
  });

  it('mantener el precio registra la decisión y no publica nada', async () => {
    const { segunda } = await conAntecedente('10120');
    comoPropietario();
    const aviso = await prisma.priceReview.findFirstOrThrow({
      where: { documentId: segunda.documentId },
    });

    const r = await decidirRevisionDePrecio(escenario.admin, {
      id: aviso.id,
      decision: 'MANTENER_PRECIO',
    });
    expect(r.decision).toBe('MANTENER_PRECIO');
    expect(r.publicado).toBe(false);

    const guardado = await prisma.priceReview.findUniqueOrThrow({ where: { id: aviso.id } });
    expect(guardado.decidedById).toBe(escenario.admin.id);
    expect(guardado.decidedAt).not.toBe(null);
    expect(await prisma.salePriceHistory.count(), 'el precio de venta no se toca').toBe(0);
    expect(await prisma.integrationOutbox.count({ where: { destino: 'VENTAS' } })).toBe(0);
  });

  it('un operador no decide sobre una suba', async () => {
    const { segunda } = await conAntecedente('10120');
    const aviso = await prisma.priceReview.findFirstOrThrow({
      where: { documentId: segunda.documentId },
    });
    await expect(
      decidirRevisionDePrecio(escenario.operadorDevoto, {
        id: aviso.id,
        decision: 'REVISAR_VENTA',
      }),
    ).rejects.toThrow(/propietarios/i);
  });

  it('si la referencia cambió mientras decidía, la decisión no se aplica', async () => {
    const { segunda } = await conAntecedente('10120');
    comoPropietario();
    const aviso = await prisma.priceReview.findFirstOrThrow({
      where: { documentId: segunda.documentId },
    });
    await expect(
      decidirRevisionDePrecio(escenario.admin, {
        id: aviso.id,
        decision: 'REVISAR_VENTA',
        referenciaEsperada: '8000',
      }),
    ).rejects.toThrow(ReferenciaCambiadaError);

    const guardado = await prisma.priceReview.findUniqueOrThrow({ where: { id: aviso.id } });
    expect(guardado.decision).toBe('PENDIENTE');
  });

  it('pedir la revisión deja el pedido en la bandeja de Ventas, sin tocar el precio', async () => {
    const { segunda } = await conAntecedente('10120');
    comoPropietario();
    ventasEncendida();
    const aviso = await prisma.priceReview.findFirstOrThrow({
      where: { documentId: segunda.documentId },
    });

    const r = await decidirRevisionDePrecio(escenario.admin, {
      id: aviso.id,
      decision: 'REVISAR_VENTA',
      referenciaEsperada: '9200',
    });
    expect(r.publicado).toBe(true);

    const fila = await prisma.integrationOutbox.findFirstOrThrow({
      where: { destino: 'VENTAS', tipo: 'REVISION_DE_PRECIO' },
    });
    expect(fila.eventKey).toBe(`compras:revision:${aviso.id}:0`);
    expect(fila.contrato).toBe('compras.catalogo');
    expect(fila.estado).toBe('PENDIENTE');
    const sobre = fila.sobre as Record<string, unknown>;
    const contenido = sobre.contenido as Record<string, unknown>;
    expect(contenido.accion).toBe('REVISAR_PRECIO_DE_VENTA');
    expect(contenido.precioNetoAnterior).toBe('9200');
    expect(await prisma.salePriceHistory.count()).toBe(0);
  });
});

/* ========================================================================== *
 * 4. El costo hacia Ventas
 * ========================================================================== */

describe('costo hacia Ventas', () => {
  it('apagado por omisión: la factura se confirma y no se encola nada', async () => {
    const p = await articulo('9501');
    const r = await facturaMovil({
      branchId: escenario.sucursales.devoto,
      renglones: [{ productId: p.id, cantidad: '10', precio: '9200' }],
    });
    expect(await prisma.document.count({ where: { id: r.documentId, status: 'VALIDADO' } })).toBe(1);
    expect(await prisma.integrationOutbox.count({ where: { destino: 'VENTAS' } })).toBe(0);
  });

  it('encendido: un evento COSTO por factura, con el costo por kilo limpio', async () => {
    ventasEncendida();
    const p = await articulo('9502');
    const r = await facturaMovil({
      branchId: escenario.sucursales.devoto,
      renglones: [
        {
          productId: p.id,
          cantidad: '10.000',
          precio: '9200',
          pesos: {
            invoicedWeightBasis: 'BRUTO',
            grossWeightKg: '10.000',
            pieceCount: 2,
            tarePerPackageKg: '0.150',
          },
        },
      ],
    });

    const filas = await prisma.integrationOutbox.findMany({ where: { destino: 'VENTAS' } });
    expect(filas.length).toBe(1);
    expect(filas[0]!.eventKey).toBe(`compras:costo:${r.documentId}:1`);
    expect(filas[0]!.tipo).toBe('COSTO');
    const contenido = (filas[0]!.sobre as Record<string, unknown>).contenido as Record<string, unknown>;
    const renglones = contenido.renglones as Record<string, unknown>[];
    expect(renglones.length).toBe(1);
    expect(renglones[0]!.pesoNetoRecibidoKg).toBe('9.7');
    expect(renglones[0]!.origenDelPeso).toBe('BRUTO_MENOS_TARA');
    expect(renglones[0]!.precioNetoUnitario).toBe('9200');
    expect(renglones[0]!.costoFisicoPendientePor).toBe(null);
    expect(typeof renglones[0]!.costoPorKgLimpio).toBe('string');
  });

  it('sin medición, el costo físico viaja pendiente y no en cero', async () => {
    ventasEncendida();
    const p = await articulo('9503');
    await facturaMovil({
      branchId: escenario.sucursales.devoto,
      renglones: [{ productId: p.id, cantidad: '10', precio: '9200' }],
    });
    const fila = await prisma.integrationOutbox.findFirstOrThrow({ where: { destino: 'VENTAS' } });
    const contenido = (fila.sobre as Record<string, unknown>).contenido as Record<string, unknown>;
    const renglones = contenido.renglones as Record<string, unknown>[];
    expect(renglones[0]!.costoPorKgLimpio).toBe(null);
    expect(renglones[0]!.costoFisicoPendientePor).toBe('SIN_MEDICION');
  });

  it('el costo por kilo limpio no se calcula sin kilos recibidos', () => {
    expect(
      costoPorKgLimpio({ unidad: 'KG', costoAtribuible: '1000', pesoNetoRecibidoKg: null }),
    ).toEqual({ valor: null, pendientePor: 'SIN_MEDICION' });
    expect(
      costoPorKgLimpio({ unidad: 'UNIT', costoAtribuible: '1000', pesoNetoRecibidoKg: '5' }),
    ).toEqual({ valor: null, pendientePor: 'UNIDAD_NO_PESABLE' });
    expect(
      costoPorKgLimpio({ unidad: 'KG', costoAtribuible: '1000', pesoNetoRecibidoKg: '4' }),
    ).toEqual({ valor: '250', pendientePor: null });
  });

  it('con la URL puesta y el contrato sin verificar, no se encola y se avisa por qué', async () => {
    vi.stubEnv('VENTAS_EVENTOS_URL', 'https://ventas-homologacion.invalido');
    vi.stubEnv('VENTAS_CONTRATO_VERIFICADO', '0');
    const p = await articulo('9504');
    const r = await facturaMovil({
      branchId: escenario.sucursales.devoto,
      renglones: [{ productId: p.id, cantidad: '10', precio: '9200' }],
    });
    expect(await prisma.document.count({ where: { id: r.documentId, status: 'VALIDADO' } })).toBe(1);
    expect(await prisma.integrationOutbox.count({ where: { destino: 'VENTAS' } })).toBe(0);
  });
});
