import { execSync, spawn } from 'node:child_process';
import { describe, it, expect, beforeAll } from 'vitest';
import { prisma } from '@/lib/db';
import { limpiarBase, sembrarEscenario, comoUsuario, type Escenario } from '../integration/ayudas';
import { confirmDocument, createDocument } from '@/lib/services/documents';
import {
  confirmarVinculo,
  pedirMaestroFirmado,
  vistaPreviaDeVinculos,
  type FilaDeVinculo,
} from '@/lib/services/ventas/maestro';
import { firmar, sobreParaEnviar, type SobreDeVentas } from '@/lib/services/ventas/contrato';
import { aprobarUnidadDeExistencia } from '@/lib/services/stock-erp-unidades';
import { confirmarAltaDeControl, pesarArticulo } from '@/lib/services/stock-erp-control';
import { PERMISSIONS } from '@/lib/auth/permissions';
import { Decimal } from '@/lib/money';

/**
 * **Prueba cruzada Compras ↔ Caja por HTTP real (22/12/2026).**
 *
 * Las dos aplicaciones de verdad, cada una con su base de pruebas y el mismo secreto sintético:
 *
 * - la Caja (candidata 3) escucha en 127.0.0.1:3100 y su consola de control en :3101
 *   (`apps/server/src/cruce-compras.integracion.test.ts` del repositorio de Caja, con
 *   `CRUCE_COMPRAS=1`);
 * - Compras corre con `next start` en 127.0.0.1:3200 sobre esta misma base, con su bandeja de
 *   costos automática encendida (facturas completas) y la puerta del libro de existencias.
 *
 * Nada de esto toca producción, y no corre en el CI: sin `CRUCE_CAJA=1` se saltea.
 */
const ACTIVA = process.env.CRUCE_CAJA === '1';
const CONTROL = 'http://127.0.0.1:3101';
const COMPRAS = 'http://127.0.0.1:3200';
const ARRANQUE = process.env.CRUCE_ARRANQUE_COMPRAS ?? '';

async function caja<T = unknown>(accion: string, datos: Record<string, unknown> = {}): Promise<T> {
  const r = await fetch(`${CONTROL}/${accion}`, { method: 'POST', body: JSON.stringify(datos) });
  const cuerpo = (await r.json()) as T & { error?: string };
  if (!r.ok) throw new Error(`Caja/${accion}: ${cuerpo.error ?? r.status}`);
  return cuerpo;
}

const dormir = (ms: number) => new Promise((listo) => setTimeout(listo, ms));

async function esperar<T>(que: string, leer: () => Promise<T>, cumple: (v: T) => boolean, s = 60) {
  const limite = Date.now() + s * 1000;
  let v = await leer();
  while (!cumple(v)) {
    if (Date.now() > limite) throw new Error(`No se llegó a ${que}: ${JSON.stringify(v)}`);
    await dormir(500);
    v = await leer();
  }
  return v;
}

async function comprasArriba() {
  try {
    return (await fetch(`${COMPRAS}/api/version`)).ok;
  } catch {
    return false;
  }
}

function detenerCompras() {
  /* El corchete evita que el patrón encuentre a este mismo comando. */
  execSync("pkill -f 'next start -p 320[0]' ; pkill -f 'next-serve[r]' ; true");
}

async function arrancarCompras() {
  const p = spawn(ARRANQUE, [], { detached: true, stdio: 'ignore' });
  p.unref();
  await esperar('Compras levantado', comprasArriba, (v) => v, 90);
}

interface EventoStock {
  clave: string;
  razon: string | null;
  plu: string | null;
  unidad: string | null;
  cantidad: string | null;
  estado: string;
  intentos: number;
  ultimoError: string | null;
  respuesta: Record<string, unknown> | null;
  historial: { resultado: string; codigo: string | null }[];
  ventaId: string | null;
}

