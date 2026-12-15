import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { prisma } from '@/lib/db';
import { limpiarBase, sembrarEscenario, comoUsuario, type Escenario } from './ayudas';
import {
  solicitarAuditoria,
  guardarConteo as guardarConteoCiego,
  enviarAuditoria,
  verAuditoriaParaContar,
} from '@/lib/services/stock-erp-auditoria';
import { fijarTolerancia } from '@/lib/services/stock-erp-tolerancias';
import { getLatestCost, getLatestCosts } from '@/lib/services/pricing';
import {
  alertasDeAuditoria,
  cuantasAlertasPendientes,
  sobreDeAlertaDeAuditoria,
} from '@/lib/services/stock-erp-auditoria-alertas';
import { resolverDiferencia } from '@/lib/services/stock-erp-auditoria-resolucion';
import {
  prepararApertura,
  verApertura,
  guardarConteo,
  marcarNoSeManeja,
  fijarCorte,
  confirmarApertura,
} from '@/lib/services/stock-erp-apertura';
import { aprobarUnidadDeExistencia } from '@/lib/services/stock-erp-unidades';
import { PERMISSIONS } from '@/lib/auth/permissions';
import { Decimal } from '@/lib/money';

/**
 * # Las alertas: entrega C
 *
 * Las cuatro cosas que se prueban acá, y las cuatro son promesas que se hicieron:
 *
 * 1. **La alerta existe aunque el push no salga.** Hoy la publicación a Ventas
 *    está apagada, así que estas pruebas corren justo en el caso que más
 *    importa: ninguna alerta se pierde, y el motivo de que el aviso no haya
 *    salido queda escrito.
 * 2. **Sin duplicados.** Una línea contada no puede alertar dos veces, ni
 *    siquiera reenviando la auditoría.
 * 3. **Están todos los campos que se pidieron**, y no se recalculan después:
 *    la alerta guarda lo que se avisó.
 * 4. **El colaborador no se entera.** Lo que le contesta el envío no dice
 *    cuántas diferencias saltaron: si lo dijera, el recuento siguiente dejaría
 *    de ser ciego.
 */

let escenario: Escenario;
let preparador: ReturnType<typeof comoUsuario>;
let propietaria: ReturnType<typeof comoUsuario>;

const CORTE = { fecha: '2026-09-23', hora: '20:30' };
const MANANA = new Date('2026-12-16T13:00:00.000Z');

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
const DE_AUDITORIA = [
  PERMISSIONS.STOCKERP_RECUENTO_SOLICITAR,
  PERMISSIONS.STOCKERP_RECUENTO_RESOLVER,
  PERMISSIONS.STOCKERP_TOLERANCIA_CONFIGURAR,
  PERMISSIONS.STOCKERP_RECUENTO_PREPARAR,
];

beforeEach(async () => {
  await limpiarBase();
  escenario = await sembrarEscenario();
  preparador = con(DE_APERTURA);
  propietaria = con([...DE_APERTURA, ...DE_AUDITORIA]);
});

afterEach(() => vi.restoreAllMocks());

/* ========================================================================== *
 * Escenario
 * ========================================================================== */

