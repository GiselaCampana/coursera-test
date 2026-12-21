import { describe, it, expect, beforeEach } from 'vitest';
import { randomUUID } from 'node:crypto';
import { prisma } from '@/lib/db';
import { limpiarBase, sembrarEscenario, comoUsuario, type Escenario } from './ayudas';
import { aprobarUnidadDeExistencia } from '@/lib/services/stock-erp-unidades';
import {
  confirmarAltaDeControl,
  controlDelArticulo,
  descartarPeso,
  estadoDelControl,
  pesarArticulo,
} from '@/lib/services/stock-erp-control';
import {
  asentarMovimientoDeVenta,
  type MovimientoVerificado,
} from '@/lib/services/stock-erp-ventas';
import { aplicarIngresoDeCompra, vistaPreviaDeRecepcion } from '@/lib/services/stock-erp-recepcion';
import { asentarTransformacion } from '@/lib/services/stock-erp-elaboracion';
import { CONTRATO_MOVIMIENTOS } from '@/lib/services/ventas/contrato-stock';
import { PERMISSIONS } from '@/lib/auth/permissions';

/**
 * # Stock progresivo por artículo y sucursal
 *
 * Hoy se pesan diez artículos, mañana veinte. No hay inventario general: lo que
 * no se pesó queda «sin control» y no bloquea nada. El corte de cada artículo es
 * el momento en que se cargó su peso, y es lo que impide contar dos veces.
 * Datos inventados sobre un control de ensayo.
 */

let escenario: Escenario;
let quien: ReturnType<typeof comoUsuario>;

beforeEach(async () => {
  await limpiarBase();
  escenario = await sembrarEscenario();
  quien = comoUsuario({
    id: escenario.admin.id,
    email: escenario.admin.email,
    name: escenario.admin.name,
    branchId: null,
    roleId: escenario.admin.roleId,
    roleCode: escenario.admin.roleCode,
    roleName: escenario.admin.roleName,
    permissions: [
      ...escenario.admin.permissions,
      PERMISSIONS.STOCKERP_APERTURA_PREPARAR,
      PERMISSIONS.STOCKERP_APERTURA_CONFIRMAR,
      PERMISSIONS.STOCKERP_UNIDADES_CONFIGURAR,
      PERMISSIONS.STOCKERP_RECEPCION_PREPARAR,
      PERMISSIONS.STOCKERP_RECEPCION_CONFIRMAR,
      PERMISSIONS.STOCKERP_VER,
    ],
    scopeAllBranches: true,
  });
});

async function articulo(codigo: string, plu: number, unidad: 'KG' | 'UNIT') {
  const p = await prisma.product.create({
    data: {
      internalCode: codigo,
      normalizedName: `ARTICULO DE PRUEBA ${codigo}`,
      purchaseUnit: unidad,
      saleMode: unidad === 'KG' ? 'AL_CORTE' : 'FETEABLE',
      targetMarginPct: '0.45',
      marginBasis: 'SOBRE_COSTO',
      cashDiscountPct: '0',
      roundingRule: 'NEAREST_100',
      ventasArticuloId: randomUUID(),
      ventasPlu: plu,
      ventasVinculo: 'VINCULADO',
      ventasVinculoPor: 'PLU',
      ventasVinculoEn: new Date('2026-12-01T12:00:00.000Z'),
    },
  });
  await aprobarUnidadDeExistencia(quien, { productId: p.id, unidad, confirmado: true });
  return p;
}

function venta(
  plu: string,
  cantidad: string,
  cuando: Date,
  unidad: 'KG' | 'UNIT' = 'KG',
): MovimientoVerificado {
  const ventaId = randomUUID();
  const contenido = {
    product_plu: plu,
    branch_code: 'devoto',
    direction: 'OUT',
    unit: unidad,
    quantity: cantidad,
    occurred_at: cuando.toISOString(),
    sale_id: ventaId,
    sale_line_id: 'renglon-1',
    reason: 'SALE',
    idempotency_key: `${ventaId}:renglon-1`,
  };
  return {
    sobre: {
      contrato: CONTRATO_MOVIMIENTOS.nombre,
      version: CONTRATO_MOVIMIENTOS.version,
      ambiente: 'pruebas',
      sintetico: true,
      clave: contenido.idempotency_key,
      tipo: 'STOCK_OUT',
      emitidoEn: new Date().toISOString(),
      contenido,
    },
    tipo: 'STOCK_OUT',
    movimiento: contenido as MovimientoVerificado['movimiento'],
  };
}