const hoyArgentina = () => new Date(Date.now() - 3 * 3_600_000).toISOString().slice(0, 10);

let escenario: Escenario;
let quien: ReturnType<typeof comoUsuario>;
let numero = 20_000 + (Math.floor(Date.now() / 1000) % 70_000);
const local: Record<string, string> = {};
let filas: FilaDeVinculo[] = [];
const ventas: Record<string, string> = {};

async function factura(
  renglones: { productId: string; cantidad: string; unidad: 'KG' | 'UNIT'; precio: string }[],
) {
  const borrador = await createDocument(escenario.admin, escenario.sucursales.pueyrredon);
  const neto = renglones.reduce(
    (t, r) => t.add(new Decimal(r.cantidad).mul(r.precio)),
    new Decimal(0),
  );
  return confirmDocument(escenario.admin, {
    documentId: borrador.id,
    supplierId: escenario.proveedorId,
    docType: 'FACTURA',
    letter: 'A',
    purchaseMode: 'GENERAL',
    pointOfSale: '0007',
    number: String(numero++),
    issueDate: hoyArgentina(),
    printed: {
      netTotal: neto.toFixed(2),
      ivaTotal: neto.mul('0.21').toFixed(2),
      total: neto.mul('1.21').toFixed(2),
    },
    items: renglones.map((r, i) => ({
      lineNumber: i + 1,
      supplierCode: `CR${i + 1}`,
      description: 'ARTICULO DE PRUEBA CRUZADA',
      quantity: r.cantidad,
      unit: r.unidad,
      unitNetPrice: r.precio,
      discountPct: '0',
      ivaRate: '0.21',
      productId: r.productId,
      matchMethod: 'MANUAL',
      clasificacion: 'MERCADERIA' as const,
      expenseKind: null,
    })),
    payment: { dueDate: '2027-01-21', paymentMethod: 'TRANSFERENCIA', notes: null },
  });
}

const publicaciones = (productId: string) =>
  prisma.ventasCostPublication.findMany({ where: { productId }, orderBy: { version: 'asc' } });

const costosEnCaja = (plu: number) =>
  caja<{ version: number; costo: string; costoMargen: string | null }[]>('costos', { plu });

const saldo = async (productId: string) =>
  (
    await prisma.stockBalance.findUnique({
      where: {
        productId_branchId: { productId, branchId: escenario.sucursales.pueyrredon },
      },
    })
  )?.quantity?.toString() ?? null;

const eventos = () => caja<EventoStock[]>('eventos-stock');
const eventoDe = async (ventaId: string) => (await eventos()).find((e) => e.ventaId === ventaId)!;

