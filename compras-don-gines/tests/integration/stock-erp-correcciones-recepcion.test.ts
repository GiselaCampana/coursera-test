import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import { prisma } from '@/lib/db';
import { limpiarBase, sembrarEscenario, comoUsuario, type Escenario } from './ayudas';
import {
  vistaPreviaDeRecepcion,
  recepcionesPendientes,
  listadoDeRecepciones,
  aplicarIngresoDeCompra,
  interruptorDeRecepcionesReales,
  cambiarInterruptorDeRecepciones,
  claveDeRecepcion,
  huellaDeRecepcion,
  VERSION_DE_LA_HUELLA_DE_RECEPCION,
} from '@/lib/services/stock-erp-recepcion';
import {
  prepararApertura,
  verApertura,
  guardarConteo,
  contarEnCero,
  marcarNoSeManeja,
  fijarCorte,
  confirmarApertura,
  cambiarInterruptor,
  laBaseAdmiteHomologacion,
} from '@/lib/services/stock-erp-apertura';
import {
  aprobarUnidadDeExistencia,
  guardarPresentacion,
} from '@/lib/services/stock-erp-unidades';
import { confirmDocument, createDocument } from '@/lib/services/documents';
import { AUDIT_ACTIONS } from '@/lib/services/audit';
import {
  ADMIN_PERMISSIONS,
  PERMISSIONS,
  PERMISOS_SENSIBLES_DE_STOCK_ERP,
} from '@/lib/auth/permissions';
import { instanteDesdeHoraArgentina } from '@/lib/datetime';
import { Decimal } from '@/lib/money';

/**
 * (Ayudas compartidas con stock-erp-recepcion.test.ts.)
 *
 * Las dos afirmaciones que sostienen el archivo entero:
 *
 *  1. **Validar una factura no es recibir mercadería.** Son dos hechos, con dos
 *     fechas, dos permisos y dos momentos. Un comprobante validado sin
 *     recepción es información válida, no un pendiente perdido.
 *  2. **Nada entra con fecha anterior o igual al corte.** Esa mercadería ya
 *     está contada en la apertura, y sumarla otra vez la duplicaría sin que el
 *     error se note hasta el siguiente recuento.
 *
 * Todo lo de acá usa artículos y comprobantes INVENTADOS. Ninguna prueba toca
 * Control de Stock, ni sale a la red, ni usa una factura real.
 */

let escenario: Escenario;
/** Quien prepara aperturas, cuenta y aprueba unidades. */
let preparador: ReturnType<typeof comoUsuario>;
/** Quien confirma aperturas y recepciones. */
let receptor: ReturnType<typeof comoUsuario>;
/** Quien puede tocar los interruptores. */
let jefeDeModulo: ReturnType<typeof comoUsuario>;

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

const CORTE = { fecha: '2026-09-23', hora: '20:30' };
/** Después del corte: el caso normal. */
const DESPUES = { fecha: '2026-09-24', hora: '09:00' };
/** Antes del corte. */
const ANTES = { fecha: '2026-09-22', hora: '11:00' };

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
  jefeDeModulo = con([PERMISSIONS.STOCKERP_MODULO_CONFIGURAR]);
});

afterEach(() => vi.restoreAllMocks());

/* ========================================================================== *
 * Artículos, aperturas y comprobantes inventados
 * ========================================================================== */

async function articulo(plu: string, unidad: 'KG' | 'UNIT' | null = 'KG', activo = true) {
  const p = await prisma.product.create({
    data: {
      internalCode: plu,
      normalizedName: `ARTICULO FICTICIO ${plu}`,
      purchaseUnit: 'KG',
      saleMode: 'AL_CORTE',
      active: activo,
      targetMarginPct: '0.45',
      marginBasis: 'SOBRE_COSTO',
      cashDiscountPct: '0',
      roundingRule: 'NEAREST_100',
    },
  });
  if (unidad) {
    await aprobarUnidadDeExistencia(preparador, { productId: p.id, unidad, confirmado: true });
  }
  return p;
}

/**
 * Deja la sucursal con apertura ficticia confirmada y el corte puesto.
 *
 * Ficticia porque el interruptor de aperturas reales está apagado y así debe
 * quedarse: lo que se prueba acá es la recepción, no si se puede inaugurar un
 * inventario de verdad.
 */
