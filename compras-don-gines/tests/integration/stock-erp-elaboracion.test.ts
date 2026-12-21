import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createHmac, randomUUID } from 'node:crypto';
import { prisma } from '@/lib/db';
import { limpiarBase, sembrarEscenario, comoUsuario, type Escenario } from './ayudas';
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
import { CONTRATO_MOVIMIENTOS } from '@/lib/services/ventas/contrato-stock';
import { canonico } from '@/lib/services/ventas/contrato';
import { elaboracionesEnEspera } from '@/lib/services/stock-erp-elaboracion';
import { POST } from '@/app/api/stock-erp/movimientos-de-venta/route';
import { PERMISSIONS } from '@/lib/auth/permissions';

/**
 * # La Caja también elabora y resuelve devoluciones en revisión
 *
 * Además de vender y devolver, Ventas y Caja manda por el MISMO punto de entrada
 * (`/api/stock-erp/movimientos-de-venta`) dos tipos más:
 *
 * - `STOCK_TRANSFORMACION`: una elaboración. Los insumos salen y el producto
 *   entra, en una sola operación del libro. Una anulación hace lo contrario.
 * - `STOCK_DESTINO`: una devolución que quedó en revisión se declara vendible
 *   (entra al saldo) o merma (queda sin efecto).
 *
 * Las reglas son las mismas que las de una venta: PLU oficial de Caja vinculado,
 * artículo activo en la sucursal, misma unidad, nada de negativos (espera con
 * el déficit), nada antes del corte y el mismo hecho una sola vez.
 *
 * Todo con datos inventados sobre aperturas ficticias. Las pruebas pasan por la
 * ruta real, con el sobre firmado como lo firma la Caja.
 */

const SECRETO = 'secreto-solo-de-pruebas';
const AMBIENTE = 'pruebas';
const CORTE = { fecha: '2026-09-23', hora: '20:30' };
const DESPUES_DEL_CORTE = '2026-12-20T15:00:00.000Z';

let escenario: Escenario;
let preparador: ReturnType<typeof comoUsuario>;
const entornoPrevio = {
  secreto: process.env.VENTAS_SECRETO_COMPRAS,
  ambiente: process.env.VENTAS_AMBIENTE,
};

beforeEach(async () => {
  process.env.VENTAS_SECRETO_COMPRAS = SECRETO;
  process.env.VENTAS_AMBIENTE = AMBIENTE;
  await limpiarBase();
  escenario = await sembrarEscenario();
  preparador = comoUsuario({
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
      PERMISSIONS.STOCKERP_ACTIVACION_HABILITAR,
      PERMISSIONS.STOCKERP_UNIDADES_CONFIGURAR,
      PERMISSIONS.STOCKERP_APERTURA_CONFIRMAR,
    ],
    scopeAllBranches: true,
  });
});