const saldo = async (productId: string, branchId: string) =>
  (
    await prisma.stockBalance.findUnique({
      where: { productId_branchId: { productId, branchId } },
    })
  )?.quantity?.toString() ?? null;

/** Fecha y hora de Argentina (UTC−3) de un instante, para la recepción. */
function enArgentina(d: Date) {
  const ar = new Date(d.getTime() - 3 * 3600_000).toISOString();
  return { fecha: ar.slice(0, 10), hora: ar.slice(11, 16) };
}

describe('el control empieza artículo por artículo', () => {
  it('sin pesar nada, una venta queda registrada y no bloquea ni mueve el libro', async () => {
    const queso = await articulo('9101', 9101, 'KG');
    const r = await asentarMovimientoDeVenta(venta('9101', '1.000', new Date()));
    expect(r.resultado).toBe('APLICADO');
    const ev = await prisma.stockSaleEvent.findFirstOrThrow();
    expect(ev.estado).toBe('SIN_EFECTO');
    expect(ev.motivo).toContain('SIN_CONTROL');
    expect(await saldo(queso.id, escenario.sucursales.devoto)).toBeNull();
    expect(await prisma.stockLedger.count()).toBe(0);
  });

  it('pesar dos artículos inicia el control con sólo esos dos; el resto sigue sin control', async () => {
    const queso = await articulo('9111', 9111, 'KG');
    const huevos = await articulo('9112', 9112, 'UNIT');
    const otro = await articulo('9113', 9113, 'KG');
    const devoto = escenario.sucursales.devoto;

    await pesarArticulo(quien, { branchId: devoto, productId: queso.id, cantidad: '5,250' });
    await pesarArticulo(quien, { branchId: devoto, productId: huevos.id, cantidad: '30' });
    await expect(
      pesarArticulo(quien, { branchId: devoto, productId: huevos.id, cantidad: '2.5' }),
    ).rejects.toThrow(/unidades enteras/);

    // Lo vendido después de pesar y antes de confirmar espera.
    const despues = new Date(Date.now() + 60_000);
    const laVenta = venta('9111', '0.250', despues);
    const espera = await asentarMovimientoDeVenta(laVenta);
    expect(espera).toMatchObject({ resultado: 'RECHAZO_TEMPORAL', codigo: 'CONTEO_EN_CURSO' });

    const alta = await confirmarAltaDeControl(quien, {
      branchId: devoto,
      productIds: [queso.id, huevos.id],
      confirmado: true,
      ficticia: true,
    });
    expect(alta).toMatchObject({ articulos: 2, inicioDelControl: true });
    expect(await saldo(queso.id, devoto)).toBe('5.25');
    expect(await saldo(huevos.id, devoto)).toBe('30');

    // El reintento de la Caja entra después del pesaje.
    const otraVez = await asentarMovimientoDeVenta(laVenta);
    expect(otraVez.resultado).toBe('APLICADO');
    expect(await saldo(queso.id, devoto)).toBe('5');

    // Lo vendido antes del pesaje ya está en el peso.
    const antes = await asentarMovimientoDeVenta(
      venta('9111', '1.000', new Date(Date.now() - 3600_000)),
    );
    expect(antes.resultado).toBe('APLICADO');
    expect(await saldo(queso.id, devoto)).toBe('5');
    const evAntes = await prisma.stockSaleEvent.findFirstOrThrow({
      where: { motivo: { startsWith: 'ANTERIOR_AL_CORTE' } },
    });
    expect(evAntes.estado).toBe('SIN_EFECTO');

    // El no pesado sigue sin control y no bloquea.
    expect((await controlDelArticulo(prisma, otro.id, devoto)).estado).toBe('SIN_CONTROL');
    const e = await estadoDelControl(quien, { branchId: devoto });
    expect(e.resumen).toMatchObject({ controlados: 2, enConteo: 0 });
    expect(e.inicioDelControl?.ficticia).toBe(true);
    const sesiones = await prisma.stockCountSession.findMany({ where: { branchId: devoto } });
    expect(sesiones).toHaveLength(1);
    expect(sesiones[0]!.status).toBe('CONFIRMADA');
  });

  it('al día siguiente se suman otros, cada uno con su propio corte', async () => {
    const queso = await articulo('9121', 9121, 'KG');
    const salame = await articulo('9122', 9122, 'KG');
    const devoto = escenario.sucursales.devoto;
    await pesarArticulo(quien, { branchId: devoto, productId: queso.id, cantidad: '4.000' });
    await confirmarAltaDeControl(quien, {
      branchId: devoto,
      productIds: [queso.id],
      confirmado: true,
      ficticia: true,
    });

    await pesarArticulo(quien, { branchId: devoto, productId: salame.id, cantidad: '2.000' });
    const r = await confirmarAltaDeControl(quien, {
      branchId: devoto,
      productIds: [salame.id],
      confirmado: true,
    });
    expect(r).toMatchObject({ articulos: 1, inicioDelControl: false });
    const [aQueso, aSalame] = await Promise.all([
      prisma.productStockActivation.findFirstOrThrow({ where: { productId: queso.id } }),
      prisma.productStockActivation.findFirstOrThrow({ where: { productId: salame.id } }),
    ]);
    expect(aSalame.cutoffAt!.getTime()).toBeGreaterThan(aQueso.cutoffAt!.getTime());
    // Un artículo controlado no se vuelve a abrir con otro pesaje.
    await expect(
      pesarArticulo(quien, { branchId: devoto, productId: queso.id, cantidad: '1.000' }),
    ).rejects.toThrow(/ya tiene control/);
  });

  it('un peso cargado se puede descartar antes de confirmar', async () => {
    const queso = await articulo('9131', 9131, 'KG');
    const devoto = escenario.sucursales.devoto;
    await pesarArticulo(quien, { branchId: devoto, productId: queso.id, cantidad: '1.000' });
    await descartarPeso(quien, { branchId: devoto, productId: queso.id });
    expect((await controlDelArticulo(prisma, queso.id, devoto)).estado).toBe('SIN_CONTROL');
    await expect(
      confirmarAltaDeControl(quien, {
        branchId: devoto,
        productIds: [queso.id],
        confirmado: true,
        ficticia: true,
      }),
    ).rejects.toThrow(/no tiene un peso cargado|Falta el peso/);
  });
});