async function aperturaDe(
  branchId: string,
  corte: { fecha: string; hora: string } = CORTE,
  contar: { productId: string; cantidad: string }[] = [],
) {
  const ap = await prepararApertura(preparador, { branchId, ficticia: true });
  const vista = await verApertura(preparador, ap.sessionId);
  const aContar = new Map(contar.map((c) => [c.productId, c.cantidad]));

  for (const l of vista.lineas) {
    const cantidad = aContar.get(l.productId);
    if (cantidad !== undefined) {
      /*
       * Contar cero es un gesto aparte de escribir un 0, y la fase 3 lo hace
       * cumplir. Acá se respeta: «lo busqué y no había» no es lo mismo que
       * «tipeé cero».
       */
      if (new Decimal(cantidad).isZero()) {
        await contarEnCero(preparador, l.activationId);
      } else {
        await guardarConteo(preparador, { activationId: l.activationId, cantidad });
      }
    } else if (l.estado !== 'NO_SE_MANEJA') {
      await marcarNoSeManeja(preparador, {
        activationId: l.activationId,
        motivo: 'Esta sucursal no trabaja este artículo.',
      });
    }
  }

  await fijarCorte(preparador, { sessionId: ap.sessionId, ...corte });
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
  return ap.sessionId;
}

interface RenglonDePrueba {
  productId?: string | null;
  descripcion?: string;
  cantidad: string;
  unidad?: 'KG' | 'UNIT';
  gasto?: 'EMBALAJE' | 'FLETE' | null;
  supplierCode?: string | null;
  piezas?: number | null;
  pesoKg?: string | null;
}

let contadorDeNumero = 0;

/**
 * Un comprobante VALIDADO, escrito directamente.
 *
 * Se arma con Prisma y no con `confirmDocument` porque estas pruebas necesitan
 * renglones que `confirmDocument` no dejaría entrar —una cantidad con cuatro
 * decimales, un artículo inactivo, dos renglones del mismo producto— y el
 * objeto de la prueba es qué hace la RECEPCIÓN con ellos. El camino completo,
 * con `confirmDocument` de verdad, se ejercita aparte más abajo.
 */
async function comprobante(opciones: {
  branchId: string;
  renglones: RenglonDePrueba[];
  issueDate?: string;
  status?: 'VALIDADO' | 'BORRADOR' | 'ANULADO';
  supplierId?: string;
}) {
  contadorDeNumero += 1;
  const numero = String(10000 + contadorDeNumero);
  const doc = await prisma.document.create({
    data: {
      branchId: opciones.branchId,
      supplierId: opciones.supplierId ?? escenario.proveedorId,
      docType: 'FACTURA',
      letter: 'A',
      pointOfSale: '0001',
      number: numero,
      fullNumber: `A 0001-${numero}`,
      issueDate: new Date(`${opciones.issueDate ?? '2026-09-24'}T03:00:00.000Z`),
      status: opciones.status ?? 'VALIDADO',
      total: '1210.00',
      netTotal: '1000.00',
      ivaTotal: '210.00',
      createdById: escenario.admin.id,
      validatedById: escenario.admin.id,
      validatedAt: new Date(),
      items: {
        create: opciones.renglones.map((r, i) => ({
          lineNumber: i + 1,
          supplierCode: r.supplierCode ?? null,
          description: r.descripcion ?? `RENGLON ${i + 1}`,
          quantity: r.cantidad,
          unit: r.unidad ?? 'KG',
          pieceCount: r.piezas ?? null,
          totalWeightKg: r.pesoKg ?? null,
          unitNetPrice: '100',
          grossSubtotal: '100',
          netAmount: '100',
          ivaRate: '0.21',
          ivaAmount: '21',
          totalCost: '121',
          unitCost: '121',
          productId: r.gasto ? null : (r.productId ?? null),
          expenseKind: r.gasto ?? null,
          matchMethod: 'MANUAL',
        })),
      },
    },
    include: { items: { orderBy: { lineNumber: 'asc' } } },
  });
  return doc;
}

