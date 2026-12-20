import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createHmac } from 'node:crypto';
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
import { aplicarIngresoDeCompra } from '@/lib/services/stock-erp-recepcion';
import {
  abrirRecuento,
  guardarCantidadFisica,
  verRecuento,
  confirmarLineaDeRecuento,
} from '@/lib/services/stock-erp-correcciones';
import {
  recibirDeCaja,
  pendientesDeCaja,
  deficitTeorico,
  resolverPendienteDeCaja,
  type SobreDeCaja,
} from '@/lib/services/stock-erp-caja';
import { canonico } from '@/lib/services/ventas/contrato';
import { PERMISSIONS } from '@/lib/auth/permissions';
import { Decimal } from '@/lib/money';

/**
 * **Los movimientos de Ventas y Caja en el libro real** (20/12/2026), con el
 * circuito completo en Devoto y datos inventados:
 *
 *   apertura 50 kg de suprema → recepción de 20 → la Caja vende 12 → una
 *   elaboración usa 8 kg (y 10 huevos) y suma dos PLU de milanesa por sus kilos
 *   reales → esperado 50 kg. El recuento con 48 kg muestra −2 y se ajusta con
 *   autor y motivo.
 *
 * Además: una sola vez por clave, el corte, la correspondencia y la unidad, la
 * devolución con reingreso (y la que pasa por revisión), y la venta sin saldo
 * registrado, que nunca se bloquea: queda pendiente con su déficit teórico.
 */

let escenario: Escenario;
let quien: ReturnType<typeof comoUsuario>;
const SECRETO = 'secreto-de-prueba-de-ventas-y-caja-0123456789';
const ENTORNO = { secreto: SECRETO, ambiente: 'pruebas' };
const CORTE = { fecha: '2026-09-23', hora: '20:30' };

function con(permisos: string[]) {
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
  quien = con([
    PERMISSIONS.STOCKERP_APERTURA_PREPARAR,
    PERMISSIONS.STOCKERP_APERTURA_CONFIRMAR,
    PERMISSIONS.STOCKERP_ACTIVACION_HABILITAR,
    PERMISSIONS.STOCKERP_UNIDADES_CONFIGURAR,
    PERMISSIONS.STOCKERP_RECEPCION_PREPARAR,
    PERMISSIONS.STOCKERP_RECEPCION_CONFIRMAR,
    PERMISSIONS.STOCKERP_RECUENTO_PREPARAR,
    PERMISSIONS.STOCKERP_AJUSTE,
    PERMISSIONS.STOCKERP_VER,
  ]);
});
afterEach(() => vi.restoreAllMocks());

/* -------------------------------------------------------------------------- */

/** Un artículo de Compras vinculado al PLU de Ventas, con su unidad aprobada. */
async function articulo(plu: number, unidad: 'KG' | 'UNIT') {
  const p = await prisma.product.create({
    data: {
      internalCode: String(plu),
      normalizedName: `ARTICULO FICTICIO ${plu}`,
      purchaseUnit: unidad,
      saleMode: 'AL_CORTE',
      targetMarginPct: '0.45',
      marginBasis: 'SOBRE_COSTO',
      cashDiscountPct: '0',
      roundingRule: 'NEAREST_100',
      ventasPlu: plu,
      ventasVinculo: 'VINCULADO',
    },
  });
  await aprobarUnidadDeExistencia(quien, { productId: p.id, unidad, confirmado: true });
  return p;
}

async function apertura(branchId: string, contar: Map<string, string>) {
  const ap = await prepararApertura(quien, { branchId, ficticia: true });
  const vista = await verApertura(quien, ap.sessionId);
  for (const l of vista.lineas) {
    const cantidad = contar.get(l.productId);
    if (cantidad !== undefined) {
      if (new Decimal(cantidad).isZero()) await contarEnCero(quien, l.activationId);
      else await guardarConteo(quien, { activationId: l.activationId, cantidad });
    } else if (l.estado !== 'NO_SE_MANEJA') {
      await marcarNoSeManeja(quien, { activationId: l.activationId, motivo: 'No se trabaja acá.' });
    }
  }
  await fijarCorte(quien, { sessionId: ap.sessionId, ...CORTE });
  const lista = await verApertura(quien, ap.sessionId);
  await confirmarApertura(quien, {
    sessionId: ap.sessionId,
    confirmado: true,
    esperado: {
      contados: lista.resumen.CONTADO,
      ceros: lista.resumen.CONTADO_CERO,
      noSeManeja: lista.resumen.NO_SE_MANEJA,
    },
  });
}