afterEach(() => {
  process.env.VENTAS_SECRETO_COMPRAS = entornoPrevio.secreto;
  process.env.VENTAS_AMBIENTE = entornoPrevio.ambiente;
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
  await aprobarUnidadDeExistencia(preparador, {
    productId: p.id,
    unidad,
    confirmado: true,
  });
  return p;
}

async function aperturaDe(branchId: string, contar: { productId: string; cantidad: string }[]) {
  const ap = await prepararApertura(preparador, { branchId, ficticia: true });
  const vista = await verApertura(preparador, ap.sessionId);
  const aContar = new Map(contar.map((c) => [c.productId, c.cantidad]));
  for (const l of vista.lineas) {
    const cantidad = aContar.get(l.productId);
    if (cantidad !== undefined && Number(cantidad) === 0) {
      await contarEnCero(preparador, l.activationId);
    } else if (cantidad !== undefined) {
      await guardarConteo(preparador, {
        activationId: l.activationId,
        cantidad,
      });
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

/** Firma y manda un sobre por la ruta real, como lo hace la Caja. */
async function enviar(tipo: string, contenido: Record<string, unknown>) {
  const sobre = {
    contrato: CONTRATO_MOVIMIENTOS.nombre,
    version: CONTRATO_MOVIMIENTOS.version,
    ambiente: AMBIENTE,
    sintetico: true,
    clave: String(contenido.idempotency_key),
    tipo,
    emitidoEn: new Date().toISOString(),
    contenido,
  };
  const firma = createHmac('sha256', SECRETO).update(canonico(sobre)).digest('hex');
  const r = await POST(
    new Request('http://localhost/api/stock-erp/movimientos-de-venta', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sobre, firma }),
    }) as never,
  );
  return (await r.json()) as {
    resultado: string;
    codigo?: string;
    mensaje?: string;
    acuse?: { referencia: string };
  };
}

function elaboracion(datos: {
  id?: string;
  sucursal?: string;
  motivo?: 'PRODUCTION' | 'PRODUCTION_CANCEL';
  entran: { plu: string; cantidad: string; unidad?: 'KG' | 'UNIT' }[];
  salen: { plu: string; cantidad: string; unidad?: 'KG' | 'UNIT' }[];
  cuando?: string;
}) {
  const id = datos.id ?? randomUUID();
  const motivo = datos.motivo ?? 'PRODUCTION';
  const linea = (l: { plu: string; cantidad: string; unidad?: 'KG' | 'UNIT' }) => ({
    product_plu: l.plu,
    unit: l.unidad ?? 'KG',
    quantity: l.cantidad,
  });
  return {
    branch_code: datos.sucursal ?? 'devoto',
    occurred_at: datos.cuando ?? DESPUES_DEL_CORTE,
    production_id: id,
    production_number: 'E-0001',
    reason: motivo,
    inputs: datos.salen.map(linea),
    outputs: datos.entran.map(linea),
    idempotency_key: `${id}:${motivo}`,
  };
}

const saldoDe = async (productId: string, branchId: string) =>
  (
    await prisma.stockBalance.findUnique({
      where: { productId_branchId: { productId, branchId } },
    })
  )?.quantity?.toString() ?? null;

describe('una elaboración desde la Caja', () => {
  it('saca los insumos, suma el producto, en una sola operación y una sola vez', async () => {
    const jamon = await articulo('8101', 8101, 'KG');
    const pan = await articulo('8102', 8102, 'UNIT');
    const sandwich = await articulo('8103', 8103, 'UNIT');
    await aperturaDe(escenario.sucursales.devoto, [
      { productId: jamon.id, cantidad: '5.000' },
      { productId: pan.id, cantidad: '20.000' },
      { productId: sandwich.id, cantidad: '0.000' },
    ]);

    const e = elaboracion({
      salen: [
        { plu: '8101', cantidad: '0.600' },
        { plu: '8102', cantidad: '6.000', unidad: 'UNIT' },
      ],
      entran: [{ plu: '8103', cantidad: '6.000', unidad: 'UNIT' }],
    });
    const r = await enviar('STOCK_TRANSFORMACION', e);
    expect(r.resultado).toBe('APLICADO');

    expect(await saldoDe(jamon.id, escenario.sucursales.devoto)).toBe('4.4');
    expect(await saldoDe(pan.id, escenario.sucursales.devoto)).toBe('14');
    expect(await saldoDe(sandwich.id, escenario.sucursales.devoto)).toBe('6');

    const asientos = await prisma.stockLedger.findMany({
      where: { type: { in: ['PRODUCTION_OUT', 'PRODUCTION_IN'] } },
      orderBy: { idempotencyKey: 'asc' },
    });
    expect(asientos).toHaveLength(3);
    expect(new Set(asientos.map((a) => a.operationId)).size).toBe(1);
    expect(asientos.map((a) => a.pluOficialHistorico).sort()).toEqual(['8101', '8102', '8103']);
    const operacion = await prisma.stockOperation.findUniqueOrThrow({
      where: { id: asientos[0]!.operationId! },
    });
    expect(operacion.kind).toBe('ELABORACION');

    /* El reintento de la red no mueve nada. */
    const otra = await enviar('STOCK_TRANSFORMACION', e);
    expect(otra.resultado).toBe('YA_APLICADO');
    expect(await saldoDe(jamon.id, escenario.sucursales.devoto)).toBe('4.4');
    expect(
      await prisma.stockLedger.count({
        where: { type: { in: ['PRODUCTION_OUT', 'PRODUCTION_IN'] } },
      }),
    ).toBe(3);
  });

  it('sin insumo suficiente espera con el déficit y entra cuando hay saldo', async () => {
    const jamon = await articulo('8111', 8111, 'KG');
    const sandwich = await articulo('8113', 8113, 'UNIT');
    await aperturaDe(escenario.sucursales.devoto, [
      { productId: jamon.id, cantidad: '0.200' },
      { productId: sandwich.id, cantidad: '0.000' },
    ]);
    const e = elaboracion({
      salen: [{ plu: '8111', cantidad: '0.500' }],
      entran: [{ plu: '8113', cantidad: '5.000', unidad: 'UNIT' }],
    });
    const r = await enviar('STOCK_TRANSFORMACION', e);
    expect(r).toMatchObject({
      resultado: 'RECHAZO_TEMPORAL',
      codigo: 'SALDO_INSUFICIENTE',
    });
    expect(r.mensaje).toContain('PLU 8111: saldo 0.2, faltan 0.3');
    /* Ni negativo ni ajuste automático: el saldo queda como estaba. */
    expect(await saldoDe(jamon.id, escenario.sucursales.devoto)).toBe('0.2');
    const espera = await elaboracionesEnEspera();
    expect(espera).toHaveLength(1);
    expect(espera[0]!.motivo).toContain('SALDO_INSUFICIENTE');

    /* Una devolución vendible repone el jamón; el reintento entra. */
    await enviar('STOCK_IN', {
      product_plu: '8111',
      branch_code: 'devoto',
      direction: 'IN',
      unit: 'KG',
      quantity: '0.300',
      occurred_at: DESPUES_DEL_CORTE,
      sale_id: randomUUID(),
      sale_line_id: 'renglon-1',
      reason: 'RETURN',
      destination: 'VENDIBLE',
      idempotency_key: `${randomUUID()}:renglon-1`,
    });
    const reintento = await enviar('STOCK_TRANSFORMACION', e);
    expect(reintento.resultado).toBe('APLICADO');
    expect(await saldoDe(jamon.id, escenario.sucursales.devoto)).toBe('0');
    expect(await saldoDe(sandwich.id, escenario.sucursales.devoto)).toBe('5');
    expect(await elaboracionesEnEspera()).toHaveLength(0);
  });

  it('la anulación devuelve los insumos y saca el producto', async () => {
    const jamon = await articulo('8121', 8121, 'KG');
    const sandwich = await articulo('8123', 8123, 'UNIT');
    await aperturaDe(escenario.sucursales.devoto, [
      { productId: jamon.id, cantidad: '2.000' },
      { productId: sandwich.id, cantidad: '0.000' },
    ]);
    const id = randomUUID();
    const lineas = {
      salen: [{ plu: '8121', cantidad: '1.000' }],
      entran: [{ plu: '8123', cantidad: '4.000', unidad: 'UNIT' as const }],
    };
    expect((await enviar('STOCK_TRANSFORMACION', elaboracion({ id, ...lineas }))).resultado).toBe(
      'APLICADO',
    );
    expect(await saldoDe(jamon.id, escenario.sucursales.devoto)).toBe('1');
    const anulacion = await enviar(
      'STOCK_TRANSFORMACION',
      elaboracion({ id, motivo: 'PRODUCTION_CANCEL', ...lineas }),
    );
    expect(anulacion.resultado).toBe('APLICADO');
    expect(await saldoDe(jamon.id, escenario.sucursales.devoto)).toBe('2');
    expect(await saldoDe(sandwich.id, escenario.sucursales.devoto)).toBe('0');
  });

  it('una anulación de algo que nunca entró deja las dos sin efecto', async () => {
    const jamon = await articulo('8131', 8131, 'KG');
    const sandwich = await articulo('8133', 8133, 'UNIT');
    await aperturaDe(escenario.sucursales.devoto, [
      { productId: jamon.id, cantidad: '0.100' },
      { productId: sandwich.id, cantidad: '0.000' },
    ]);
    const id = randomUUID();
    const lineas = {
      salen: [{ plu: '8131', cantidad: '1.000' }],
      entran: [{ plu: '8133', cantidad: '4.000', unidad: 'UNIT' as const }],
    };
    /* La anulación llega primero: espera a la original. */
    const antes = await enviar(
      'STOCK_TRANSFORMACION',
      elaboracion({ id, motivo: 'PRODUCTION_CANCEL', ...lineas }),
    );
    expect(antes).toMatchObject({
      resultado: 'RECHAZO_TEMPORAL',
      codigo: 'ELABORACION_NO_RECIBIDA',
    });

    expect((await enviar('STOCK_TRANSFORMACION', elaboracion({ id, ...lineas }))).codigo).toBe(
      'SALDO_INSUFICIENTE',
    );
    const anulacion = await enviar(
      'STOCK_TRANSFORMACION',
      elaboracion({ id, motivo: 'PRODUCTION_CANCEL', ...lineas }),
    );
    expect(anulacion.resultado).toBe('APLICADO');
    const filas = await prisma.stockProductionEvent.findMany({
      where: { productionId: id },
    });
    expect(filas.map((f) => f.estado).sort()).toEqual(['SIN_EFECTO', 'SIN_EFECTO']);
    /* La original ya no se asienta aunque después haya saldo. */
    expect((await enviar('STOCK_TRANSFORMACION', elaboracion({ id, ...lineas }))).resultado).toBe(
      'YA_APLICADO',
    );
    expect(await saldoDe(jamon.id, escenario.sucursales.devoto)).toBe('0.1');
    expect(await prisma.stockLedger.count({ where: { type: 'PRODUCTION_OUT' } })).toBe(0);
  });

  it('lo elaborado antes del corte queda sin efecto', async () => {
    const jamon = await articulo('8141', 8141, 'KG');
    await aperturaDe(escenario.sucursales.devoto, [{ productId: jamon.id, cantidad: '2.000' }]);
    const r = await enviar(
      'STOCK_TRANSFORMACION',
      elaboracion({
        salen: [{ plu: '8141', cantidad: '1.000' }],
        entran: [],
        cuando: '2026-09-20T12:00:00.000Z',
      }),
    );
    expect(r.resultado).toBe('APLICADO');
    expect(await saldoDe(jamon.id, escenario.sucursales.devoto)).toBe('2');
    const fila = await prisma.stockProductionEvent.findFirstOrThrow();
    expect(fila.estado).toBe('SIN_EFECTO');
  });
});

describe('el destino de una devolución en revisión', () => {
  /** Como la Caja: la clave de la entrada es `devolución:renglón:artículo`. */
  async function devolucionEnRevision(
    plu: string,
    retorno: string,
    cantidad: string,
    articulo = `articulo-${plu}`,
    venta: string = randomUUID(),
    unidad: 'KG' | 'UNIT' = 'KG',
  ) {
    return enviar('STOCK_IN', {
      product_plu: plu,
      branch_code: 'devoto',
      direction: 'IN',
      unit: unidad,
      quantity: cantidad,
      occurred_at: DESPUES_DEL_CORTE,
      sale_id: venta,
      sale_line_id: 'renglon-1',
      reason: 'RETURN',
      return_id: retorno,
      destination: 'REVISION',
      idempotency_key: `${retorno}:renglon-1:${articulo}`,
    });
  }

  it('vendible: entra al saldo una sola vez', async () => {
    const queso = await articulo('8201', 8201, 'KG');
    await aperturaDe(escenario.sucursales.devoto, [{ productId: queso.id, cantidad: '1.000' }]);
    const retorno = randomUUID();
    await devolucionEnRevision('8201', retorno, '0.400');
    expect(await saldoDe(queso.id, escenario.sucursales.devoto)).toBe('1');

    const destino = {
      branch_code: 'devoto',
      return_id: retorno,
      line: 'renglon-1',
      from: 'REVISION',
      to: 'VENDIBLE',
      quantity: '0.400',
      occurred_at: '2026-12-20T18:00:00.000Z',
      idempotency_key: `${retorno}:renglon-1:destino`,
    };
    expect((await enviar('STOCK_DESTINO', destino)).resultado).toBe('APLICADO');
    expect(await saldoDe(queso.id, escenario.sucursales.devoto)).toBe('1.4');
    const repetido = await enviar('STOCK_DESTINO', destino);
    expect(repetido, JSON.stringify(repetido)).toMatchObject({
      resultado: 'YA_APLICADO',
    });
    expect(await saldoDe(queso.id, escenario.sucursales.devoto)).toBe('1.4');
  });

  it('merma: queda registrada sin mover el saldo', async () => {
    const queso = await articulo('8202', 8202, 'KG');
    await aperturaDe(escenario.sucursales.devoto, [{ productId: queso.id, cantidad: '1.000' }]);
    const retorno = randomUUID();
    await devolucionEnRevision('8202', retorno, '0.400');
    const r = await enviar('STOCK_DESTINO', {
      branch_code: 'devoto',
      return_id: retorno,
      line: 'renglon-1',
      from: 'REVISION',
      to: 'MERMA',
      quantity: '0.400',
      occurred_at: '2026-12-20T18:00:00.000Z',
      idempotency_key: `${retorno}:renglon-1:destino`,
    });
    expect(r.resultado).toBe('APLICADO');
    expect(await saldoDe(queso.id, escenario.sucursales.devoto)).toBe('1');
  });

  it('un combo: cada componente entra con su propia cantidad, entero o de a uno', async () => {
    const queso = await articulo('8211', 8211, 'KG');
    const pan = await articulo('8212', 8212, 'UNIT');
    const vino = await articulo('8213', 8213, 'UNIT');
    await aperturaDe(escenario.sucursales.devoto, [
      { productId: queso.id, cantidad: '1.000' },
      { productId: pan.id, cantidad: '1.000' },
      { productId: vino.id, cantidad: '1.000' },
    ]);
    /* Dos combos devueltos enteros a revisión: 0,250 kg de queso y 2 panes cada uno. */
    const entero = randomUUID();
    const venta = randomUUID();
    await devolucionEnRevision('8211', entero, '0.500', 'art-queso', venta);
    await devolucionEnRevision('8212', entero, '4.000', 'art-pan', venta, 'UNIT');
    const r = await enviar('STOCK_DESTINO', {
      branch_code: 'devoto',
      return_id: entero,
      line: 'renglon-1:',
      from: 'REVISION',
      to: 'VENDIBLE',
      quantity: '2.000',
      occurred_at: '2026-12-20T18:00:00.000Z',
      idempotency_key: `revision:${entero}:renglon-1:`,
    });
    expect(r.resultado).toBe('APLICADO');
    /* La cantidad es la de cada componente, no la de la línea (2 combos). */
    expect(await saldoDe(queso.id, escenario.sucursales.devoto)).toBe('1.5');
    expect(await saldoDe(pan.id, escenario.sucursales.devoto)).toBe('5');

    /* Un componente suelto: la línea nombra el artículo del combo. */
    const suelto = randomUUID();
    await devolucionEnRevision('8213', suelto, '1.000', 'art-vino', venta, 'UNIT');
    await devolucionEnRevision('8211', suelto, '0.250', 'art-queso', venta);
    const s = await enviar('STOCK_DESTINO', {
      branch_code: 'devoto',
      return_id: suelto,
      line: 'renglon-1:art-vino',
      from: 'REVISION',
      to: 'VENDIBLE',
      quantity: '1.000',
      occurred_at: '2026-12-20T18:00:00.000Z',
      idempotency_key: `revision:${suelto}:renglon-1:art-vino`,
    });
    expect(s.resultado).toBe('APLICADO');
    expect(await saldoDe(vino.id, escenario.sucursales.devoto)).toBe('2');
    expect(await saldoDe(queso.id, escenario.sucursales.devoto)).toBe('1.5');
  });

  it('si la devolución original todavía no llegó, espera', async () => {
    const r = await enviar('STOCK_DESTINO', {
      branch_code: 'devoto',
      return_id: randomUUID(),
      line: 'renglon-1',
      from: 'REVISION',
      to: 'VENDIBLE',
      quantity: '0.400',
      occurred_at: '2026-12-20T18:00:00.000Z',
      idempotency_key: `${randomUUID()}:renglon-1:destino`,
    });
    expect(r).toMatchObject({
      resultado: 'RECHAZO_TEMPORAL',
      codigo: 'DEVOLUCION_NO_RECIBIDA',
    });
  });
});

describe('la firma sigue mandando', () => {
  it('un sobre de elaboración mal firmado no se mira', async () => {
    const e = elaboracion({
      salen: [{ plu: '1', cantidad: '1.000' }],
      entran: [],
    });
    const sobre = {
      contrato: CONTRATO_MOVIMIENTOS.nombre,
      version: CONTRATO_MOVIMIENTOS.version,
      ambiente: AMBIENTE,
      sintetico: true,
      clave: e.idempotency_key,
      tipo: 'STOCK_TRANSFORMACION',
      emitidoEn: new Date().toISOString(),
      contenido: e,
    };
    const r = await POST(
      new Request('http://localhost/api/stock-erp/movimientos-de-venta', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sobre, firma: 'ab'.repeat(32) }),
      }) as never,
    );
    const cuerpo = (await r.json()) as { resultado: string; codigo: string };
    expect(cuerpo).toMatchObject({
      resultado: 'RECHAZO_DEFINITIVO',
      codigo: 'FIRMA_INVALIDA',
    });
    expect(await prisma.stockProductionEvent.count()).toBe(0);
  });
});