/** Recibir con la fecha física dada. */
function recibir(
  documentId: string,
  cuando: { fecha: string; hora: string } = DESPUES,
  extra: { motivo?: string; excepcionHistorica?: boolean; confirmado?: boolean } = {},
  quien = receptor,
) {
  return aplicarIngresoDeCompra(quien, {
    documentId,
    fecha: cuando.fecha,
    hora: cuando.hora,
    confirmado: extra.confirmado ?? true,
    motivo: extra.motivo ?? null,
    excepcionHistorica: extra.excepcionHistorica,
  });
}

/* ========================================================================== *
 * CORRECCIONES DE RECEPCIÓN
 *
 *  1. Remito ↔ factura: cada unidad entra una sola vez, en cualquier orden, con
 *     entregas parciales y en sucursales distintas; la deuda sale de la factura.
 *  2. Notas de crédito: no son recepciones; la devolución física es UNA salida
 *     vinculada a la factura original; la bonificación sólo ajusta importes.
 *
 * Todo con artículos, proveedores y comprobantes inventados.
 * ========================================================================== */
import { vincularRemitoConFactura, candidatosParaVincular } from '@/lib/services/stock-erp-vinculos';
import {
  registrarDevolucionAProveedor,
  devolucionesPendientes,
  vistaPreviaDeDevolucion,
} from '@/lib/services/stock-erp-devoluciones';
import { confirmarNotaDeCredito, saldoDeProveedor, creditoAplicadoA } from '@/lib/services/notas-credito';