async function recepcion(branchId: string, productId: string, cantidad: string) {
  const doc = await prisma.document.create({
    data: {
      branchId,
      supplierId: escenario.proveedorId,
      docType: 'FACTURA',
      letter: 'A',
      pointOfSale: '0001',
      number: '20001',
      fullNumber: 'A 0001-20001',
      issueDate: new Date('2026-09-24T03:00:00.000Z'),
      status: 'VALIDADO',
      total: '1210.00',
      netTotal: '1000.00',
      ivaTotal: '210.00',
      createdById: escenario.admin.id,
      validatedById: escenario.admin.id,
      validatedAt: new Date(),
      items: {
        create: [
          {
            lineNumber: 1,
            description: 'SUPREMA',
            quantity: cantidad,
            unit: 'KG',
            unitNetPrice: '100',
            grossSubtotal: '100',
            netAmount: '100',
            ivaRate: '0.21',
            ivaAmount: '21',
            totalCost: '121',
            unitCost: '121',
            productId,
            matchMethod: 'MANUAL',
          },
        ],
      },
    },
  });
  await aplicarIngresoDeCompra(quien, {
    documentId: doc.id,
    fecha: '2026-09-24',
    hora: '09:00',
    confirmado: true,
    motivo: null,
  });
}

let n = 0;
function sobre(tipo: string, contenido: Record<string, unknown>, clave?: string): SobreDeCaja {
  const k = clave ?? `prueba:${(n += 1)}`;
  return {
    contrato: 'stock.movimientos',
    version: 1,
    ambiente: 'pruebas',
    sintetico: true,
    clave: k,
    tipo,
    emitidoEn: '2026-09-24T12:00:00.000Z',
    contenido: { ...contenido, idempotency_key: k },
  };
}
const firmado = (s: SobreDeCaja, secreto = SECRETO) => ({
  sobre: s,
  firma: createHmac('sha256', secreto).update(canonico(s)).digest('hex'),
});
const enviar = (s: SobreDeCaja) => recibirDeCaja(firmado(s), ENTORNO);

function venta(plu: number, unidad: string, cantidad: string, cuando = '2026-09-24T13:00:00.000Z') {
  return sobre('STOCK_OUT', {
    product_plu: String(plu),
    branch_code: 'devoto',
    direction: 'OUT',
    unit: unidad,
    quantity: cantidad,
    occurred_at: cuando,
    sale_id: 'venta-1',
    sale_line_id: 'venta-1:renglon-1',
    renglon_id: 'renglon-1',
    reason: 'SALE',
  });
}

async function saldo(productId: string) {
  const f = await prisma.stockBalance.findUnique({
    where: { productId_branchId: { productId, branchId: escenario.sucursales.devoto } },
  });
  return f ? new Decimal(f.quantity.toString()).toFixed(3) : null;
}

/* -------------------------------------------------------------------------- */