describe('las compras no se bloquean y no se cuentan dos veces', () => {
  async function factura(
    branchId: string,
    renglones: { productId: string; cantidad: string; unidad: 'KG' | 'UNIT' }[],
  ) {
    const numero = String(20000 + Math.floor(Math.random() * 9000));
    return prisma.document.create({
      data: {
        branchId,
        supplierId: escenario.proveedorId,
        docType: 'FACTURA',
        letter: 'A',
        pointOfSale: '0002',
        number: numero,
        fullNumber: `A 0002-${numero}`,
        issueDate: new Date(),
        status: 'VALIDADO',
        total: '1210.00',
        netTotal: '1000.00',
        ivaTotal: '210.00',
        createdById: escenario.admin.id,
        validatedById: escenario.admin.id,
        validatedAt: new Date(),
        items: {
          create: renglones.map((r, i) => ({
            lineNumber: i + 1,
            description: `RENGLON ${i + 1}`,
            quantity: r.cantidad,
            unit: r.unidad,
            unitNetPrice: '100',
            grossSubtotal: '100',
            netAmount: '100',
            ivaRate: '0.21',
            ivaAmount: '21',
            totalCost: '121',
            unitCost: '121',
            productId: r.productId,
            matchMethod: 'MANUAL',
          })),
        },
      },
    });
  }

  it('sólo suma lo controlado; lo sin control queda registrado sin impedir la recepción', async () => {
    const queso = await articulo('9201', 9201, 'KG');
    const aceite = await articulo('9202', 9202, 'UNIT');
    const devoto = escenario.sucursales.devoto;
    await pesarArticulo(quien, { branchId: devoto, productId: queso.id, cantidad: '2.000' });
    await confirmarAltaDeControl(quien, {
      branchId: devoto,
      productIds: [queso.id],
      confirmado: true,
      ficticia: true,
    });

    const doc = await factura(devoto, [
      { productId: queso.id, cantidad: '10.000', unidad: 'KG' },
      { productId: aceite.id, cantidad: '6', unidad: 'UNIT' },
    ]);
    const llegada = enArgentina(new Date(Date.now() + 5 * 60_000));
    const previa = await vistaPreviaDeRecepcion(quien, {
      documentId: doc.id,
      receivedAt: new Date(Date.now() + 5 * 60_000),
    });
    expect(previa.impedimentos).toEqual([]);
    expect(previa.renglones.map((r) => r.clase)).toEqual(['MERCADERIA', 'SIN_CONTROL']);

    const r = await aplicarIngresoDeCompra(quien, {
      documentId: doc.id,
      ...llegada,
      confirmado: true,
      motivo: null,
    });
    expect(r).toMatchObject({ resolucion: 'APLICADA', movimientos: 1 });
    expect(await saldo(queso.id, devoto)).toBe('12');
    expect(await saldo(aceite.id, devoto)).toBeNull();
  });

  it('lo recibido antes del pesaje no se suma: ya estaba en lo que se pesó', async () => {
    const queso = await articulo('9211', 9211, 'KG');
    const devoto = escenario.sucursales.devoto;
    await pesarArticulo(quien, { branchId: devoto, productId: queso.id, cantidad: '7.000' });
    await confirmarAltaDeControl(quien, {
      branchId: devoto,
      productIds: [queso.id],
      confirmado: true,
      ficticia: true,
    });
    const doc = await factura(devoto, [{ productId: queso.id, cantidad: '3.000', unidad: 'KG' }]);
    const r = await aplicarIngresoDeCompra(quien, {
      documentId: doc.id,
      ...enArgentina(new Date(Date.now() - 2 * 3600_000)),
      confirmado: true,
      motivo: null,
    });
    expect(r.movimientos).toBe(0);
    expect(await saldo(queso.id, devoto)).toBe('7');
  });

  it('la base rechaza un ingreso de un artículo sin control aunque se escriba a mano', async () => {
    const queso = await articulo('9221', 9221, 'KG');
    const op = await prisma.stockOperation.create({
      data: {
        operationKey: `prueba-${randomUUID()}`,
        kind: 'RECEPCION_COMPRA',
        hashVersion: 1,
        contentHash: 'x',
        branchId: escenario.sucursales.devoto,
      },
    });
    await expect(
      prisma.$executeRaw`
        INSERT INTO "stock_ledger"
          ("id","txId","productId","pluHistorico","branchId","type","direction",
           "quantity","unit","effectiveAt","operationId","idempotencyKey","balanceAfterSeq","createdAt")
        VALUES (${randomUUID()}, txid_current(), ${queso.id}, '9221', ${escenario.sucursales.devoto},
                'PURCHASE_IN'::"StockMovementType", 'IN'::"StockDirection", 1::numeric,
                'KG'::"StockUnit", now(), ${op.id}, ${randomUUID()}, 1::numeric, now())`,
    ).rejects.toThrow(/no tiene control de stock/);
  });
});