async function articulo(plu: string) {
  const p = await prisma.product.create({
    data: {
      internalCode: plu,
      normalizedName: `ARTICULO FICTICIO ${plu}`,
      purchaseUnit: 'KG',
      saleMode: 'AL_CORTE',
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

async function conCostoYPrecio(productId: string, costo: string, precio: string) {
  await prisma.costHistory.create({
    data: {
      productId,
      date: new Date('2026-12-01T12:00:00.000Z'),
      kind: 'COMPRA',
      unitNetPrice: costo,
      unitCost: costo,
    },
  });
  await prisma.salePriceHistory.create({
    data: {
      productId,
      costBasis: costo,
      marginBasis: 'SOBRE_COSTO',
      marginPct: '0.45',
      suggestedPricePerKg: precio,
      approvedPricePerKg: precio,
      pricePer100g: new Decimal(precio).dividedBy(10).toString(),
      pricePerQuarter: new Decimal(precio).dividedBy(4).toString(),
      cashDiscountPct: '0',
      validFrom: new Date('2026-12-01T12:00:00.000Z'),
    },
  });
}

/**
 * Una auditoría enviada sobre tres artículos, con los tres casos que avisan y
 * uno que no: dentro de tolerancia, faltante fuera, sobrante anormal y sin
 * tolerancia definida.
 */
async function auditoriaConLosCuatroCasos() {
  const [dentro, faltante, sobrante, sinTol] = await Promise.all([
    articulo('A-100'),
    articulo('A-200'),
    articulo('A-300'),
    articulo('A-400'),
  ]);
  await aperturaDe(escenario.sucursales.devoto, [
    { productId: dentro.id, cantidad: '100' },
    { productId: faltante.id, cantidad: '100' },
    { productId: sobrante.id, cantidad: '100' },
    { productId: sinTol.id, cantidad: '100' },
  ]);
  for (const a of [dentro, faltante, sobrante]) {
    await fijarTolerancia(propietaria, { alcance: 'ARTICULO', productId: a.id, porcentaje: '2' });
  }
  await conCostoYPrecio(faltante.id, '1000', '2500');

  const { id: requestId } = await solicitarAuditoria(propietaria, {
    branchId: escenario.sucursales.devoto,
    alcance: 'ARTICULOS',
    productIds: [dentro.id, faltante.id, sobrante.id, sinTol.id],
    assignedToId: escenario.operadorDevoto.id,
    programadaPara: MANANA,
  });
  const cuentas: [string, string][] = [
    [dentro.id, '99'],
    [faltante.id, '94'],
    [sobrante.id, '108'],
    [sinTol.id, '94'],
  ];
  for (const [productId, cantidad] of cuentas) {
    await guardarConteoCiego(escenario.operadorDevoto, { requestId, productId, cantidad });
  }
  const envio = await enviarAuditoria(escenario.operadorDevoto, requestId);
  return { requestId, dentro, faltante, sobrante, sinTol, envio };
}

/* ========================================================================== *
 * 1. La alerta existe aunque el push no salga
 * ========================================================================== */

describe('la alerta vive en el tablero, no en la red', () => {
  it('1a. enviar la auditoría deja las alertas escritas, con la publicación apagada', async () => {
    const { requestId } = await auditoriaConLosCuatroCasos();

    /*
     * La publicación a Ventas está apagada —no hay VENTAS_EVENTOS_URL— y eso es
     * exactamente el caso que importa: si las alertas dependieran de que el
     * aviso salga, acá no habría ninguna.
     */
    expect(await prisma.integrationOutbox.count({ where: { destino: 'VENTAS' } })).toBe(0);

    const alertas = await prisma.stockAuditAlert.findMany({ where: { requestId } });
    expect(alertas).toHaveLength(3);

    const solicitud = await prisma.stockAuditRequest.findUniqueOrThrow({ where: { id: requestId } });
    expect(solicitud.alertedAt).toBeNull();
    /* Y el motivo queda escrito: «no me llegó nada» tiene respuesta. */
    expect(solicitud.alertSkipReason).toMatch(/apagada/i);
  });

  it('1b. avisa por las tres clases que avisan, y no por la que da bien', async () => {
    const { requestId, dentro, faltante, sobrante, sinTol } =
      await auditoriaConLosCuatroCasos();

    const alertas = await prisma.stockAuditAlert.findMany({ where: { requestId } });
    const porArticulo = new Map(alertas.map((a) => [a.productId, a.classification]));

    expect(porArticulo.get(faltante.id)).toBe('FALTANTE_FUERA_DE_TOLERANCIA');
    expect(porArticulo.get(sobrante.id)).toBe('SOBRANTE_ANORMAL');
    /*
     * El que nadie configuró avisa igual. Si no avisara, no fijar una tolerancia
     * sería la forma de no recibir alertas nunca por ese artículo.
     */
    expect(porArticulo.get(sinTol.id)).toBe('SIN_TOLERANCIA');
    /* Y el que entró en su margen no molesta a nadie. */
    expect(porArticulo.has(dentro.id)).toBe(false);
  });

  it('1c. el indicador del inicio cuenta las pendientes', async () => {
    await auditoriaConLosCuatroCasos();
    expect(await cuantasAlertasPendientes(propietaria)).toBe(3);
    /* Para quien no resuelve, no hay nada que contar. */
    expect(await cuantasAlertasPendientes(escenario.operadorDevoto)).toBe(0);
  });
});

/* ========================================================================== *
 * 2. Sin duplicados
 * ========================================================================== */

describe('una diferencia no avisa dos veces', () => {
  it('2a. reenviar la auditoría no duplica ninguna alerta', async () => {
    const { requestId } = await auditoriaConLosCuatroCasos();
    const antes = await prisma.stockAuditAlert.findMany({
      where: { requestId },
      orderBy: { plu: 'asc' },
    });

    /* Reenviar es idempotente: contesta lo que ya pasó. */
    await enviarAuditoria(escenario.operadorDevoto, requestId);
    await enviarAuditoria(escenario.operadorDevoto, requestId);

    const despues = await prisma.stockAuditAlert.findMany({
      where: { requestId },
      orderBy: { plu: 'asc' },
    });
    expect(despues).toHaveLength(antes.length);
    expect(despues.map((a) => a.id)).toEqual(antes.map((a) => a.id));
    expect(despues.map((a) => a.createdAt)).toEqual(antes.map((a) => a.createdAt));
  });

  it('2b. la base lo impide, no el código que se acuerda de chequear', async () => {
    const { requestId } = await auditoriaConLosCuatroCasos();
    const una = await prisma.stockAuditAlert.findFirstOrThrow({ where: { requestId } });

    await expect(
      prisma.stockAuditAlert.create({
        data: {
          lineId: una.lineId,
          requestId: una.requestId,
          branchId: una.branchId,
          productId: una.productId,
          plu: una.plu,
          classification: una.classification,
          expectedQuantity: '1',
          countedQuantity: '1',
          difference: '0',
          unit: 'KG',
        },
      }),
    ).rejects.toThrow();
  });
});

/* ========================================================================== *
 * 3. Están todos los campos que se pidieron
 * ========================================================================== */

describe('la alerta lleva todo lo que hace falta para decidir', () => {
  it('3a. sucursal, artículo y PLU, colaborador, fecha, cantidades, tolerancia y los dos valores', async () => {
    const { faltante } = await auditoriaConLosCuatroCasos();

    const tablero = await alertasDeAuditoria(propietaria);
    const a = tablero.find((x) => x.plu === faltante.internalCode)!;

    expect(a.sucursal).toBe('Devoto');
    expect(a.plu).toBe('A-200');
    expect(a.articulo).toBe('ARTICULO FICTICIO A-200');
    expect(a.colaborador).toBe(escenario.operadorDevoto.name);
    expect(a.contadoEl).toBeInstanceOf(Date);
    expect(a.esperado).toBe('100');
    expect(a.contado).toBe('94');
    expect(a.diferencia).toBe('-6');
    expect(a.diferenciaPct).toBe('-6');
    expect(a.tolerancia).toBe('2');
    expect(a.toleranciaDefinidaPor).toBe('ARTICULO');
    /* Seis kilos a $1.000 de costo, que se iban a vender a $2.500. */
    expect(a.valorAlCosto).toBe('-6000');
    expect(a.valorDeVenta).toBe('-15000');
    expect(a.estado).toBe('PENDIENTE');
    expect(a.avisada).toBe(false);
    expect(a.avisoPendientePor).toMatch(/apagada/i);
  });

  it('3b. sin costo cargado el valor es null y no cero', async () => {
    const { sobrante } = await auditoriaConLosCuatroCasos();
    const tablero = await alertasDeAuditoria(propietaria);
    const a = tablero.find((x) => x.plu === sobrante.internalCode)!;
    expect(a.valorAlCosto).toBeNull();
    expect(a.valorDeVenta).toBeNull();
  });

  it('3c. los números quedan congelados: cambiar el costo después no reescribe el aviso', async () => {
    const { faltante } = await auditoriaConLosCuatroCasos();

    /* El proveedor aumenta al día siguiente. */
    await prisma.costHistory.create({
      data: {
        productId: faltante.id,
        date: new Date('2026-12-20T12:00:00.000Z'),
        kind: 'COMPRA',
        unitNetPrice: '9000',
        unitCost: '9000',
      },
    });

    /*
     * La alerta sigue diciendo lo que dijo. Un aviso es un mensaje emitido en
     * un momento: si se reescribiera con el costo de hoy, el tablero mostraría
     * algo distinto de lo que se avisó, y no habría forma de saber cuál de los
     * dos números vio quien decidió.
     */
    const tablero = await alertasDeAuditoria(propietaria);
    const a = tablero.find((x) => x.plu === faltante.internalCode)!;
    expect(a.valorAlCosto).toBe('-6000');
  });

  it('3d. el que cuenta no llega al tablero de alertas', async () => {
    await auditoriaConLosCuatroCasos();
    await expect(alertasDeAuditoria(escenario.operadorDevoto)).rejects.toThrow(/permiso/i);
  });
});

/* ========================================================================== *
 * 4. El colaborador no se entera
 * ========================================================================== */

describe('avisar a los propietarios no le cuenta nada al que contó', () => {
  it('4a. lo que contesta el envío no dice cuántas diferencias hubo', async () => {
    const { envio } = await auditoriaConLosCuatroCasos();

    expect(envio).toEqual({ enviada: true, contados: 4, total: 4 });
    const texto = JSON.stringify(envio);
    expect(texto).not.toMatch(/alerta|diferencia|tolerancia|faltante/i);
  });

  it('4b. y su vista de la auditoría sigue sin traer nada del libro', async () => {
    const { requestId } = await auditoriaConLosCuatroCasos();

    const vista = await verAuditoriaParaContar(escenario.operadorDevoto, requestId);
    const texto = JSON.stringify(vista);
    expect(texto).not.toMatch(/esperad|diferencia|tolerancia|alerta/i);
    expect(texto).not.toMatch(/"100"/);
  });
});

/* ========================================================================== *
 * 5. La alerta se cierra cuando la diferencia se resuelve
 * ========================================================================== */

describe('resolver la diferencia cierra su alerta', () => {
  it('5a. deja de estar pendiente, pero no se borra', async () => {
    const { requestId, faltante } = await auditoriaConLosCuatroCasos();
    const alerta = await prisma.stockAuditAlert.findFirstOrThrow({
      where: { requestId, productId: faltante.id },
    });

    await resolverDiferencia(propietaria, {
      lineaId: alerta.lineId,
      decision: 'ACEPTADA',
      nota: 'Se fue en el feteado; lo asumo.',
    });

    const despues = await prisma.stockAuditAlert.findUniqueOrThrow({ where: { id: alerta.id } });
    expect(despues.status).toBe('RESUELTA');
    expect(despues.resolvedAt).not.toBeNull();
    /* El contenido queda igual: lo que se avisó, se avisó. */
    expect(despues.difference.toString()).toBe('-6');
    expect(despues.valueAtCost!.toString()).toBe('-6000');

    expect(await cuantasAlertasPendientes(propietaria)).toBe(2);
  });

  it('5b. el tablero pone primero lo que falta atender', async () => {
    const { requestId, faltante } = await auditoriaConLosCuatroCasos();
    const alerta = await prisma.stockAuditAlert.findFirstOrThrow({
      where: { requestId, productId: faltante.id },
    });
    await resolverDiferencia(propietaria, {
      lineaId: alerta.lineId,
      decision: 'EN_INVESTIGACION',
      nota: 'Pregunto en el turno tarde.',
    });

    const tablero = await alertasDeAuditoria(propietaria);
    expect(tablero.slice(0, 2).every((a) => a.estado === 'PENDIENTE')).toBe(true);
    expect(tablero.at(-1)!.estado).toBe('RESUELTA');

    const soloPendientes = await alertasDeAuditoria(propietaria, { estado: 'PENDIENTE' });
    expect(soloPendientes).toHaveLength(2);
  });
});

/* ========================================================================== *
 * 6b. Un inventario completo, que es el caso que casi rompe esto
 * ========================================================================== */

describe('una auditoría grande se envía igual', () => {
  it('6z. veinte artículos con diferencia: se envía, y cada uno tiene su alerta', async () => {
    /*
     * Por qué existe esta prueba: la primera versión pedía el costo de a un
     * artículo DENTRO de la transacción del envío. Con un inventario completo
     * —un alcance que se pidió explícitamente— eso son cientos de viajes a la
     * base con la transacción abierta, y Prisma la corta a los cinco segundos.
     * El colaborador se habría quedado sin poder enviar lo que ya contó.
     *
     * Veinte no son quinientos, pero recorren el mismo camino: lecturas en
     * bloque y escrituras adentro. Lo que fija esta prueba es que ese camino
     * funciona con más de un puñado de artículos.
     */
    const articulos = [];
    for (let i = 0; i < 20; i += 1) {
      articulos.push(await articulo(`B-${100 + i}`));
    }
    await aperturaDe(
      escenario.sucursales.devoto,
      articulos.map((a) => ({ productId: a.id, cantidad: '100' })),
    );
    for (const a of articulos) {
      await fijarTolerancia(propietaria, { alcance: 'ARTICULO', productId: a.id, porcentaje: '2' });
      await conCostoYPrecio(a.id, '1000', '2500');
    }

    const { id: requestId } = await solicitarAuditoria(propietaria, {
      branchId: escenario.sucursales.devoto,
      alcance: 'INVENTARIO_COMPLETO',
      programadaPara: MANANA,
      assignedToId: escenario.operadorDevoto.id,
    });
    for (const a of articulos) {
      await guardarConteoCiego(escenario.operadorDevoto, {
        requestId,
        productId: a.id,
        cantidad: '90',
      });
    }

    const envio = await enviarAuditoria(escenario.operadorDevoto, requestId);
    expect(envio.enviada).toBe(true);

    const alertas = await prisma.stockAuditAlert.findMany({ where: { requestId } });
    expect(alertas).toHaveLength(20);
    expect(alertas.every((a) => a.classification === 'FALTANTE_FUERA_DE_TOLERANCIA')).toBe(true);
    /* Diez kilos a $1.000: la valorización salió para todos. */
    expect(alertas.every((a) => a.valueAtCost?.toString() === '-10000')).toBe(true);
  });

  it('6y. el costo vigente de a muchos es el mismo que de a uno', async () => {
    const a = await articulo('C-100');
    const b = await articulo('C-200');

    /* Dos costos del mismo artículo: el vigente es el más nuevo. */
    await conCostoYPrecio(a.id, '1000', '2500');
    await prisma.costHistory.create({
      data: {
        productId: a.id,
        date: new Date('2026-12-10T12:00:00.000Z'),
        kind: 'AJUSTE_NC',
        unitNetPrice: '880',
        unitCost: '880',
      },
    });
    await conCostoYPrecio(b.id, '450', '900');

    const deAUno = await Promise.all([getLatestCost(a.id), getLatestCost(b.id)]);
    const deAMuchos = await getLatestCosts([a.id, b.id]);

    /*
     * Lo que esta prueba protege: la regla de «cuál es el costo vigente» se
     * movió a la función de a muchos y la de a uno ahora delega. Si alguien las
     * separara, acá se nota.
     */
    expect(deAMuchos.get(a.id)!.unitCost!.toString()).toBe(deAUno[0]!.unitCost!.toString());
    expect(deAMuchos.get(a.id)!.unitCost!.toString()).toBe('880');
    expect(deAMuchos.get(a.id)!.origin).toBe('AJUSTE_NC');
    expect(deAMuchos.get(b.id)!.unitCost!.toString()).toBe(deAUno[1]!.unitCost!.toString());

    /* Un artículo sin costo no está en el mapa, y no vale cero. */
    const sinCosto = await articulo('C-300');
    expect((await getLatestCosts([sinCosto.id])).has(sinCosto.id)).toBe(false);
    expect((await getLatestCost(sinCosto.id)).unitCost).toBeNull();
  });
});

/* ========================================================================== *
 * 6. Con la salida encendida, el aviso sale
 * ========================================================================== */

/** Enciende la publicación a Ventas como estaría en homologación. */
function conLaSalidaEncendida() {
  vi.stubEnv('VENTAS_EVENTOS_URL', 'https://ventas-homologacion.invalido');
  vi.stubEnv('VENTAS_CONTRATO_VERIFICADO', '1');
  vi.stubEnv('VENTAS_AMBIENTE', 'pruebas');
  vi.stubEnv('VENTAS_SECRETO_COMPRAS', 'x'.repeat(40));
}

describe('con la publicación encendida, el aviso queda en la bandeja', () => {
  it('6a. un solo sobre por recuento, con todas las diferencias adentro', async () => {
    conLaSalidaEncendida();
    const { requestId, faltante } = await auditoriaConLosCuatroCasos();

    const enBandeja = await prisma.integrationOutbox.findMany({ where: { destino: 'VENTAS' } });
    /* UNO, no tres: seis push seguidos por el mismo recuento no los mira nadie. */
    expect(enBandeja).toHaveLength(1);

    const fila = enBandeja[0]!;
    expect(fila.tipo).toBe('ALERTA_DE_AUDITORIA');
    expect(fila.eventKey).toBe(`stock:alerta_auditoria:${requestId}:0`);
    expect(fila.estado).toBe('PENDIENTE');

    const sobre = fila.sobre as unknown as { contenido: { diferencias: { plu: string }[] } };
    expect(sobre.contenido.diferencias).toHaveLength(3);
    expect(sobre.contenido.diferencias.map((d) => d.plu)).toContain(faltante.internalCode);

    /* Y la solicitud registra que el aviso salió, sin motivo pendiente. */
    const solicitud = await prisma.stockAuditRequest.findUniqueOrThrow({ where: { id: requestId } });
    expect(solicitud.alertedAt).not.toBeNull();
    expect(solicitud.alertSkipReason).toBeNull();
  });

  it('6b. reenviar no deja un segundo aviso', async () => {
    conLaSalidaEncendida();
    const { requestId } = await auditoriaConLosCuatroCasos();
    await enviarAuditoria(escenario.operadorDevoto, requestId);
    await enviarAuditoria(escenario.operadorDevoto, requestId);

    expect(await prisma.integrationOutbox.count({ where: { destino: 'VENTAS' } })).toBe(1);
  });

  it('6c. una configuración a medias no tumba el envío de la auditoría', async () => {
    /*
     * Falta el secreto. `destinoDeVentas()` tira, y con razón: sin firma Ventas
     * rechazaría todo con 401. Lo que NO puede pasar es que eso le impida al
     * colaborador enviar lo que contó, ni que las alertas se pierdan.
     */
    vi.stubEnv('VENTAS_EVENTOS_URL', 'https://ventas-homologacion.invalido');
    vi.stubEnv('VENTAS_CONTRATO_VERIFICADO', '1');
    vi.stubEnv('VENTAS_AMBIENTE', 'pruebas');
    vi.stubEnv('VENTAS_SECRETO_COMPRAS', '');

    const { requestId, envio } = await auditoriaConLosCuatroCasos();

    expect(envio.enviada).toBe(true);
    expect(await prisma.stockAuditAlert.count({ where: { requestId } })).toBe(3);
    expect(await prisma.integrationOutbox.count({ where: { destino: 'VENTAS' } })).toBe(0);

    const solicitud = await prisma.stockAuditRequest.findUniqueOrThrow({ where: { id: requestId } });
    expect(solicitud.alertedAt).toBeNull();
    expect(solicitud.alertSkipReason).toMatch(/VENTAS_SECRETO_COMPRAS/);
  });
});

/* ========================================================================== *
 * 7. El sobre que viaja a Ventas
 * ========================================================================== */

describe('el aviso hacia Ventas', () => {
  it('7a. lleva todos los campos pedidos, y es UNO por recuento', () => {
    const sobre = sobreDeAlertaDeAuditoria(
      {
        id: 'auditoria-1',
        branchId: 'sucursal-1',
        sentAt: new Date('2026-12-16T18:30:00.000Z'),
        branch: { name: 'Devoto', stockKey: 'DEVOTO' },
      },
      [
        {
          articuloId: 'art-1',
          plu: 'A-200',
          articulo: 'QUESO CREMOSO',
          unidad: 'KG',
          clasificacion: 'FALTANTE_FUERA_DE_TOLERANCIA',
          existenciaEsperada: '100',
          existenciaFisica: '94',
          diferencia: '-6',
          diferenciaPct: '-6',
          toleranciaAplicable: '2',
          toleranciaDefinidaPor: 'ARTICULO',
          faltanteValorizadoAlCosto: '-6000',
          valorPotencialDeVenta: '-15000',
          colaborador: 'Osvaldo Operador',
          colaboradorId: 'user-1',
          contadoEl: '2026-12-16T18:00:00.000Z',
        },
        {
          articuloId: 'art-2',
          plu: 'A-400',
          articulo: 'JAMON COCIDO',
          unidad: 'KG',
          clasificacion: 'SIN_TOLERANCIA',
          existenciaEsperada: '100',
          existenciaFisica: '94',
          diferencia: '-6',
          diferenciaPct: '-6',
          toleranciaAplicable: null,
          toleranciaDefinidaPor: null,
          faltanteValorizadoAlCosto: null,
          valorPotencialDeVenta: null,
          colaborador: 'Osvaldo Operador',
          colaboradorId: 'user-1',
          contadoEl: '2026-12-16T18:00:00.000Z',
        },
      ],
      { ambiente: 'pruebas', sintetico: true, emitidoEn: new Date('2026-12-16T18:31:00.000Z') },
    );

    /* Un solo sobre con las dos diferencias adentro, no dos sobres. */
    expect(sobre.tipo).toBe('ALERTA_DE_AUDITORIA');
    expect(sobre.clave).toBe('stock:alerta_auditoria:auditoria-1:0');
    expect(sobre.metadatos.sistemaOrigen).toBe('STOCK');
    /* Una auditoría de existencias no tiene comprobante detrás. */
    expect(sobre.metadatos.comprobante).toBeNull();
    expect(sobre.metadatos.sucursal).toBe('DEVOTO');

    const contenido = sobre.contenido as Record<string, unknown>;
    expect(contenido.destinatarios).toBe('PROPIETARIOS');
    expect(contenido.accion).toBe('REVISAR_DIFERENCIAS_DE_AUDITORIA');

    const diferencias = contenido.diferencias as Record<string, unknown>[];
    expect(diferencias).toHaveLength(2);

    /* Lo que Gisela pidió que llevara el aviso, campo por campo. */
    for (const campo of [
      'plu',
      'articulo',
      'clasificacion',
      'existenciaEsperada',
      'existenciaFisica',
      'diferencia',
      'diferenciaPct',
      'toleranciaAplicable',
      'faltanteValorizadoAlCosto',
      'valorPotencialDeVenta',
      'colaborador',
      'contadoEl',
    ]) {
      expect(Object.keys(diferencias[0]!), `falta ${campo}`).toContain(campo);
    }
    expect(diferencias[0]!.faltanteValorizadoAlCosto).toBe('-6000');
    expect(diferencias[0]!.valorPotencialDeVenta).toBe('-15000');
    /* Y el que no tiene tolerancia viaja con nulos, no con ceros inventados. */
    expect(diferencias[1]!.toleranciaAplicable).toBeNull();
    expect(diferencias[1]!.faltanteValorizadoAlCosto).toBeNull();
  });

  it('7b. la clave no lleva el reloj: reenviar no crea un aviso nuevo', () => {
    const base = {
      id: 'auditoria-1',
      branchId: 'sucursal-1',
      sentAt: new Date('2026-12-16T18:30:00.000Z'),
      branch: { name: 'Devoto', stockKey: 'DEVOTO' },
    };
    const diferencias = [
      {
        articuloId: 'art-1',
        plu: 'A-200',
        articulo: 'QUESO CREMOSO',
        unidad: 'KG' as const,
        clasificacion: 'FALTANTE_FUERA_DE_TOLERANCIA' as const,
        existenciaEsperada: '100',
        existenciaFisica: '94',
        diferencia: '-6',
        diferenciaPct: '-6',
        toleranciaAplicable: '2',
        toleranciaDefinidaPor: 'ARTICULO' as const,
        faltanteValorizadoAlCosto: '-6000',
        valorPotencialDeVenta: '-15000',
        colaborador: 'Osvaldo Operador',
        colaboradorId: 'user-1',
        contadoEl: '2026-12-16T18:00:00.000Z',
      },
    ];
    const uno = sobreDeAlertaDeAuditoria(base, diferencias, {
      ambiente: 'pruebas',
      sintetico: true,
      emitidoEn: new Date('2026-12-16T18:31:00.000Z'),
    });
    const otro = sobreDeAlertaDeAuditoria(base, diferencias, {
      ambiente: 'pruebas',
      sintetico: true,
      emitidoEn: new Date('2026-12-17T09:00:00.000Z'),
    });
    expect(otro.clave).toBe(uno.clave);
  });
});