describe('el circuito completo en Devoto', () => {
  it('50 + 20 − 12 − 8 = 50; huevos por unidad; milanesas por sus kilos; recuento 48 → −2 y ajuste', async () => {
    const devoto = escenario.sucursales.devoto;
    const suprema = await articulo(3101, 'KG');
    const huevo = await articulo(3102, 'UNIT');
    const milaPromo = await articulo(3103, 'KG');
    const milaPremium = await articulo(3104, 'KG');
    await apertura(
      devoto,
      new Map([
        [suprema.id, '50'],
        [huevo.id, '120'],
        [milaPromo.id, '0'],
        [milaPremium.id, '0'],
      ]),
    );
    expect(await saldo(suprema.id)).toBe('50.000');

    await recepcion(devoto, suprema.id, '20');
    expect(await saldo(suprema.id)).toBe('70.000');

    // La Caja vende 12 kg de suprema.
    const s12 = venta(3101, 'KG', '12.000');
    const v = await enviar(s12);
    expect(v.status).toBe(200);
    expect(v.cuerpo).toMatchObject({ resultado: 'APLICADO', estado: 'ASENTADO' });
    expect(await saldo(suprema.id)).toBe('58.000');
    // Reenviar el mismo sobre no descuenta dos veces.
    expect((await enviar(s12)).cuerpo).toMatchObject({ resultado: 'YA_APLICADO' });
    expect(await saldo(suprema.id)).toBe('58.000');
    // Trazabilidad hasta el renglón vendido.
    const mov = await prisma.stockLedger.findFirstOrThrow({ where: { type: 'SALE_OUT' } });
    expect(mov.sourceSystem).toBe('ventas-y-caja');
    expect(JSON.parse(mov.notes ?? '{}')).toMatchObject({ venta: 'venta-1', renglon: 'renglon-1' });

    // La elaboración: 8 kg de suprema y 10 huevos; dos PLU de milanesa por sus kilos reales.
    const e = await enviar(
      sobre('STOCK_TRANSFORMACION', {
        branch_code: 'devoto',
        occurred_at: '2026-09-24T15:00:00.000Z',
        production_id: '11111111-1111-4111-8111-111111111111',
        production_number: 'EL-OT-DEV-000001',
        reason: 'PRODUCTION',
        inputs: [
          { product_plu: '3101', unit: 'KG', quantity: '8.000' },
          { product_plu: '3102', unit: 'UNIT', quantity: '10.000' },
        ],
        outputs: [
          { product_plu: '3103', unit: 'KG', quantity: '4.215' },
          { product_plu: '3104', unit: 'KG', quantity: '4.960' },
        ],
      }),
    );
    expect(e.cuerpo).toMatchObject({ resultado: 'APLICADO', estado: 'ASENTADO' });
    expect(await saldo(suprema.id)).toBe('50.000');
    expect(await saldo(huevo.id)).toBe('110.000');
    expect(await saldo(milaPromo.id)).toBe('4.215');
    expect(await saldo(milaPremium.id)).toBe('4.960');
    const op = await prisma.stockOperation.findFirstOrThrow({ where: { kind: 'ELABORACION' } });
    expect(op.movementCount).toBe(4);
    expect(
      await prisma.stockLedger.count({ where: { operationId: op.id, type: 'PRODUCTION_OUT' } }),
    ).toBe(2);

    // La venta posterior descuenta la milanesa vendida.
    await enviar(venta(3103, 'KG', '1.500', '2026-09-24T18:00:00.000Z'));
    expect(await saldo(milaPromo.id)).toBe('2.715');

    // El recuento existente: 50 esperados; con 48 físicos, −2; el ajuste queda auditado.
    const { sessionId } = await abrirRecuento(quien, { branchId: devoto });
    const g = await guardarCantidadFisica(quien, { sessionId, productId: suprema.id, cantidadFisica: '48' });
    expect(g.diferencia).toBe('-2');
    const vista = await verRecuento(quien, sessionId);
    expect(vista.lineas[0]!.saldoEsperado).toBe('50');
    const linea = await prisma.stockCountLine.findFirstOrThrow({ where: { sessionId } });
    await confirmarLineaDeRecuento(quien, {
      lineaId: linea.id,
      confirmado: true,
      motivo: 'Recuento de suprema en Devoto',
    });
    expect(await saldo(suprema.id)).toBe('48.000');
    expect(await prisma.stockLedger.count({ where: { type: 'ADJUSTMENT_OUT' } })).toBe(1);
  });
});