let numeroDePapel = 80000;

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
    printed: { netTotal: neto.toFixed(2), ivaTotal: iva.toFixed(2), total: neto.plus(iva).toFixed(2) },
    items: [
      {
        lineNumber: 1,
        supplierCode: 'X1',
        description: 'ARTICULO FICTICIO 9001',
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

async function saldo(productId: string, branchId: string) {
  const s = await prisma.stockBalance.findUnique({ where: { productId_branchId: { productId, branchId } } });
  return s?.quantity.toString() ?? null;
}

/** El libro de un artículo, en orden: lo que la persona tiene que poder leer. */
async function libroDe(productId: string) {
  const movs = await prisma.stockLedger.findMany({
    where: { productId },
    orderBy: { seq: 'asc' },
    include: { document: { select: { docType: true, fullNumber: true } }, branch: { select: { code: true } } },
  });
  return movs.map((m) => ({
    tipo: m.type,
    sucursal: m.branch.code,
    papel: m.document ? `${m.document.docType} ${m.document.fullNumber}` : 'apertura',
    cantidad: m.quantity.toString(),
    saldo: m.balanceAfterSeq.toString(),
  }));
}

async function nota(o: {
  facturaId: string;
  renglones: { productId: string; cantidad: string; precio: string; devuelve: boolean }[];
}) {
  numeroDePapel += 1;
  const borrador = await createDocument(escenario.admin, escenario.sucursales.devoto);
  const netos = o.renglones.map((r) => new Decimal(r.cantidad).times(r.precio));
  const neto = netos.reduce((a, x) => a.plus(x), new Decimal(0));
  const iva = neto.times('0.21');
  const algunaDevolucion = o.renglones.some((r) => r.devuelve);
  return confirmarNotaDeCredito(escenario.admin, {
    documentId: borrador.id,
    supplierId: escenario.proveedorId,
    letter: 'A',
    pointOfSale: '0001',
    number: String(numeroDePapel),
    issueDate: '2026-09-25',
    motivo: algunaDevolucion ? 'DEVOLUCION_MERCADERIA' : 'BONIFICACION',
    relatedDocumentId: o.facturaId,
    printed: { netTotal: neto.toFixed(2), ivaTotal: iva.toFixed(2), perceptionsTotal: '0', total: neto.plus(iva).toFixed(2), lineCount: o.renglones.length },
    items: o.renglones.map((r, i) => ({
      lineNumber: i + 1,
      supplierCode: 'X1',
      description: 'ARTICULO FICTICIO 9001',
      quantity: r.cantidad,
      unit: 'KG' as const,
      unitNetPrice: r.precio,
      grossSubtotal: netos[i]!.toFixed(2),
      discountPct: '0',
      ivaRate: '0.21',
      productId: r.productId,
      stockReturn: r.devuelve,
      clasificacion: 'MERCADERIA' as const,
      expenseKind: null,
    })) as never,
  });
}

async function dosSucursales() {
  const p = await articulo('9001');
  await aperturaDe(escenario.sucursales.devoto, CORTE, [{ productId: p.id, cantidad: '10' }]);
  await aperturaDe(escenario.sucursales.pueyrredon, CORTE, [{ productId: p.id, cantidad: '0' }]);
  return p;
}

describe('1. remito y factura: una sola entrada, la deuda en la factura', () => {
  it('el caso «10 → 20»: cuánto entró en cada recepción y cuál era el saldo esperado', async () => {
    const p = await articulo('9001');
    await aperturaDe(escenario.sucursales.devoto, CORTE, [{ productId: p.id, cantidad: '10' }]);
    const remito = await papel({ docType: 'REMITO', productId: p.id, cantidad: '5', precio: '100' });
    const factura = await papel({ docType: 'FACTURA', productId: p.id, cantidad: '5', precio: '100' });

    await recibir(remito.documentId);
    /* La factura de la MISMA mercadería ya no entra sola: hay que vincular o declarar otra entrega. */
    await expect(recibir(factura.documentId)).rejects.toThrow(/ya entró con el remito/);
    expect(await saldo(p.id, escenario.sucursales.devoto)).toBe('15');

    await vincularRemitoConFactura(receptor, { facturaItemId: factura.itemId, remitoItemId: remito.itemId, cantidad: '5' });
    const r = await recibir(factura.documentId);
    expect(r.movimientos).toBe(0);
    expect(await saldo(p.id, escenario.sucursales.devoto)).toBe('15');
    expect(await libroDe(p.id)).toEqual([
      { tipo: 'OPENING_BALANCE', sucursal: 'DEVOTO', papel: 'apertura', cantidad: '10', saldo: '10' },
      { tipo: 'PURCHASE_IN', sucursal: 'DEVOTO', papel: expect.stringMatching(/^REMITO/), cantidad: '5', saldo: '15' },
    ]);
  });

  it('el remito no agenda pago y no suma al saldo del proveedor; la deuda es la de la factura', async () => {
    const p = await articulo('9001');
    const remito = await papel({ docType: 'REMITO', productId: p.id, cantidad: '5', precio: '100' });
    const factura = await papel({ docType: 'FACTURA', productId: p.id, cantidad: '5', precio: '100' });
    expect(await prisma.paymentSchedule.count({ where: { documentId: remito.documentId } })).toBe(0);
    expect(await prisma.paymentSchedule.count({ where: { documentId: factura.documentId } })).toBe(1);
    const s = await saldoDeProveedor(escenario.proveedorId);
    expect(s).toMatchObject({ facturas: '605.00', saldo: '605.00' });
  });

  it('remito primero en Pueyrredón, factura después en Devoto: la mercadería queda donde llegó', async () => {
    const p = await dosSucursales();
    const remito = await papel({ docType: 'REMITO', productId: p.id, cantidad: '5', precio: '0', branchId: escenario.sucursales.pueyrredon });
    await recibir(remito.documentId);
    const factura = await papel({ docType: 'FACTURA', productId: p.id, cantidad: '5', precio: '100' });
    await vincularRemitoConFactura(receptor, { facturaItemId: factura.itemId, remitoItemId: remito.itemId, cantidad: '5' });
    const r = await recibir(factura.documentId);
    expect(r.movimientos).toBe(0);
    expect(await saldo(p.id, escenario.sucursales.pueyrredon)).toBe('5');
    expect(await saldo(p.id, escenario.sucursales.devoto)).toBe('10');
  });

  it('factura primero (ya recibida) y el remito después: el remito no vuelve a ingresar', async () => {
    const p = await articulo('9001');
    await aperturaDe(escenario.sucursales.devoto, CORTE, [{ productId: p.id, cantidad: '10' }]);
    const factura = await papel({ docType: 'FACTURA', productId: p.id, cantidad: '5', precio: '100' });
    await recibir(factura.documentId);
    const remito = await papel({ docType: 'REMITO', productId: p.id, cantidad: '5', precio: '0' });
    const v = await vincularRemitoConFactura(receptor, { facturaItemId: factura.itemId, remitoItemId: remito.itemId, cantidad: '5' });
    expect(v).toMatchObject({ cubiertoPorLaFactura: '5', entraPorElRemito: '0', facturaYaRecibida: true });
    const previa = await vistaPreviaDeRecepcion(receptor, { documentId: remito.documentId });
    expect(previa.renglones[0]).toMatchObject({ clase: 'CUBIERTO', cantidadCubierta: '5' });
    expect((await recibir(remito.documentId)).movimientos).toBe(0);
    expect(await saldo(p.id, escenario.sucursales.devoto)).toBe('15');
  });

  it('entregas parciales: una factura de 10 con dos remitos (4 en Pueyrredón y 6 en Devoto)', async () => {
    const p = await dosSucursales();
    const factura = await papel({ docType: 'FACTURA', productId: p.id, cantidad: '10', precio: '100' });
    const r1 = await papel({ docType: 'REMITO', productId: p.id, cantidad: '4', precio: '0', branchId: escenario.sucursales.pueyrredon });
    const r2 = await papel({ docType: 'REMITO', productId: p.id, cantidad: '6', precio: '0' });
    await vincularRemitoConFactura(receptor, { facturaItemId: factura.itemId, remitoItemId: r1.itemId, cantidad: '4' });
    await vincularRemitoConFactura(receptor, { facturaItemId: factura.itemId, remitoItemId: r2.itemId, cantidad: '6' });
    await expect(
      vincularRemitoConFactura(receptor, { facturaItemId: factura.itemId, remitoItemId: r2.itemId, cantidad: '1' }),
    ).rejects.toThrow();
    await recibir(factura.documentId);
    await recibir(r1.documentId);
    await recibir(r2.documentId);
    expect(await saldo(p.id, escenario.sucursales.pueyrredon)).toBe('4');
    expect(await saldo(p.id, escenario.sucursales.devoto)).toBe('16');
    expect(await prisma.stockLedger.count({ where: { productId: p.id, type: 'PURCHASE_IN' } })).toBe(2);
  });

  it('entrega parcial con saldo: la factura recibe sólo lo que no llegó con el remito', async () => {
    const p = await articulo('9001');
    await aperturaDe(escenario.sucursales.devoto, CORTE, [{ productId: p.id, cantidad: '0' }]);
    const factura = await papel({ docType: 'FACTURA', productId: p.id, cantidad: '10', precio: '100' });
    const remito = await papel({ docType: 'REMITO', productId: p.id, cantidad: '4', precio: '0' });
    await vincularRemitoConFactura(receptor, { facturaItemId: factura.itemId, remitoItemId: remito.itemId, cantidad: '4' });
    await recibir(remito.documentId);
    const previa = await vistaPreviaDeRecepcion(receptor, { documentId: factura.documentId });
    expect(previa.renglones[0]).toMatchObject({ clase: 'MERCADERIA', cantidadFacturada: '6', cantidadCubierta: '4' });
    await recibir(factura.documentId);
    expect(await saldo(p.id, escenario.sucursales.devoto)).toBe('10');
  });

  it('si los dos papeles ya entraron, vincular no lo esconde: se rechaza para corregir primero', async () => {
    const p = await articulo('9001');
    await aperturaDe(escenario.sucursales.devoto, CORTE, [{ productId: p.id, cantidad: '10' }]);
    const factura = await papel({ docType: 'FACTURA', productId: p.id, cantidad: '5', precio: '100' });
    await recibir(factura.documentId);
    const remito = await papel({ docType: 'REMITO', productId: p.id, cantidad: '5', precio: '0' });
    await aplicarIngresoDeCompra(receptor, { documentId: remito.documentId, fecha: DESPUES.fecha, hora: DESPUES.hora, confirmado: true, otraEntrega: true, motivo: 'Prueba: se fuerza el doble ingreso histórico.' });
    await expect(
      vincularRemitoConFactura(receptor, { facturaItemId: factura.itemId, remitoItemId: remito.itemId, cantidad: '5' }),
    ).rejects.toThrow(/entraron dos veces/);
  });

  it('declarar «otra entrega» exige motivo y queda como decisión forzada', async () => {
    const p = await articulo('9001');
    await aperturaDe(escenario.sucursales.devoto, CORTE, [{ productId: p.id, cantidad: '0' }]);
    const remito = await papel({ docType: 'REMITO', productId: p.id, cantidad: '5', precio: '0' });
    await recibir(remito.documentId);
    const factura = await papel({ docType: 'FACTURA', productId: p.id, cantidad: '3', precio: '100' });
    expect((await candidatosParaVincular(receptor, factura.itemId)).map((c) => c.libre)).toEqual(['5']);
    await expect(
      aplicarIngresoDeCompra(receptor, { documentId: factura.documentId, fecha: DESPUES.fecha, hora: DESPUES.hora, confirmado: true, otraEntrega: true }),
    ).rejects.toThrow(/exige escribir por qué/);
    await aplicarIngresoDeCompra(receptor, { documentId: factura.documentId, fecha: DESPUES.fecha, hora: DESPUES.hora, confirmado: true, otraEntrega: true, motivo: 'Es un pedido distinto, llegó en otro camión.' });
    const recibo = await prisma.stockReceipt.findUniqueOrThrow({ where: { documentId: factura.documentId } });
    expect(recibo.manualOverride).toBe(true);
    expect(await saldo(p.id, escenario.sucursales.devoto)).toBe('8');
  });
});

describe('2. notas de crédito: no son recepciones; la devolución es una salida', () => {
  it('una nota de crédito no aparece entre las recepciones y no se puede recibir', async () => {
    const p = await articulo('9001');
    await aperturaDe(escenario.sucursales.devoto, CORTE, [{ productId: p.id, cantidad: '10' }]);
    const factura = await papel({ docType: 'FACTURA', productId: p.id, cantidad: '5', precio: '100' });
    await recibir(factura.documentId);
    const nc = await nota({ facturaId: factura.documentId, renglones: [{ productId: p.id, cantidad: '2', precio: '100', devuelve: true }] });
    expect((await recepcionesPendientes(receptor)).map((x) => x.documentId)).not.toContain(nc.documentId);
    await expect(recibir(nc.documentId)).rejects.toThrow(/nota de crédito: no se recibe/);
    expect(await saldo(p.id, escenario.sucursales.devoto)).toBe('15');
  });

  it('devolución física: una sola salida, vinculada a la factura original', async () => {
    const p = await articulo('9001');
    await aperturaDe(escenario.sucursales.devoto, CORTE, [{ productId: p.id, cantidad: '10' }]);
    const factura = await papel({ docType: 'FACTURA', productId: p.id, cantidad: '5', precio: '100' });
    await recibir(factura.documentId);
    const nc = await nota({ facturaId: factura.documentId, renglones: [{ productId: p.id, cantidad: '2', precio: '100', devuelve: true }] });
    expect((await devolucionesPendientes(receptor)).map((x) => x.creditNoteId)).toEqual([nc.documentId]);
    const r = await registrarDevolucionAProveedor(receptor, { creditNoteId: nc.documentId, fecha: DESPUES.fecha, hora: '18:00', confirmado: true });
    expect(r).toMatchObject({ movimientos: 1, yaEstabaRegistrada: false });
    expect(await saldo(p.id, escenario.sucursales.devoto)).toBe('13');
    /* Reintentar lo mismo no duplica; otra fecha es un conflicto. */
    expect(await registrarDevolucionAProveedor(receptor, { creditNoteId: nc.documentId, fecha: DESPUES.fecha, hora: '18:00', confirmado: true })).toMatchObject({ yaEstabaRegistrada: true });
    await expect(registrarDevolucionAProveedor(receptor, { creditNoteId: nc.documentId, fecha: DESPUES.fecha, hora: '19:00', confirmado: true })).rejects.toThrow(/una sola salida/);
    expect(await prisma.stockLedger.count({ where: { type: 'SUPPLIER_RETURN_OUT' } })).toBe(1);
    const dev = await prisma.stockSupplierReturn.findUniqueOrThrow({ where: { creditNoteId: nc.documentId } });
    expect(dev.originalDocumentId).toBe(factura.documentId);
    expect(await devolucionesPendientes(receptor)).toEqual([]);
    expect((await creditoAplicadoA([factura.documentId])).get(factura.documentId)?.toString()).toBe('242');
  });

  it('la devolución sale de la sucursal donde entró la mercadería (remito vinculado)', async () => {
    const p = await dosSucursales();
    const remito = await papel({ docType: 'REMITO', productId: p.id, cantidad: '5', precio: '0', branchId: escenario.sucursales.pueyrredon });
    const factura = await papel({ docType: 'FACTURA', productId: p.id, cantidad: '5', precio: '100' });
    await vincularRemitoConFactura(receptor, { facturaItemId: factura.itemId, remitoItemId: remito.itemId, cantidad: '5' });
    await recibir(remito.documentId);
    await recibir(factura.documentId);
    const nc = await nota({ facturaId: factura.documentId, renglones: [{ productId: p.id, cantidad: '1', precio: '100', devuelve: true }] });
    const previa = await vistaPreviaDeDevolucion(receptor, { creditNoteId: nc.documentId });
    expect(previa.branchId).toBe(escenario.sucursales.pueyrredon);
    await registrarDevolucionAProveedor(receptor, { creditNoteId: nc.documentId, fecha: DESPUES.fecha, hora: '18:00', confirmado: true });
    expect(await saldo(p.id, escenario.sucursales.pueyrredon)).toBe('4');
    expect(await saldo(p.id, escenario.sucursales.devoto)).toBe('10');
  });

  it('bonificación: ajusta el importe y conserva las cantidades', async () => {
    const p = await articulo('9001');
    await aperturaDe(escenario.sucursales.devoto, CORTE, [{ productId: p.id, cantidad: '10' }]);
    const factura = await papel({ docType: 'FACTURA', productId: p.id, cantidad: '10', precio: '100' });
    await recibir(factura.documentId);
    const nc = await nota({ facturaId: factura.documentId, renglones: [{ productId: p.id, cantidad: '10', precio: '10', devuelve: false }] });
    expect(await saldo(p.id, escenario.sucursales.devoto)).toBe('20');
    expect(await devolucionesPendientes(receptor)).toEqual([]);
    const mov = await prisma.purchaseMovement.findFirstOrThrow({ where: { documentId: nc.documentId } });
    expect(mov.quantity.toString()).toBe('0');
    expect(mov.netAmount.toString()).toBe('-100');
    expect((await creditoAplicadoA([factura.documentId])).get(factura.documentId)?.toString()).toBe('121');
    await expect(registrarDevolucionAProveedor(receptor, { creditNoteId: nc.documentId, fecha: DESPUES.fecha, hora: '18:00', confirmado: true })).rejects.toThrow(/sólo de importe/);
  });

  it('nota mixta: un renglón devuelto y otro bonificado; sólo el devuelto sale', async () => {
    const p = await articulo('9001');
    const q = await articulo('9002');
    await aperturaDe(escenario.sucursales.devoto, CORTE, [{ productId: p.id, cantidad: '10' }, { productId: q.id, cantidad: '10' }]);
    const f1 = await papel({ docType: 'FACTURA', productId: p.id, cantidad: '5', precio: '100' });
    await recibir(f1.documentId);
    const nc = await nota({
      facturaId: f1.documentId,
      renglones: [
        { productId: p.id, cantidad: '2', precio: '100', devuelve: true },
        { productId: q.id, cantidad: '10', precio: '5', devuelve: false },
      ],
    });
    const previa = await vistaPreviaDeDevolucion(receptor, { creditNoteId: nc.documentId });
    expect(previa.renglones.map((r) => r.productId)).toEqual([p.id]);
    expect(previa.renglonesFinancieros).toBe(1);
    await registrarDevolucionAProveedor(receptor, { creditNoteId: nc.documentId, fecha: DESPUES.fecha, hora: '18:00', confirmado: true });
    expect(await saldo(p.id, escenario.sucursales.devoto)).toBe('13');
    expect(await saldo(q.id, escenario.sucursales.devoto)).toBe('10');
    const movs = await prisma.purchaseMovement.findMany({ where: { documentId: nc.documentId }, orderBy: { netAmount: 'asc' } });
    expect(movs.map((m) => [m.quantity.toString(), m.netAmount.toString()])).toEqual([
      ['-2', '-200'],
      ['0', '-50'],
    ]);
    expect((await creditoAplicadoA([f1.documentId])).get(f1.documentId)?.toString()).toBe('302.5');
  });
});
