import { describe, it, expect, beforeEach } from 'vitest';
import { randomUUID } from 'node:crypto';
import { prisma } from '@/lib/db';
import { limpiarBase, sembrarEscenario, comoUsuario, type Escenario } from './ayudas';
import {
  prepararApertura,
  verApertura,
  guardarConteo,
  marcarNoSeManeja,
  fijarCorte,
  confirmarApertura,
} from '@/lib/services/stock-erp-apertura';
import { aprobarUnidadDeExistencia } from '@/lib/services/stock-erp-unidades';
import {
  asentarMovimientoDeVenta,
  cambiarInterruptorDeVentas,
  interruptorDeVentasReales,
  ventasEnEspera,
  type MovimientoVerificado,
} from '@/lib/services/stock-erp-ventas';
import { CONTRATO_MOVIMIENTOS } from '@/lib/services/ventas/contrato-stock';
import { PERMISSIONS } from '@/lib/auth/permissions';

/**
 * # Las ventas descuentan del libro
 *
 * Es la pieza que faltaba y la que vuelve inventario a un saldo: hasta acá el
 * libro sólo subía —aperturas, recepciones, traslados— y los comentarios de los
 * cuatro interruptores decían todos la misma frase, «mientras las ventas no
 * descuenten no hay con qué verificar nada contra la góndola».
 *
 * Lo que se afirma acá son las tres promesas del módulo, y ninguna es decorativa:
 *
 * 1. **Nada se pierde en silencio.** Lo que no se puede aplicar queda esperando
 *    con su motivo y Ventas lo reintenta. Un «aplicado» que archiva sin asentar
 *    sería lo peor que puede hacer este extremo: la mercadería vendida y el
 *    saldo quieto, sin que nadie se entere hasta el próximo recuento.
 * 2. **No se inventa stock.** Una venta sin saldo del cual salir espera. No se
 *    fuerza un negativo ni se da por hecho un ingreso que nadie cargó.
 * 3. **El mismo hecho se asienta una sola vez.** Un corte de red hace llegar el
 *    mismo renglón dos veces y el segundo no mueve nada.
 *
 * Todo con datos inventados sobre una apertura ficticia: ningún dato de una
 * venta real entra a las pruebas.
 */

let escenario: Escenario;
let preparador: ReturnType<typeof comoUsuario>;
let configurador: ReturnType<typeof comoUsuario>;

const CORTE = { fecha: '2026-09-23', hora: '20:30' };
/** Cualquier instante posterior al corte sirve: la venta pasó después. */
const CUANDO_SE_VENDIO = '2026-12-20T15:00:00.000Z';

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

const DE_APERTURA = [
  PERMISSIONS.STOCKERP_APERTURA_PREPARAR,
  PERMISSIONS.STOCKERP_ACTIVACION_HABILITAR,
  PERMISSIONS.STOCKERP_UNIDADES_CONFIGURAR,
  PERMISSIONS.STOCKERP_APERTURA_CONFIRMAR,
];

beforeEach(async () => {
  await limpiarBase();
  escenario = await sembrarEscenario();
  preparador = con(DE_APERTURA);
  configurador = con([...DE_APERTURA, PERMISSIONS.STOCKERP_MODULO_CONFIGURAR]);
});

/* ========================================================================== *
 * Escenario: un artículo vinculado al maestro de Ventas, contado en Devoto
 * ========================================================================== */

/**
 * Un artículo de Compras **vinculado** al maestro de Ventas.
 *
 * El vínculo es parte del escenario y no un detalle: sin él el movimiento no
 * sabe de qué artículo de Compras se trata, y esa es justamente una de las
 * esperas que se prueban más abajo.
 */