describe('reglas de la puerta', () => {
  async function base() {
    const suprema = await articulo(3201, 'KG');
    await apertura(escenario.sucursales.devoto, new Map([[suprema.id, '10']]));
    return suprema;
  }

  it('lo anterior al corte ya está contado: se registra y no mueve el saldo', async () => {
    const suprema = await base();
    const r = await enviar(venta(3201, 'KG', '2.000', '2026-09-23T10:00:00.000Z'));
    expect(r.cuerpo).toMatchObject({ resultado: 'APLICADO', estado: 'INCLUIDO_EN_APERTURA' });
    expect(await saldo(suprema.id)).toBe('10.000');
  });

  it('una venta sin saldo registrado no se bloquea: queda pendiente con su déficit y no se ajusta sola', async () => {
    const suprema = await base();
    const r = await enviar(venta(3201, 'KG', '15.000'));
    expect(r.status).toBe(200);
    expect(r.cuerpo).toMatchObject({
      resultado: 'APLICADO',
      estado: 'PENDIENTE_SALDO',
      pendienteDeSaldo: true,
      deficit: [{ plu: '3201', faltante: '5.000' }],
    });
    expect(await saldo(suprema.id), 'el libro no se toca').toBe('10.000');
    const pend = await pendientesDeCaja(quien);
    expect(pend).toHaveLength(1);
    const d = await deficitTeorico(escenario.sucursales.devoto);
    expect(d.get(suprema.id)?.pendienteSalida.toFixed(3)).toBe('15.000');
    // Asentarlo todavía no se puede: falta saldo.
    await expect(
      resolverPendienteDeCaja(quien, { id: pend[0]!.id, accion: 'ASENTAR', motivo: 'Probar asentar' }),
    ).rejects.toThrow(/no alcanza/);
    // Un recuento ya lo reflejó: se da por absorbido, con motivo y sin mover el libro.
    await resolverPendienteDeCaja(quien, {
      id: pend[0]!.id,
      accion: 'ABSORBIDO_EN_RECUENTO',
      motivo: 'El recuento del lunes ya lo contempla',
    });
    expect(await pendientesDeCaja(quien)).toHaveLength(0);
    expect(await saldo(suprema.id)).toBe('10.000');
  });

  it('un pendiente se asienta cuando hay saldo, con la fecha original del hecho', async () => {
    const suprema = await base();
    await enviar(venta(3201, 'KG', '15.000'));
    await recepcion(escenario.sucursales.devoto, suprema.id, '20');
    const [p] = await pendientesDeCaja(quien);
    await resolverPendienteDeCaja(quien, { id: p!.id, accion: 'ASENTAR', motivo: 'Ya entró la compra' });
    expect(await saldo(suprema.id)).toBe('15.000');
  });

  it('firma, correspondencia, unidad y clave repetida con otro contenido', async () => {
    await base();
    const s = venta(3201, 'KG', '1.000');
    expect((await recibirDeCaja(firmado(s, 'otro-secreto-que-no-es-0123456789'), ENTORNO)).status).toBe(401);
    expect((await enviar(venta(9999, 'KG', '1.000'))).cuerpo).toMatchObject({
      resultado: 'RECHAZO_TEMPORAL',
      codigo: 'SIN_CORRESPONDENCIA',
    });
    expect((await enviar(venta(3201, 'UNIT', '1.000'))).cuerpo).toMatchObject({
      resultado: 'RECHAZO_DEFINITIVO',
      codigo: 'UNIDAD_DISTINTA',
    });
    await enviar(s);
    const otra = { ...s, contenido: { ...(s.contenido as object), quantity: '2.000' } };
    expect((await enviar(otra)).cuerpo).toMatchObject({ codigo: 'CONFLICTO_DE_CLAVE' });
  });

  it('devolución vendible reingresa; la que va a revisión espera y vuelve al resolverse', async () => {
    const suprema = await base();
    const devolucion = (destino: string, clave: string) =>
      sobre(
        'STOCK_IN',
        {
          product_plu: '3201',
          branch_code: 'devoto',
          direction: 'IN',
          unit: 'KG',
          quantity: '1.000',
          occurred_at: '2026-09-25T10:00:00.000Z',
          sale_id: 'venta-9',
          sale_line_id: 'renglon-9',
          return_id: 'devolucion-1',
          reason: 'RETURN',
          destination: destino,
        },
        clave,
      );
    await enviar(devolucion('VENDIBLE', 'dev:1'));
    expect(await saldo(suprema.id)).toBe('11.000');
    const r = await enviar(devolucion('REVISION', 'dev:2'));
    expect(r.cuerpo).toMatchObject({ estado: 'SIN_EFECTO' });
    expect(await saldo(suprema.id)).toBe('11.000');
    await enviar(
      sobre('STOCK_DESTINO', {
        branch_code: 'devoto',
        return_id: 'devolucion-1',
        line: 'renglon-9:',
        from: 'REVISION',
        to: 'VENDIBLE',
        quantity: '1.000',
        occurred_at: '2026-09-25T12:00:00.000Z',
      }),
    );
    expect(await saldo(suprema.id)).toBe('12.000');
  });

  it('la anulación de una elaboración devuelve los insumos y saca los productos', async () => {
    const suprema = await base();
    const mila = await articulo(3203, 'KG');
    await prisma.productStockActivation.deleteMany({ where: { productId: mila.id } });
    // Sin apertura de la milanesa: su línea no mueve el saldo (la cubre su conteo).
    const e = await enviar(
      sobre('STOCK_TRANSFORMACION', {
        branch_code: 'devoto',
        occurred_at: '2026-09-24T15:00:00.000Z',
        production_id: '22222222-2222-4222-8222-222222222222',
        reason: 'PRODUCTION',
        inputs: [{ product_plu: '3201', unit: 'KG', quantity: '4.000' }],
        outputs: [{ product_plu: '3203', unit: 'KG', quantity: '4.500' }],
      }),
    );
    expect(e.cuerpo).toMatchObject({ estado: 'ASENTADO' });
    expect(await saldo(suprema.id)).toBe('6.000');
    await enviar(
      sobre('STOCK_TRANSFORMACION', {
        branch_code: 'devoto',
        occurred_at: '2026-09-24T16:00:00.000Z',
        production_id: '22222222-2222-4222-8222-222222222222',
        reason: 'PRODUCTION_CANCEL',
        inputs: [{ product_plu: '3201', unit: 'KG', quantity: '4.000' }],
        outputs: [{ product_plu: '3203', unit: 'KG', quantity: '4.500' }],
      }),
    );
    expect(await saldo(suprema.id)).toBe('10.000');
  });
});