/* ========================================================================== *
 * Libro único (22/12/2026): mermas y consumo interno desde Salidas de la Caja
 * ========================================================================== */

function deCaja(d: {
  plu: string;
  cantidad: string;
  cuando: Date;
  reason: 'WASTE' | 'INTERNAL_USE' | 'WASTE_CANCEL' | 'INTERNAL_USE_CANCEL';
  clave: string;
  salidaId: string;
  reverses_key?: string;
}): MovimientoVerificado {
  const entra = d.reason.endsWith('_CANCEL');
  const contenido = {
    product_plu: d.plu,
    branch_code: 'devoto',
    direction: entra ? 'IN' : 'OUT',
    unit: 'KG',
    quantity: d.cantidad,
    occurred_at: d.cuando.toISOString(),
    sale_id: d.salidaId,
    sale_line_id: '1',
    reason: d.reason,
    consumption_origin: 'SALIDA',
    idempotency_key: d.clave,
    ...(d.reverses_key ? { reverses_key: d.reverses_key } : {}),
  };
  const tipo = entra ? 'STOCK_IN' : 'STOCK_OUT';
  return {
    sobre: {
      contrato: CONTRATO_MOVIMIENTOS.nombre,
      version: CONTRATO_MOVIMIENTOS.version,
      ambiente: 'pruebas',
      sintetico: true,
      clave: d.clave,
      tipo,
      emitidoEn: new Date().toISOString(),
      contenido,
    },
    tipo,
    movimiento: contenido as MovimientoVerificado['movimiento'],
  };
}