describe.runIf(ACTIVA)('Compras y Caja de verdad, por HTTP', () => {
  beforeAll(async () => {
    expect(await comprasArriba(), 'Compras tiene que estar levantado en :3200').toBe(true);
    expect((await caja<{ listo: boolean }>('estado')).listo).toBe(true);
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
        PERMISSIONS.STOCKERP_VER,
      ],
      scopeAllBranches: true,
    });
    const alta = (internalCode: string, unidad: 'KG' | 'UNIT', barcode: string | null) =>
      prisma.product.create({
        data: {
          internalCode,
          normalizedName: `CRUCE ${internalCode}`,
          barcode,
          purchaseUnit: unidad,
          saleMode: unidad === 'KG' ? 'AL_CORTE' : 'FETEABLE',
          active: true,
          targetMarginPct: '0.45',
          marginBasis: 'SOBRE_COSTO',
          cashDiscountPct: '0',
          roundingRule: 'NEAREST_100',
        },
      });
    /* Por PLU (el código interno es el número), por código de barras, por los dos. */
    local.queso = (await alta('9101', 'KG', null)).id;
    local.gaseosa = (await alta('GAS-CRUCE', 'UNIT', '7790000091020')).id;
    local.salame = (await alta('9103', 'KG', '7790000091037')).id;
    /* Sin PLU ni código: no se le encuentra candidato. */
    local.mortadela = (await alta('MORT-CRUCE', 'KG', null)).id;
    /* El PLU coincide pero la unidad no (en Caja es por unidad). */
    local.fernet = (await alta('9105', 'KG', null)).id;
  }, 120_000);

  it('1. lee el maestro completo de Caja, paginado y firmado', async () => {
    const deCaja = await caja<{ total: number; plus: number[] }>('maestro');
    let paginas = 0;
    const leido = await pedirMaestroFirmado({
      limite: 7,
      enviar: (url, cuerpo) => {
        paginas += 1;
        return fetch(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: cuerpo,
        });
      },
    });
    expect(leido.length, 'los mismos artículos que tiene Caja').toBe(deCaja.total);
    expect(new Set(leido.map((a) => a.plu))).toEqual(new Set(deCaja.plus));
    expect(deCaja.total).toBeGreaterThan(7);
    expect(paginas, 'una página por cada 7 artículos').toBe(Math.ceil(deCaja.total / 7));
    const queso = leido.find((a) => a.plu === 9101)!;
    expect(queso).toMatchObject({ unidad: 'KG', codigos: ['7790000091013'] });
    expect(Object.keys(queso)).not.toContain('precio');
    console.info(`MAESTRO: ${leido.length} artículos en ${paginas} páginas de 7`);

    /* Un pedido con otro secreto no lee nada. */
    await expect(
      pedirMaestroFirmado({ secreto: 'otro-secreto-de-prueba-0000000000000000', limite: 7 }),
    ).rejects.toThrow(/Caja no devolvió su maestro \(403 · FIRMA_INVALIDA\)/);
  });

  it('2. propone vínculos por PLU, por código de barras y por los dos; no adivina', async () => {
    const vista = await vistaPreviaDeVinculos({});
    filas = vista.filas;
    const fila = (id: string) => filas.find((f) => f.productId === id)!;
    expect(fila(local.queso)).toMatchObject({ estado: 'CANDIDATO', criterio: 'PLU' });
    expect(fila(local.gaseosa)).toMatchObject({ estado: 'CANDIDATO', criterio: 'CODIGO' });
    expect(fila(local.salame)).toMatchObject({ estado: 'CANDIDATO', criterio: 'PLU_Y_CODIGO' });
    expect(fila(local.mortadela)).toMatchObject({ estado: 'SIN_CANDIDATO', candidato: null });
    expect(fila(local.fernet).estado).toBe('A_REVISAR');
    console.info(`FERNET (unidad distinta): ${fila(local.fernet).reparos.join(' / ')}`);
    for (const id of [local.queso, local.gaseosa, local.salame]) {
      const f = fila(id);
      await confirmarVinculo(escenario.admin, {
        productId: id,
        ventasArticuloId: f.candidato!.id,
        plu: f.candidato!.plu,
        unidadDeVentas: f.candidato!.unidad,
        criterio: f.criterio!,
      });
    }
    const queso = await prisma.product.findUniqueOrThrow({ where: { id: local.queso } });
    expect(queso).toMatchObject({ ventasPlu: 9101, ventasVinculo: 'VINCULADO' });
  });

  it('3. publica los costos a Caja por la bandeja automática, sólo con unidad coincidente', async () => {
    await factura([
      { productId: local.queso, cantidad: '10', unidad: 'KG', precio: '9200' },
      { productId: local.gaseosa, cantidad: '12', unidad: 'UNIT', precio: '1000' },
      /* Mortadela sin vínculo: no hay a quién publicarle. */
      { productId: local.mortadela, cantidad: '3', unidad: 'KG', precio: '6000' },
    ]);
    const [pq] = await esperar(
      'el costo del queso enviado',
      () => publicaciones(local.queso),
      (v) => v[0]?.estado === 'ENVIADO',
    );
    await esperar(
      'la gaseosa enviada',
      () => publicaciones(local.gaseosa),
      (v) => v[0]?.estado === 'ENVIADO',
    );
    expect(pq!.respuesta).toBe('APLICADA');
    /* Salame facturado por unidad y llevado por kilo: no se convierte, no se publica. */
    await expect(
      factura([{ productId: local.salame, cantidad: '4', unidad: 'UNIT', precio: '5000' }]),
    ).rejects.toThrow(/viene en unidades y el artículo se lleva en kilos/);
    expect(await publicaciones(local.salame)).toHaveLength(0);
    expect(await publicaciones(local.mortadela)).toHaveLength(0);

    expect(await costosEnCaja(9101)).toEqual([{ version: 1, costo: '11132', costoMargen: '9200' }]);
    expect(await costosEnCaja(9102)).toEqual([{ version: 1, costo: '1210', costoMargen: '1000' }]);
    expect(await costosEnCaja(9103)).toEqual([]);
    expect(await costosEnCaja(9104)).toEqual([]);
  });

  it('4. el mismo costo reenviado no crea otra versión', async () => {
    const [pq] = await publicaciones(local.queso);
    const sobre = sobreParaEnviar(pq!.sobre as unknown as SobreDeVentas, new Date());
    const secreto = process.env.VENTAS_SECRETO_COMPRAS!;
    const r = await fetch(process.env.VENTAS_EVENTOS_URL!, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sobre, firma: firmar(sobre, secreto) }),
    });
    const cuerpo = (await r.json()) as { resultado: string };
    expect(r.status).toBe(200);
    expect(cuerpo.resultado).toBe('YA_RECIBIDA');
    expect(await costosEnCaja(9101)).toHaveLength(1);
  });

  it('5. con Caja caída el costo espera y entra una sola vez al volver', async () => {
    await caja('caida');
    await factura([{ productId: local.queso, cantidad: '10', unidad: 'KG', precio: '9500' }]);
    const caido = await esperar(
      'un intento fallido',
      () => publicaciones(local.queso),
      (v) => v[1] !== undefined && v[1].intentos >= 1 && v[1].ultimoError !== null,
    );
    expect(caido[1]!.estado).toBe('PENDIENTE');
    console.info(`COSTO CON CAJA CAÍDA: ${caido[1]!.ultimoError}`);
    await caja('recuperar');
    await esperar(
      'el costo enviado',
      () => publicaciones(local.queso),
      (v) => v[1]?.estado === 'ENVIADO',
    );
    expect((await costosEnCaja(9101)).map((c) => [c.version, c.costoMargen])).toEqual([
      [1, '9200'],
      [2, '9500'],
    ]);
  });

  it('6. control de stock por artículo: kilo y unidad', async () => {
    await aprobarUnidadDeExistencia(quien, {
      productId: local.queso,
      unidad: 'KG',
      confirmado: true,
    });
    await aprobarUnidadDeExistencia(quien, {
      productId: local.gaseosa,
      unidad: 'UNIT',
      confirmado: true,
    });
    const sucursal = escenario.sucursales.pueyrredon;
    await pesarArticulo(quien, { branchId: sucursal, productId: local.queso, cantidad: '5,000' });
    await pesarArticulo(quien, { branchId: sucursal, productId: local.gaseosa, cantidad: '24' });
    await confirmarAltaDeControl(quien, {
      branchId: sucursal,
      productIds: [local.queso, local.gaseosa],
      confirmado: true,
      ficticia: true,
    });
    expect(await saldo(local.queso)).toBe('5');
    expect(await saldo(local.gaseosa)).toBe('24');
    await dormir(1500);
  });

  it('7. las ventas de Caja descuentan el libro; el CMV usa el costo congelado', async () => {
    ventas.queso = (
      await caja<{ ventaId: string }>('vender', { plu: 9101, cantidad: '1.250' })
    ).ventaId;
    ventas.gaseosa = (
      await caja<{ ventaId: string }>('vender', { plu: 9102, cantidad: '3' })
    ).ventaId;
    ventas.mortadela = (
      await caja<{ ventaId: string }>('vender', { plu: 9104, cantidad: '0.500' })
    ).ventaId;
    ventas.salame = (
      await caja<{ ventaId: string }>('vender', { plu: 9103, cantidad: '0.300' })
    ).ventaId;
    await caja('procesar-stock');

    const q = await eventoDe(ventas.queso);
    expect(q, JSON.stringify(q)).toMatchObject({
      estado: 'ENVIADO',
      unidad: 'KG',
      cantidad: '1.250',
    });
    const g = await eventoDe(ventas.gaseosa);
    expect(g, JSON.stringify(g)).toMatchObject({ estado: 'ENVIADO', unidad: 'UNIT' });
    expect(await saldo(local.queso)).toBe('3.75');
    expect(await saldo(local.gaseosa)).toBe('21');
    /* Salame vinculado y sin control: entra registrado y no mueve el libro. */
    expect((await eventoDe(ventas.salame)).estado).toBe('ENVIADO');
    expect(await saldo(local.salame)).toBeNull();

    const rq = await caja<{ status: number; cuerpo: { total: Record<string, unknown> } }>(
      'rentabilidad',
      { plu: 9101 },
    );
    expect(rq.status).toBe(200);
    expect(rq.cuerpo.total).toMatchObject({ cmv: '11875.00', cobertura: '100.00' });
    const rg = await caja<{ status: number; cuerpo: { total: Record<string, unknown> } }>(
      'rentabilidad',
      { plu: 9102 },
    );
    expect(rg.cuerpo.total).toMatchObject({ cmv: '3000.00', cobertura: '100.00' });
    console.info(`CMV queso: ${JSON.stringify(rq.cuerpo.total)}`);
    console.info(`CMV gaseosa: ${JSON.stringify(rg.cuerpo.total)}`);
  });

  it('8. sin vínculo es una espera, no un error; se destraba sola al vincular', async () => {
    const m = await eventoDe(ventas.mortadela);
    expect(m.estado).toBe('ERROR');
    expect(m.historial.at(-1)).toMatchObject({
      resultado: 'RECHAZO_TEMPORAL',
      codigo: 'ARTICULO_SIN_VINCULAR',
    });
    /* Un sobre adulterado sí es un error de integración: definitivo. */
    const adulterado = await caja<{
      status: number;
      cuerpo: { resultado: string; codigo: string };
    }>('reenviar', { clave: (await eventoDe(ventas.queso)).clave, alterar: true });
    expect(adulterado.cuerpo).toMatchObject({
      resultado: 'RECHAZO_DEFINITIVO',
      codigo: 'FIRMA_INVALIDA',
    });

    const maestro = await pedirMaestroFirmado({});
    const deCaja = maestro.find((a) => a.plu === 9104)!;
    await confirmarVinculo(escenario.admin, {
      productId: local.mortadela,
      ventasArticuloId: deCaja.id,
      plu: deCaja.plu,
      unidadDeVentas: deCaja.unidad,
      criterio: 'MANUAL',
    });
    await caja('reintentar-ya');
    await caja('procesar-stock');
    const despues = await eventoDe(ventas.mortadela);
    expect(despues.estado).toBe('ENVIADO');
    const ev = await prisma.stockSaleEvent.findMany({ where: { productId: local.mortadela } });
    expect(ev.map((x) => x.estado)).toEqual(['SIN_EFECTO']);
  });

  it('9. el mismo movimiento reenviado no descuenta dos veces', async () => {
    const asientos = await prisma.stockLedger.count();
    const r = await caja<{ status: number; cuerpo: { resultado: string } }>('reenviar', {
      clave: (await eventoDe(ventas.queso)).clave,
    });
    expect(r.status).toBe(200);
    expect(r.cuerpo.resultado).toBe('YA_APLICADO');
    expect(await prisma.stockLedger.count()).toBe(asientos);
    expect(await saldo(local.queso)).toBe('3.75');
  });

  it('10. con Compras caído la venta queda pendiente en Caja y entra una sola vez al volver', async () => {
    detenerCompras();
    await esperar('Compras detenido', comprasArriba, (v) => !v, 30);
    const { ventaId } = await caja<{ ventaId: string }>('vender', { plu: 9101, cantidad: '0.250' });
    await caja('procesar-stock');
    const caido = await eventoDe(ventaId);
    expect(caido.estado).toBe('ERROR');
    expect(caido.historial.at(-1)!.resultado).toMatch(/SIN_CONEXION|TIEMPO_AGOTADO/);
    console.info(`STOCK CON COMPRAS CAÍDO: ${caido.ultimoError}`);
    expect(await saldo(local.queso)).toBe('3.75');

    await arrancarCompras();
    await caja('reintentar-ya');
    await caja('procesar-stock');
    expect((await eventoDe(ventaId)).estado).toBe('ENVIADO');
    expect(await saldo(local.queso)).toBe('3.5');
    const asientos = await prisma.stockLedger.count({
      where: { productId: local.queso, type: 'SALE_OUT' },
    });
    expect(asientos).toBe(2);
  });
  it('11. una merma de Caja descuenta el libro y su anulación lo devuelve, una sola vez', async () => {
    const merma = await caja<{ id: string; clave: string }>('salida', {
      plu: 9101,
      cantidad: '0.200',
      motivo: 'DESPERDICIO',
    });
    await caja('procesar-stock');
    const ev = (await eventos()).find((x) => x.clave === merma.clave)!;
    expect(ev, JSON.stringify(ev)).toMatchObject({ estado: 'ENVIADO', razon: 'WASTE' });
    expect(await saldo(local.queso)).toBe('3.3');
    const salida = await prisma.stockLedger.findFirstOrThrow({
      where: { productId: local.queso, type: 'WASTE_OUT', direction: 'OUT' },
    });

    await caja('anular-salida', { id: merma.id });
    await caja('procesar-stock');
    const anulacion = (await eventos()).find((x) => x.razon === 'WASTE_CANCEL')!;
    expect(anulacion, JSON.stringify(anulacion)).toMatchObject({ estado: 'ENVIADO' });
    expect(await saldo(local.queso)).toBe('3.5');
    const vuelta = await prisma.stockLedger.findMany({
      where: { productId: local.queso, type: 'WASTE_OUT', direction: 'IN' },
    });
    expect(vuelta).toHaveLength(1);
    expect(vuelta[0]!.reversesId).toBe(salida.id);

    /* Reenviar la anulación no devuelve dos veces. */
    const otra = await caja<{ cuerpo: { resultado: string } }>('reenviar', {
      clave: anulacion.clave,
    });
    expect(otra.cuerpo.resultado).toBe('YA_APLICADO');
    expect(await saldo(local.queso)).toBe('3.5');
  });

  it('12. el consumo interno por unidad descuenta como consumo, no como venta', async () => {
    const consumo = await caja<{ id: string; clave: string }>('salida', {
      plu: 9102,
      cantidad: '2',
      motivo: 'CONSUMO_OPERATIVO',
    });
    await caja('procesar-stock');
    const ev = (await eventos()).find((x) => x.clave === consumo.clave)!;
    expect(ev, JSON.stringify(ev)).toMatchObject({
      estado: 'ENVIADO',
      razon: 'INTERNAL_USE',
      unidad: 'UNIT',
    });
    expect(await saldo(local.gaseosa)).toBe('19');
    expect(
      await prisma.stockLedger.count({
        where: { productId: local.gaseosa, type: 'INTERNAL_USE_OUT' },
      }),
    ).toBe(1);
  });
});