async function articuloVinculado(opciones: {
  codigoInterno: string;
  plu: number;
  unidad: 'KG' | 'UNIT';
  vinculado?: boolean;
}) {
  const p = await prisma.product.create({
    data: {
      internalCode: opciones.codigoInterno,
      normalizedName: `ARTICULO DE PRUEBA ${opciones.codigoInterno}`,
      purchaseUnit: opciones.unidad,
      saleMode: opciones.unidad === 'KG' ? 'AL_CORTE' : 'FETEABLE',
      targetMarginPct: '0.45',
      marginBasis: 'SOBRE_COSTO',
      cashDiscountPct: '0',
      roundingRule: 'NEAREST_100',
      ...(opciones.vinculado === false
        ? {}
        : {
            ventasArticuloId: randomUUID(),
            ventasPlu: opciones.plu,
            ventasVinculo: 'VINCULADO',
            ventasVinculoPor: 'PLU',
            ventasVinculoEn: new Date('2026-12-01T12:00:00.000Z'),
          }),
    },
  });
  await aprobarUnidadDeExistencia(preparador, {
    productId: p.id,
    unidad: opciones.unidad,
    confirmado: true,
  });
  return p;
}

/** Inaugura una sucursal contando lo que se le pase y descartando el resto. */
async function aperturaDe(
  branchId: string,
  contar: { productId: string; cantidad: string }[],
  ficticia = true,
) {
  const ap = await prepararApertura(preparador, { branchId, ficticia });
  const vista = await verApertura(preparador, ap.sessionId);
  const aContar = new Map(contar.map((c) => [c.productId, c.cantidad]));
  for (const l of vista.lineas) {
    const cantidad = aContar.get(l.productId);
    if (cantidad !== undefined) {
      await guardarConteo(preparador, { activationId: l.activationId, cantidad });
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

/**
 * Un movimiento ya verificado, como se lo pasa la ruta al servicio.
 *
 * La verificación de la firma vive en su propia prueba de unidad: acá empieza
 * donde esa termina, con el sobre ya aceptado.
 */
function movimiento(datos: {
  plu: string;
  sucursal: string;
  cantidad: string;
  unidad?: 'KG' | 'UNIT';
  direccion?: 'OUT' | 'IN';
  clave?: string;
  cuando?: string;
  motivo?: 'SALE' | 'RETURN' | 'REPLACEMENT' | 'IMPLEMENTATION_ADJUSTMENT';
  destino?: 'VENDIBLE' | 'MERMA' | 'REVISION';
  articuloId?: string;
  ventaId?: string;
}): MovimientoVerificado {
  const direccion = datos.direccion ?? 'OUT';
  const tipo = direccion === 'OUT' ? ('STOCK_OUT' as const) : ('STOCK_IN' as const);
  const ventaId = datos.ventaId ?? randomUUID();
  const clave = datos.clave ?? `${ventaId}:renglon-1`;
  const contenido = {
    product_plu: datos.plu,
    branch_code: datos.sucursal,
    direction: direccion,
    unit: datos.unidad ?? 'KG',
    quantity: datos.cantidad,
    occurred_at: datos.cuando ?? CUANDO_SE_VENDIO,
    sale_id: ventaId,
    sale_line_id: 'renglon-1',
    reason: datos.motivo ?? (direccion === 'OUT' ? 'SALE' : 'RETURN'),
    idempotency_key: clave,
    ...(datos.destino ? { destination: datos.destino } : {}),
    ...(datos.articuloId ? { articulo_id: datos.articuloId } : {}),
  };
  return {
    sobre: {
      contrato: CONTRATO_MOVIMIENTOS.nombre,
      version: CONTRATO_MOVIMIENTOS.version,
      ambiente: 'pruebas',
      sintetico: true,
      clave: randomUUID(),
      tipo,
      emitidoEn: new Date().toISOString(),
      contenido,
    },
    tipo,
    movimiento: contenido as MovimientoVerificado['movimiento'],
  };
}

/** El acuse de una respuesta que tiene que haberse aplicado. */
function acuseDe(r: Awaited<ReturnType<typeof asentarMovimientoDeVenta>>) {
  if (!('acuse' in r)) throw new Error(`Se esperaba un acuse y vino ${r.resultado}: ${r.mensaje}`);
  return r.acuse;
}

const saldoDe = async (productId: string, branchId: string) =>
  (
    await prisma.stockBalance.findUnique({
      where: { productId_branchId: { productId, branchId } },
    })
  )?.quantity?.toString() ?? null;

/* ========================================================================== *
 * 1. Una venta descuenta
 * ========================================================================== */

describe('una venta descuenta del libro', () => {
  it('baja el saldo, deja su asiento y ata el evento a ese asiento', async () => {
    const queso = await articuloVinculado({ codigoInterno: '7001', plu: 7001, unidad: 'KG' });
    await aperturaDe(escenario.sucursales.devoto, [{ productId: queso.id, cantidad: '10.000' }]);

    expect(await saldoDe(queso.id, escenario.sucursales.devoto)).toBe('10');

    const respuesta = await asentarMovimientoDeVenta(
      movimiento({ plu: '7001', sucursal: 'devoto', cantidad: '2.500' }),
    );

    expect(respuesta.resultado).toBe('APLICADO');
    if (respuesta.resultado !== 'APLICADO') return;
    expect(respuesta.acuse.referencia).toBeTruthy();

    expect(await saldoDe(queso.id, escenario.sucursales.devoto)).toBe('7.5');

    const asientos = await prisma.stockLedger.findMany({
      where: { productId: queso.id, type: 'SALE_OUT' },
    });
    expect(asientos).toHaveLength(1);
    expect(asientos[0]).toMatchObject({
      direction: 'OUT',
      unit: 'KG',
      sourceSystem: 'ventas-y-caja',
      /* Sin usuario: el actor es la otra aplicación, no una persona de Compras. */
      userId: null,
    });
    expect(asientos[0]!.quantity.toString()).toBe('2.5');
    /*
     * Los dos números, cada uno en su columna. `pluHistorico` lleva el código
     * interno de Compras —que es lo que esa columna guardó siempre, aunque se
     * llame «PLU»— y el PLU de Ventas va aparte, puesto por el disparador.
     */
    expect(asientos[0]!.pluHistorico).toBe(queso.internalCode);
    expect(asientos[0]!.pluOficialHistorico).toBe('7001');
    expect(asientos[0]!.balanceAfterSeq.toString()).toBe('7.5');
    /* La fecha efectiva es cuándo se vendió, no cuándo llegó el aviso. */
    expect(asientos[0]!.effectiveAt.toISOString()).toBe(CUANDO_SE_VENDIO);

    const evento = await prisma.stockSaleEvent.findFirstOrThrow();
    expect(evento).toMatchObject({
      estado: 'APLICADO',
      motivo: null,
      ledgerId: asientos[0]!.id,
      branchId: escenario.sucursales.devoto,
      productId: queso.id,
      intentos: 1,
    });
    expect(evento.operationId).toBeTruthy();

    const operacion = await prisma.stockOperation.findUniqueOrThrow({
      where: { id: evento.operationId! },
    });
    expect(operacion.kind).toBe('VENTA');
    expect(operacion.movementCount).toBe(1);

    /* Y queda en la auditoría, sin usuario y sin la firma del sobre. */
    const auditoria = await prisma.auditLog.findFirstOrThrow({
      where: { action: 'stockerp.venta_asentada' },
    });
    expect(auditoria.userId).toBeNull();
    expect(JSON.stringify(auditoria.after)).toContain('"saldoPosterior":"7.5"');
    expect(JSON.stringify(auditoria)).not.toContain('firma');
  });

  it('resuelve el artículo por su identificador estable cuando viaja', async () => {
    /*
     * El PLU es un número de catálogo: se le cambia a un artículo y se le
     * reasigna a otro. Cuando el identificador estable viaja, manda él, y el PLU
     * queda informativo. Acá el PLU del sobre es el de OTRO artículo y el
     * movimiento igual cae en el correcto.
     */
    const correcto = await articuloVinculado({ codigoInterno: '7002', plu: 7002, unidad: 'KG' });
    const otro = await articuloVinculado({ codigoInterno: '7003', plu: 7003, unidad: 'KG' });
    await aperturaDe(escenario.sucursales.devoto, [
      { productId: correcto.id, cantidad: '10.000' },
      { productId: otro.id, cantidad: '10.000' },
    ]);

    await asentarMovimientoDeVenta(
      movimiento({
        plu: '7003',
        articuloId: correcto.ventasArticuloId!,
        sucursal: 'devoto',
        cantidad: '1.000',
      }),
    );

    expect(await saldoDe(correcto.id, escenario.sucursales.devoto)).toBe('9');
    expect(await saldoDe(otro.id, escenario.sucursales.devoto)).toBe('10');
  });

  it('una devolución vendible vuelve a sumar', async () => {
    const queso = await articuloVinculado({ codigoInterno: '7004', plu: 7004, unidad: 'KG' });
    await aperturaDe(escenario.sucursales.devoto, [{ productId: queso.id, cantidad: '10.000' }]);

    await asentarMovimientoDeVenta(
      movimiento({ plu: '7004', sucursal: 'devoto', cantidad: '3.000' }),
    );
    const vuelta = await asentarMovimientoDeVenta(
      movimiento({
        plu: '7004',
        sucursal: 'devoto',
        cantidad: '1.000',
        direccion: 'IN',
        destino: 'VENDIBLE',
      }),
    );

    expect(vuelta.resultado).toBe('APLICADO');
    expect(await saldoDe(queso.id, escenario.sucursales.devoto)).toBe('8');
    const entrada = await prisma.stockLedger.findFirstOrThrow({
      where: { productId: queso.id, type: 'CUSTOMER_RETURN_IN' },
    });
    expect(entrada.direction).toBe('IN');
  });

  it('una devolución rota no vuelve al saldo, y no se reintenta', async () => {
    /*
     * Volvió al local, no a la góndola. Sumarla diría que hay para vender algo
     * que no se puede vender. Y es una decisión definitiva, así que Ventas
     * recibe «aplicado»: dejarla como espera la haría reintentar para siempre.
     */
    const queso = await articuloVinculado({ codigoInterno: '7005', plu: 7005, unidad: 'KG' });
    await aperturaDe(escenario.sucursales.devoto, [{ productId: queso.id, cantidad: '10.000' }]);

    const respuesta = await asentarMovimientoDeVenta(
      movimiento({
        plu: '7005',
        sucursal: 'devoto',
        cantidad: '1.000',
        direccion: 'IN',
        destino: 'MERMA',
      }),
    );

    expect(respuesta.resultado).toBe('APLICADO');
    expect(await saldoDe(queso.id, escenario.sucursales.devoto)).toBe('10');
    const evento = await prisma.stockSaleEvent.findFirstOrThrow();
    expect(evento.estado).toBe('SIN_EFECTO');
    expect(evento.motivo).toContain('DESTINO_NO_VENDIBLE');
    expect(evento.ledgerId).toBeNull();
  });
});

/* ========================================================================== *
 * 2. El mismo hecho, una sola vez
 * ========================================================================== */

describe('el mismo hecho se asienta una sola vez', () => {
  it('reenviar el mismo renglón no descuenta de nuevo', async () => {
    const queso = await articuloVinculado({ codigoInterno: '7010', plu: 7010, unidad: 'KG' });
    await aperturaDe(escenario.sucursales.devoto, [{ productId: queso.id, cantidad: '10.000' }]);

    const mov = movimiento({ plu: '7010', sucursal: 'devoto', cantidad: '2.000' });
    const primera = await asentarMovimientoDeVenta(mov);
    const segunda = await asentarMovimientoDeVenta(mov);
    const tercera = await asentarMovimientoDeVenta(mov);

    expect(primera.resultado).toBe('APLICADO');
    expect(segunda.resultado).toBe('YA_APLICADO');
    expect(tercera.resultado).toBe('YA_APLICADO');
    /* La misma referencia: Ventas la usa para saber que es el mismo hecho. */
    expect(acuseDe(segunda).referencia).toBe(acuseDe(primera).referencia);

    expect(await saldoDe(queso.id, escenario.sucursales.devoto)).toBe('8');
    expect(await prisma.stockLedger.count({ where: { type: 'SALE_OUT' } })).toBe(1);
    expect(await prisma.stockSaleEvent.count()).toBe(1);
    expect((await prisma.stockSaleEvent.findFirstOrThrow()).intentos).toBe(3);
  });

  it('dos cajas que venden el mismo artículo a la vez no se pisan', async () => {
    /*
     * Las dos leen el saldo, le restan y lo escriben. Sin el cerrojo por
     * artículo y sucursal, la segunda pisa a la primera y el libro queda con una
     * venta de menos: el saldo diría 9 donde tiene que decir 8.
     */
    const queso = await articuloVinculado({ codigoInterno: '7011', plu: 7011, unidad: 'KG' });
    await aperturaDe(escenario.sucursales.devoto, [{ productId: queso.id, cantidad: '10.000' }]);

    const resultados = await Promise.all([
      asentarMovimientoDeVenta(movimiento({ plu: '7011', sucursal: 'devoto', cantidad: '1.000' })),
      asentarMovimientoDeVenta(movimiento({ plu: '7011', sucursal: 'devoto', cantidad: '1.000' })),
    ]);

    for (const r of resultados) expect(r.resultado).toBe('APLICADO');
    expect(await saldoDe(queso.id, escenario.sucursales.devoto)).toBe('8');
    expect(await prisma.stockLedger.count({ where: { type: 'SALE_OUT' } })).toBe(2);
  });
});

/* ========================================================================== *
 * 3. Lo que no se puede aplicar espera, y después entra
 * ========================================================================== */

describe('lo que no se puede aplicar espera con su motivo', () => {
  it('sin saldo suficiente no se fuerza un negativo: espera y después entra', async () => {
    const queso = await articuloVinculado({ codigoInterno: '7020', plu: 7020, unidad: 'KG' });
    await aperturaDe(escenario.sucursales.devoto, [{ productId: queso.id, cantidad: '2.000' }]);

    const mov = movimiento({ plu: '7020', sucursal: 'devoto', cantidad: '5.000' });
    const primera = await asentarMovimientoDeVenta(mov);

    expect(primera).toMatchObject({
      resultado: 'RECHAZO_TEMPORAL',
      codigo: 'SALDO_INSUFICIENTE',
    });
    expect(await saldoDe(queso.id, escenario.sucursales.devoto)).toBe('2');
    expect(await prisma.stockLedger.count({ where: { type: 'SALE_OUT' } })).toBe(0);

    const esperando = await prisma.stockSaleEvent.findFirstOrThrow();
    expect(esperando.estado).toBe('EN_ESPERA');
    /* La fila dice a qué artículo de qué sucursal quiso ir: así se puede accionar. */
    expect(esperando.productId).toBe(queso.id);
    expect(esperando.branchId).toBe(escenario.sucursales.devoto);
    expect(esperando.motivo).toContain('Saldo 2 KG, venta 5 KG');

    /*
     * Entra la mercadería que faltaba y el reintento lo aplica solo, sin que
     * nadie destrabe nada a mano. Eso es lo que hace que un rechazo temporal
     * sea la respuesta correcta y no una manera elegante de perder la venta.
     */
    await asentarMovimientoDeVenta(
      movimiento({
        plu: '7020',
        sucursal: 'devoto',
        cantidad: '10.000',
        direccion: 'IN',
        destino: 'VENDIBLE',
      }),
    );
    const segunda = await asentarMovimientoDeVenta(mov);

    expect(segunda.resultado).toBe('APLICADO');
    expect(await saldoDe(queso.id, escenario.sucursales.devoto)).toBe('7');
    const aplicado = await prisma.stockSaleEvent.findUniqueOrThrow({
      where: { idempotencyKey: mov.movimiento.idempotency_key },
    });
    expect(aplicado.estado).toBe('APLICADO');
    expect(aplicado.intentos).toBe(2);
  });

  it('un artículo sin vincular espera, y entra cuando se lo vincula', async () => {
    const suelto = await articuloVinculado({
      codigoInterno: '7021',
      plu: 7021,
      unidad: 'KG',
      vinculado: false,
    });
    await aperturaDe(escenario.sucursales.devoto, [{ productId: suelto.id, cantidad: '10.000' }]);

    const mov = movimiento({ plu: '7021', sucursal: 'devoto', cantidad: '1.000' });
    expect(await asentarMovimientoDeVenta(mov)).toMatchObject({
      resultado: 'RECHAZO_TEMPORAL',
      codigo: 'ARTICULO_SIN_VINCULAR',
    });

    await prisma.product.update({
      where: { id: suelto.id },
      data: { ventasPlu: 7021, ventasVinculo: 'VINCULADO', ventasVinculoPor: 'PLU' },
    });

    expect((await asentarMovimientoDeVenta(mov)).resultado).toBe('APLICADO');
    expect(await saldoDe(suelto.id, escenario.sucursales.devoto)).toBe('9');
  });

  it('un vínculo todavía en revisión no alcanza: un candidato no es una identidad', async () => {
    const dudoso = await articuloVinculado({ codigoInterno: '7022', plu: 7022, unidad: 'KG' });
    await prisma.product.update({
      where: { id: dudoso.id },
      data: { ventasVinculo: 'EN_REVISION' },
    });
    await aperturaDe(escenario.sucursales.devoto, [{ productId: dudoso.id, cantidad: '10.000' }]);

    expect(
      await asentarMovimientoDeVenta(
        movimiento({ plu: '7022', sucursal: 'devoto', cantidad: '1.000' }),
      ),
    ).toMatchObject({ resultado: 'RECHAZO_TEMPORAL', codigo: 'ARTICULO_SIN_VINCULAR' });
  });

  it('una sucursal cuyo código no se conoce espera, y no se adivina', async () => {
    const queso = await articuloVinculado({ codigoInterno: '7023', plu: 7023, unidad: 'KG' });
    await aperturaDe(escenario.sucursales.devoto, [{ productId: queso.id, cantidad: '10.000' }]);

    expect(
      await asentarMovimientoDeVenta(
        movimiento({ plu: '7023', sucursal: 'una-sucursal-nueva', cantidad: '1.000' }),
      ),
    ).toMatchObject({ resultado: 'RECHAZO_TEMPORAL', codigo: 'SUCURSAL_DESCONOCIDA' });

    expect(await saldoDe(queso.id, escenario.sucursales.devoto)).toBe('10');
    const evento = await prisma.stockSaleEvent.findFirstOrThrow();
    /* Sin sucursal resuelta, pero con el código crudo: se sabe adónde quiso ir. */
    expect(evento.branchId).toBeNull();
    expect(evento.branchCode).toBe('una-sucursal-nueva');
  });

  it('una unidad distinta de la de existencia espera: no se convierte', async () => {
    /*
     * La caja informó kilos y el artículo se maneja por unidad. Inventar la
     * equivalencia es lo que el módulo se prohíbe desde la fase 2: la aprueba
     * una persona, artículo por artículo.
     */
    const lata = await articuloVinculado({ codigoInterno: '7024', plu: 7024, unidad: 'UNIT' });
    await aperturaDe(escenario.sucursales.devoto, [{ productId: lata.id, cantidad: '10.000' }]);

    expect(
      await asentarMovimientoDeVenta(
        movimiento({ plu: '7024', sucursal: 'devoto', cantidad: '1.000', unidad: 'KG' }),
      ),
    ).toMatchObject({ resultado: 'RECHAZO_TEMPORAL', codigo: 'UNIDAD_DISTINTA' });
    expect(await saldoDe(lata.id, escenario.sucursales.devoto)).toBe('10');
  });

  it('un artículo sin control en esa sucursal no espera ni bloquea: la venta queda registrada sin efecto', async () => {
    const queso = await articuloVinculado({ codigoInterno: '7025', plu: 7025, unidad: 'KG' });
    const otro = await articuloVinculado({ codigoInterno: '7026', plu: 7026, unidad: 'KG' });
    /* Sólo se cuenta uno: el otro queda NO_SE_MANEJA en esa sucursal. */
    await aperturaDe(escenario.sucursales.devoto, [{ productId: queso.id, cantidad: '10.000' }]);

    expect(
      await asentarMovimientoDeVenta(
        movimiento({ plu: '7026', sucursal: 'devoto', cantidad: '1.000' }),
      ),
    ).toMatchObject({ resultado: 'APLICADO' });
    // 22/12/2026, stock progresivo: no está en cero, está sin control; el libro no se mueve.
    expect(await saldoDe(otro.id, escenario.sucursales.devoto)).toBeNull();
    const evento = await prisma.stockSaleEvent.findFirstOrThrow({
      where: { productId: otro.id },
    });
    expect(evento.estado).toBe('SIN_EFECTO');
  });

  it('lo vendido antes del corte no se descuenta dos veces', async () => {
    /*
     * El conteo inicial contó lo que QUEDABA, o sea después de esas ventas.
     * Descontarlas otra vez las restaría dos veces: el mismo error que duplicar
     * un ingreso, con el signo cambiado, y no se ve hasta el recuento siguiente.
     * Es definitivo, así que se contesta «aplicado» y Ventas deja de reintentar.
     */
    const queso = await articuloVinculado({ codigoInterno: '7027', plu: 7027, unidad: 'KG' });
    await aperturaDe(escenario.sucursales.devoto, [{ productId: queso.id, cantidad: '10.000' }]);

    const respuesta = await asentarMovimientoDeVenta(
      movimiento({
        plu: '7027',
        sucursal: 'devoto',
        cantidad: '1.000',
        cuando: '2026-09-23T12:00:00.000Z',
      }),
    );

    expect(respuesta.resultado).toBe('APLICADO');
    expect(await saldoDe(queso.id, escenario.sucursales.devoto)).toBe('10');
    const evento = await prisma.stockSaleEvent.findFirstOrThrow();
    expect(evento.estado).toBe('SIN_EFECTO');
    expect(evento.motivo).toContain('ANTERIOR_AL_CORTE');
  });

  it('agrupa lo que espera por lo que falta, que es lo accionable', async () => {
    const queso = await articuloVinculado({ codigoInterno: '7028', plu: 7028, unidad: 'KG' });
    await aperturaDe(escenario.sucursales.devoto, [{ productId: queso.id, cantidad: '1.000' }]);

    for (const n of [1, 2, 3]) {
      await asentarMovimientoDeVenta(
        movimiento({ plu: '7028', sucursal: 'devoto', cantidad: '5.000', clave: `sin-saldo-${n}` }),
      );
    }
    await asentarMovimientoDeVenta(
      movimiento({ plu: '7028', sucursal: 'quilmes', cantidad: '1.000', clave: 'sin-sucursal' }),
    );

    const bandeja = await ventasEnEspera();
    expect(bandeja).toEqual([
      expect.objectContaining({ motivo: 'SALDO_INSUFICIENTE', eventos: 3, articulos: 1 }),
      expect.objectContaining({ motivo: 'SUCURSAL_DESCONOCIDA', eventos: 1, articulos: 0 }),
    ]);
  });
});

/* ========================================================================== *
 * 4. El interruptor, y la puerta de la base
 * ========================================================================== */

describe('el interruptor de ventas reales', () => {
  it('nace apagado, exige permiso y exige motivo', async () => {
    expect((await interruptorDeVentasReales()).encendido).toBe(false);

    const sinPermiso = comoUsuario({
      id: escenario.admin.id,
      email: escenario.admin.email,
      name: escenario.admin.name,
      branchId: null,
      roleId: escenario.admin.roleId,
      roleCode: escenario.admin.roleCode,
      roleName: escenario.admin.roleName,
      permissions: ['comprobantes.ver'],
      scopeAllBranches: true,
    });
    await expect(
      cambiarInterruptorDeVentas(sinPermiso, { encender: true, motivo: 'no debería' }),
    ).rejects.toThrow(/stockerp\.modulo\.configurar/);

    await expect(
      cambiarInterruptorDeVentas(configurador, { encender: true, motivo: '  ' }),
    ).rejects.toThrow(/por qué/);

    await cambiarInterruptorDeVentas(configurador, {
      encender: true,
      motivo: 'Devoto está contada y recibida',
    });
    const estado = await interruptorDeVentasReales();
    expect(estado).toMatchObject({
      encendido: true,
      cambiadoPor: escenario.admin.name,
      motivo: 'Devoto está contada y recibida',
    });
    expect(estado.cambiadoEl).toBeInstanceOf(Date);
  });

  it('la base rechaza encenderlo sin autor ni motivo', async () => {
    const fila = await prisma.stockModuleSetting.findFirstOrThrow();
    await expect(
      prisma.$executeRawUnsafe(
        `UPDATE "stock_module_setting" SET "realSalesEnabled" = true WHERE id = $1`,
        fila.id,
      ),
    ).rejects.toThrow();
    expect((await interruptorDeVentasReales()).encendido).toBe(false);
  });

  it('sobre una apertura real, con el interruptor apagado la venta espera', async () => {
    /*
     * **El caso de producción.** Las pruebas de arriba corren sobre aperturas
     * ficticias, donde el interruptor no hace falta —la base ya exige que el
     * nombre de la base diga e2e, test o demo—. Acá la apertura es real, que es
     * lo que va a pasar en Devoto, y entonces el interruptor manda.
     */
    await cambiarInterruptorDeVentas(configurador, {
      encender: false,
      motivo: 'Todavía no arrancan las ventas',
    });
    const { cambiarInterruptor } = await import('@/lib/services/stock-erp-apertura');
    await cambiarInterruptor(configurador, {
      encender: true,
      motivo: 'Devoto está contada con el inventario real',
    });

    const queso = await articuloVinculado({ codigoInterno: '7031', plu: 7031, unidad: 'KG' });
    await aperturaDe(
      escenario.sucursales.devoto,
      [{ productId: queso.id, cantidad: '10.000' }],
      false,
    );

    const mov = movimiento({ plu: '7031', sucursal: 'devoto', cantidad: '1.000' });
    expect(await asentarMovimientoDeVenta(mov)).toMatchObject({
      resultado: 'RECHAZO_TEMPORAL',
      codigo: 'VENTAS_NO_HABILITADAS',
    });
    expect(await saldoDe(queso.id, escenario.sucursales.devoto)).toBe('10');

    /* Se enciende y el reintento entra solo: ninguna venta se perdió. */
    await cambiarInterruptorDeVentas(configurador, {
      encender: true,
      motivo: 'Devoto está contada y recibida: arrancan las ventas',
    });
    expect((await asentarMovimientoDeVenta(mov)).resultado).toBe('APLICADO');
    expect(await saldoDe(queso.id, escenario.sucursales.devoto)).toBe('9');
  });

  it('la base no deja asentar una venta de un artículo sin control', async () => {
    /*
     * La puerta vive en la base y no sólo en el servicio porque esta ruta la
     * llama otra aplicación: una puerta que viviera sólo en el código la
     * saltearía cualquier camino nuevo que alguien escriba el mes que viene.
     */
    const queso = await articuloVinculado({ codigoInterno: '7030', plu: 7030, unidad: 'KG' });
    /* Pueyrredón no se inauguró: no hay apertura confirmada de la cual descontar. */
    const operacion = await prisma.stockOperation.create({
      data: {
        operationKey: 'a-mano',
        kind: 'VENTA',
        contentHash: 'a-mano',
        branchId: escenario.sucursales.pueyrredon,
      },
    });

    await expect(
      prisma.$executeRawUnsafe(
        `INSERT INTO "stock_ledger"
           ("id","txId","productId","pluHistorico","branchId","type","direction",
            "quantity","unit","effectiveAt","operationId","idempotencyKey",
            "balanceAfterSeq","createdAt")
         VALUES ('a-mano', txid_current(), $1, '7030', $2, 'SALE_OUT', 'OUT',
                 1, 'KG', now(), $3, 'a-mano', 0, now())`,
        queso.id,
        escenario.sucursales.pueyrredon,
        operacion.id,
      ),
    ).rejects.toThrow(/no tiene control de stock/);
  });
});