async function controlar(productIds: { id: string; cantidad: string }[]) {
  const devoto = escenario.sucursales.devoto;
  for (const p of productIds) {
    await pesarArticulo(quien, { branchId: devoto, productId: p.id, cantidad: p.cantidad });
  }
  await confirmarAltaDeControl(quien, {
    branchId: devoto,
    productIds: productIds.map((p) => p.id),
    confirmado: true,
    ficticia: true,
  });
}

describe('libro único: las mermas y el consumo interno se cargan una sola vez, en Salidas', () => {
  it('salen como merma y consumo interno, y la anulación revierte el asiento una sola vez', async () => {
    const queso = await articulo('9401', 9401, 'KG');
    const devoto = escenario.sucursales.devoto;
    await controlar([{ id: queso.id, cantidad: '5.000' }]);
    const despues = new Date(Date.now() + 60_000);
    const salidaA = randomUUID();
    const salidaB = randomUUID();

    const merma = deCaja({
      plu: '9401',
      cantidad: '0.250',
      cuando: despues,
      reason: 'WASTE',
      clave: `salida:${salidaA}:1`,
      salidaId: salidaA,
    });
    expect((await asentarMovimientoDeVenta(merma)).resultado).toBe('APLICADO');
    expect(
      (
        await asentarMovimientoDeVenta(
          deCaja({
            plu: '9401',
            cantidad: '0.500',
            cuando: despues,
            reason: 'INTERNAL_USE',
            clave: `salida:${salidaB}:1`,
            salidaId: salidaB,
          }),
        )
      ).resultado,
    ).toBe('APLICADO');
    expect(await saldo(queso.id, devoto)).toBe('4.25');
    const tipos = (await prisma.stockLedger.findMany({ where: { productId: queso.id } }))
      .map((m) => m.type)
      .sort();
    expect(tipos).toEqual(['INTERNAL_USE_OUT', 'OPENING_BALANCE', 'WASTE_OUT']);

    const anulacion = deCaja({
      plu: '9401',
      cantidad: '0.250',
      cuando: new Date(Date.now() + 120_000),
      reason: 'WASTE_CANCEL',
      clave: `salida:${salidaA}:1:anulacion`,
      salidaId: salidaA,
      reverses_key: `salida:${salidaA}:1`,
    });
    expect((await asentarMovimientoDeVenta(anulacion)).resultado).toBe('APLICADO');
    expect(await saldo(queso.id, devoto)).toBe('4.5');
    const reversion = await prisma.stockLedger.findFirstOrThrow({
      where: { productId: queso.id, reversesId: { not: null } },
    });
    expect(reversion).toMatchObject({ type: 'WASTE_OUT', direction: 'IN' });
    // El reintento no devuelve dos veces.
    expect((await asentarMovimientoDeVenta(anulacion)).resultado).toBe('YA_APLICADO');
    expect(await saldo(queso.id, devoto)).toBe('4.5');
  });

  it('una anulación que llega antes que su salida espera; la de una salida sin control no mueve nada', async () => {
    const queso = await articulo('9411', 9411, 'KG');
    const salida = randomUUID();
    const cuando = new Date(Date.now() + 60_000);
    const original = deCaja({
      plu: '9411',
      cantidad: '1.000',
      cuando,
      reason: 'WASTE',
      clave: `salida:${salida}:1`,
      salidaId: salida,
    });
    const anulacion = deCaja({
      plu: '9411',
      cantidad: '1.000',
      cuando,
      reason: 'WASTE_CANCEL',
      clave: `salida:${salida}:1:anulacion`,
      salidaId: salida,
      reverses_key: `salida:${salida}:1`,
    });
    // Sin control: las dos quedan registradas sin efecto, en cualquier orden.
    expect((await asentarMovimientoDeVenta(anulacion)).resultado).toBe('APLICADO');
    expect((await asentarMovimientoDeVenta(original)).resultado).toBe('APLICADO');
    expect(await prisma.stockLedger.count({ where: { productId: queso.id } })).toBe(0);

    // Con control: la anulación sin su original espera.
    const otro = await articulo('9412', 9412, 'KG');
    await controlar([{ id: otro.id, cantidad: '3.000' }]);
    const s2 = randomUUID();
    const sola = deCaja({
      plu: '9412',
      cantidad: '1.000',
      cuando: new Date(Date.now() + 60_000),
      reason: 'INTERNAL_USE_CANCEL',
      clave: `salida:${s2}:1:anulacion`,
      salidaId: s2,
      reverses_key: `salida:${s2}:1`,
    });
    expect(await asentarMovimientoDeVenta(sola)).toMatchObject({
      resultado: 'RECHAZO_TEMPORAL',
      codigo: 'MOVIMIENTO_ORIGINAL_NO_RECIBIDO',
    });
    expect(await saldo(otro.id, escenario.sucursales.devoto)).toBe('3');
  });
});

/* ========================================================================== *
 * El circuito de las milanesas en el libro (22/12/2026)
 * ========================================================================== */

describe('milanesas: una elaboración con control parcial', () => {
  it('suprema en kilos, huevos enteros, pan rallado sin control y dos productos con su peso real', async () => {
    const suprema = await articulo('9501', 9501, 'KG');
    const huevos = await articulo('9502', 9502, 'UNIT');
    const pan = await articulo('9503', 9503, 'KG');
    const milanesa = await articulo('9504', 9504, 'KG');
    const rellena = await articulo('9505', 9505, 'KG');
    const devoto = escenario.sucursales.devoto;
    // Se pesan la suprema, los huevos y los dos productos; el pan rallado todavía no.
    await controlar([
      { id: suprema.id, cantidad: '10.000' },
      { id: huevos.id, cantidad: '30' },
      { id: milanesa.id, cantidad: '0' },
      { id: rellena.id, cantidad: '0' },
    ]);
    const produccion = randomUUID();
    const t = {
      branch_code: 'devoto',
      occurred_at: new Date(Date.now() + 60_000).toISOString(),
      production_id: produccion,
      production_number: 'EL-DEV-000001',
      reason: 'PRODUCTION' as const,
      idempotency_key: `elaboracion:${produccion}`,
      inputs: [
        { product_plu: '9501', unit: 'KG' as const, quantity: '4.800' },
        { product_plu: '9502', unit: 'UNIT' as const, quantity: '6.000' },
        { product_plu: '9503', unit: 'KG' as const, quantity: '0.950' },
      ],
      outputs: [
        { product_plu: '9504', unit: 'KG' as const, quantity: '4.350' },
        { product_plu: '9505', unit: 'KG' as const, quantity: '1.200' },
      ],
    };
    const sobre = (clave: string) => ({
      contrato: CONTRATO_MOVIMIENTOS.nombre,
      version: CONTRATO_MOVIMIENTOS.version,
      ambiente: 'pruebas',
      sintetico: true,
      clave,
      tipo: 'STOCK_TRANSFORMACION',
      emitidoEn: new Date().toISOString(),
      contenido: {},
    });
    expect((await asentarTransformacion(sobre(t.idempotency_key), t)).resultado).toBe('APLICADO');
    expect(await saldo(suprema.id, devoto)).toBe('5.2');
    expect(await saldo(huevos.id, devoto)).toBe('24');
    expect(await saldo(pan.id, devoto)).toBeNull();
    expect(await saldo(milanesa.id, devoto)).toBe('4.35');
    expect(await saldo(rellena.id, devoto)).toBe('1.2');

    // Se anula la mitad: vuelve la mitad de lo que se movió; el pan rallado, que no se movió, no.
    const anulacion = {
      ...t,
      reason: 'PRODUCTION_CANCEL' as const,
      occurred_at: new Date(Date.now() + 120_000).toISOString(),
      idempotency_key: `elaboracion:${produccion}:anulacion`,
      inputs: [
        { product_plu: '9501', unit: 'KG' as const, quantity: '2.400' },
        { product_plu: '9502', unit: 'UNIT' as const, quantity: '3.000' },
        { product_plu: '9503', unit: 'KG' as const, quantity: '0.475' },
      ],
      outputs: [
        { product_plu: '9504', unit: 'KG' as const, quantity: '2.175' },
        { product_plu: '9505', unit: 'KG' as const, quantity: '0.600' },
      ],
    };
    expect(
      (await asentarTransformacion(sobre(anulacion.idempotency_key), anulacion)).resultado,
    ).toBe('APLICADO');
    expect(await saldo(suprema.id, devoto)).toBe('7.6');
    expect(await saldo(huevos.id, devoto)).toBe('27');
    expect(await saldo(pan.id, devoto)).toBeNull();
    expect(await saldo(milanesa.id, devoto)).toBe('2.175');
    expect(await saldo(rellena.id, devoto)).toBe('0.6');
  });
});
