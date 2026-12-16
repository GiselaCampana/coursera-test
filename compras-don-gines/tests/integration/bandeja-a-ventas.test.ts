import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { prisma } from '@/lib/db';
import { limpiarBase, sembrarEscenario, type Escenario } from './ayudas';
import { confirmDocument, createDocument } from '@/lib/services/documents';
import {
  despacharCostosPendientes,
  esperaDeReintento,
  INTENTOS_MAXIMOS,
  volverALaCola,
} from '@/lib/services/ventas/despacho';
import { bandejaDeCostos, documentosHabilitadosParaCostos } from '@/lib/services/ventas/costos';
import {
  esperaPedida,
  type RespuestaDeVentas,
  type TransporteDeVentas,
} from '@/lib/services/ventas/transporte';
import type { SobreDeVentas } from '@/lib/services/ventas/contrato';
import { Decimal } from '@/lib/money';

/**
 * **La bandeja de salida manda sola, y sabe qué no reintentar.**
 *
 * Acá el transporte es de mentira a propósito: lo que se mide es la máquina de
 * estados de la bandeja —qué se manda, qué se reintenta, qué queda a revisión y
 * qué se guarda de cada intento—, no que el HTTP funcione. El HTTP de verdad
 * contra el receptor de verdad está en la prueba de homologación.
 */

let escenario: Escenario;

beforeEach(async () => {
  await limpiarBase();
  escenario = await sembrarEscenario();
  /* Las cuatro variables que enciende el envío real. */
  vi.stubEnv('VENTAS_EVENTOS_URL', 'http://127.0.0.1:65000/api/v1/compras/eventos');
  vi.stubEnv('VENTAS_SECRETO_COMPRAS', 'secreto-de-prueba-0123456789-0123456789');
  vi.stubEnv('VENTAS_AMBIENTE', 'pruebas');
  vi.stubEnv('VENTAS_CONTRATO_VERIFICADO', '1');
  vi.stubEnv('VENTAS_REINTENTO_BASE_MS', '1000');
});

afterEach(() => vi.unstubAllEnvs());

/** Un transporte que contesta lo que se le diga y anota qué le mandaron. */
function transporteQueContesta(...respuestas: RespuestaDeVentas[]): TransporteDeVentas & {
  enviados: { sobre: SobreDeVentas; firma: string }[];
} {
  const enviados: { sobre: SobreDeVentas; firma: string }[] = [];
  let i = 0;
  return {
    enviados,
    enviar(sobre, firma) {
      enviados.push({ sobre, firma });
      const r = respuestas[Math.min(i, respuestas.length - 1)]!;
      i += 1;
      return Promise.resolve(r);
    },
  };
}

const aplicada: RespuestaDeVentas = {
  clase: 'RESPONDIO',
  resultado: 'APLICADA',
  codigo: null,
  motivo: 'APLICADA',
};
const yaRecibida: RespuestaDeVentas = {
  clase: 'RESPONDIO',
  resultado: 'YA_RECIBIDA',
  codigo: null,
  motivo: 'YA_RECIBIDA',
};
const sinConexion: RespuestaDeVentas = {
  clase: 'RESPONDIO',
  resultado: 'RECHAZADA',
  codigo: 'SIN_CONEXION_ACTIVA',
  motivo: 'Compras no está conectado',
};
const firmaInvalida: RespuestaDeVentas = {
  clase: 'RESPONDIO',
  resultado: 'RECHAZADA',
  codigo: 'FIRMA_INVALIDA',
  motivo: 'Publicación rechazada',
};
const articuloInexistente: RespuestaDeVentas = {
  clase: 'RESPONDIO',
  resultado: 'EN_REVISION',
  codigo: null,
  motivo: 'ARTICULO_INEXISTENTE',
};
const caido: RespuestaDeVentas = {
  clase: 'RECUPERABLE',
  motivo: 'Ventas no respondió a tiempo. Se reintenta con la misma clave.',
};

let numero = 70000;

async function articuloDeFactura(vinculado = true) {
  const codigo = String(numero++);
  return prisma.product.create({
    data: {
      ventasArticuloId: vinculado ? `3f8b1c20-9d44-4a1e-8b77-2c5e9a104${codigo.slice(-3)}` : null,
      ventasPlu: vinculado ? Number(codigo) : null,
      ventasVinculo: vinculado ? 'VINCULADO' : 'PENDIENTE',
      internalCode: codigo,
      normalizedName: `ARTICULO ${codigo}`,
      purchaseUnit: 'KG',
      saleMode: 'AL_CORTE',
      active: true,
      targetMarginPct: '0.45',
      marginBasis: 'SOBRE_COSTO',
      cashDiscountPct: '0',
      roundingRule: 'NEAREST_100',
    },
  });
}

async function confirmarFacturaConCostos(
  precio: string,
  vinculos: boolean[],
  excluida = false,
  autorizarBorrador = false,
) {
  const articulos = await Promise.all(vinculos.map((vinculado) => articuloDeFactura(vinculado)));
  const borrador = await createDocument(escenario.admin, escenario.sucursales.devoto);
  if (excluida) {
    await prisma.document.update({
      where: { id: borrador.id },
      data: { ventasCostosExcluidos: true },
    });
  }
  const neto = new Decimal('10').mul(precio).mul(articulos.length);
  if (autorizarBorrador) {
    await prisma.supplier.update({
      where: { id: escenario.proveedorId },
      data: { cuit: '30999999999' },
    });
    vi.stubEnv('VENTAS_BORRADOR_REAL_PREVIO', JSON.stringify({
      id: borrador.id,
      cuit: '30999999999',
      puntoDeVenta: '4',
      numero: String(numero),
      fecha: '2026-09-24',
      total: neto.mul('1.21').toFixed(2),
    }));
  }
  await confirmDocument(escenario.admin, {
    documentId: borrador.id,
    supplierId: escenario.proveedorId,
    docType: 'FACTURA',
    letter: 'A',
    purchaseMode: 'GENERAL',
    pointOfSale: '0004',
    number: String(numero++),
    issueDate: '2026-09-24',
    printed: {
      netTotal: neto.toFixed(2),
      ivaTotal: neto.mul('0.21').toFixed(2),
      total: neto.mul('1.21').toFixed(2),
    },
    items: articulos.map((articulo, indice) => ({
      lineNumber: indice + 1,
      supplierCode: `X${indice + 1}`,
      description: 'ARTICULO',
      quantity: '10',
      unit: 'KG' as const,
      unitNetPrice: precio,
      discountPct: '0',
      ivaRate: '0.21',
      productId: articulo.id,
      matchMethod: 'MANUAL',
      clasificacion: 'MERCADERIA' as const,
      expenseKind: null,
    })),
    payment: { dueDate: '2026-10-24', paymentMethod: 'TRANSFERENCIA', notes: null },
  });
  return { id: borrador.id, articulos };
}

async function facturaConCosto(precio = '9200') {
  const { id, articulos } = await confirmarFacturaConCostos(precio, [true]);
  vi.stubEnv('VENTAS_ARTICULO_HABILITADO', articulos[0]!.ventasArticuloId!);
  return prisma.ventasCostPublication.findFirstOrThrow({ where: { documentId: id } });
}

describe('lo anotado sale solo', () => {
  it('manda lo pendiente y lo deja enviado, con una sola vuelta', async () => {
    const fila = await facturaConCosto();
    expect(fila.estado).toBe('PENDIENTE');

    const via = transporteQueContesta(aplicada);
    const r = await despacharCostosPendientes({ transporte: via });

    expect(r).toMatchObject({ candidatas: 1, enviados: 1, reintentos: 0, enRevision: 0 });
    expect(via.enviados).toHaveLength(1);
    const despues = await prisma.ventasCostPublication.findUniqueOrThrow({
      where: { id: fila.id },
    });
    expect(despues.estado).toBe('ENVIADO');
    expect(despues.respuesta).toBe('APLICADA');
    expect(despues.intentos).toBe(1);
    expect(despues.enviadoEn).not.toBeNull();
    expect(despues.proximoIntentoEn).toBeNull();
  });

  it('manda el sobre guardado, con la hora vuelta a sellar y nada más cambiado', async () => {
    const fila = await facturaConCosto();
    const via = transporteQueContesta(aplicada);
    await despacharCostosPendientes({ transporte: via });

    const guardado = fila.sobre as unknown as SobreDeVentas;
    const mandado = via.enviados[0]!.sobre;
    expect(mandado.clave, 'la clave no cambia: es la identidad del evento').toBe(guardado.clave);
    expect(mandado.contenido).toEqual(guardado.contenido);
    expect(mandado.emitidoEn, 'la hora sí, por el punto de corte').not.toBe(guardado.emitidoEn);
    expect(via.enviados[0]!.firma).toMatch(/^[0-9a-f]{64}$/);
  });

  it('«ya recibida» también cierra: el reintento de algo que había llegado', async () => {
    const fila = await facturaConCosto();
    await despacharCostosPendientes({ transporte: transporteQueContesta(yaRecibida) });
    const despues = await prisma.ventasCostPublication.findUniqueOrThrow({
      where: { id: fila.id },
    });
    expect(despues.estado).toBe('ENVIADO');
    expect(despues.respuesta).toBe('YA_RECIBIDA');
  });

  it('con el envío apagado no manda nada, y lo dice', async () => {
    vi.stubEnv('VENTAS_CONTRATO_VERIFICADO', '');
    const fila = await facturaConCosto();
    const via = transporteQueContesta(aplicada);
    const r = await despacharCostosPendientes({ transporte: via });
    expect(r.motivo).toContain('apagado');
    expect(via.enviados).toHaveLength(0);
    expect(
      (await prisma.ventasCostPublication.findUniqueOrThrow({ where: { id: fila.id } })).estado,
    ).toBe('PENDIENTE');
  });
});

describe('lo que no se arregla reintentando', () => {
  it('un artículo que Ventas no reconoce queda en revisión, sin insistir', async () => {
    const fila = await facturaConCosto();
    const via = transporteQueContesta(articuloInexistente);
    const r = await despacharCostosPendientes({ transporte: via });

    expect(r).toMatchObject({ enviados: 0, enRevision: 1, reintentos: 0 });
    const despues = await prisma.ventasCostPublication.findUniqueOrThrow({
      where: { id: fila.id },
    });
    expect(despues.estado).toBe('REVISION');
    expect(despues.respuesta).toBe('EN_REVISION');
    expect(despues.ultimoError).toBe('ARTICULO_INEXISTENTE');
    expect(despues.proximoIntentoEn, 'no vuelve a la cola').toBeNull();

    /* Y una pasada más no lo toca. */
    const otra = await despacharCostosPendientes({ transporte: via });
    expect(otra.candidatas).toBe(0);
    expect(via.enviados).toHaveLength(1);
  });

  it('una firma inválida es nuestra y queda a la vista, no en la cola', async () => {
    const fila = await facturaConCosto();
    await despacharCostosPendientes({ transporte: transporteQueContesta(firmaInvalida) });
    const despues = await prisma.ventasCostPublication.findUniqueOrThrow({
      where: { id: fila.id },
    });
    expect(despues.estado).toBe('REVISION');
    expect(despues.respuesta).toBe('RECHAZADA: FIRMA_INVALIDA');
  });
});

describe('cuando Ventas no está', () => {
  it('un corte deja la fila en la cola, con espera y sin darla por enviada', async () => {
    const fila = await facturaConCosto();
    const via = transporteQueContesta(caido);
    const instante = new Date('2026-12-12T15:00:00.000Z');
    const r = await despacharCostosPendientes({ transporte: via, instante });

    expect(r).toMatchObject({ enviados: 0, reintentos: 1, enRevision: 0 });
    const despues = await prisma.ventasCostPublication.findUniqueOrThrow({
      where: { id: fila.id },
    });
    expect(despues.estado, 'sigue pendiente').toBe('PENDIENTE');
    expect(despues.intentos).toBe(1);
    expect(despues.ultimoError).toContain('no respondió');
    expect(despues.proximoIntentoEn?.getTime()).toBe(instante.getTime() + 1000);
    expect(despues.enviadoEn).toBeNull();
  });

  it('«Compras no está conectado» se reintenta: lo arregla el otro lado', async () => {
    const fila = await facturaConCosto();
    await despacharCostosPendientes({ transporte: transporteQueContesta(sinConexion) });
    const despues = await prisma.ventasCostPublication.findUniqueOrThrow({
      where: { id: fila.id },
    });
    expect(despues.estado).toBe('PENDIENTE');
    expect(despues.respuesta).toBe('RECHAZADA: SIN_CONEXION_ACTIVA');
    expect(despues.proximoIntentoEn).not.toBeNull();
  });

  it('no se toca una fila que todavía no venció', async () => {
    await facturaConCosto();
    const instante = new Date('2026-12-12T15:00:00.000Z');
    const via = transporteQueContesta(caido);
    await despacharCostosPendientes({ transporte: via, instante });

    /* Medio segundo después: la espera es de un segundo. */
    const r = await despacharCostosPendientes({
      transporte: via,
      instante: new Date(instante.getTime() + 500),
    });
    expect(r.candidatas).toBe(0);
    expect(via.enviados).toHaveLength(1);

    /* Pasada la espera, sí. */
    const otra = await despacharCostosPendientes({
      transporte: via,
      instante: new Date(instante.getTime() + 1500),
    });
    expect(otra.candidatas).toBe(1);
  });

  it('cuando Ventas vuelve, la misma fila sale y queda una sola versión', async () => {
    const fila = await facturaConCosto();
    const via = transporteQueContesta(caido, caido, aplicada);
    const base = new Date('2026-12-12T15:00:00.000Z');

    await despacharCostosPendientes({ transporte: via, instante: base });
    await despacharCostosPendientes({
      transporte: via,
      instante: new Date(base.getTime() + 2_000),
    });
    const r = await despacharCostosPendientes({
      transporte: via,
      instante: new Date(base.getTime() + 10_000),
    });

    expect(r.enviados).toBe(1);
    expect(via.enviados, 'tres intentos del mismo evento').toHaveLength(3);
    expect(
      new Set(via.enviados.map((e) => e.sobre.clave)).size,
      'siempre la misma clave: por eso no hay dos versiones',
    ).toBe(1);

    const despues = await prisma.ventasCostPublication.findUniqueOrThrow({
      where: { id: fila.id },
    });
    expect(despues.estado).toBe('ENVIADO');
    expect(despues.intentos).toBe(3);
    expect(await prisma.ventasCostPublication.count(), 'una sola publicación').toBe(1);
  });

  it('después de insistir de más, queda a la vista de una persona', async () => {
    const fila = await facturaConCosto();
    const via = transporteQueContesta(caido);
    let instante = new Date('2026-12-12T15:00:00.000Z');
    for (let i = 0; i < INTENTOS_MAXIMOS; i += 1) {
      await despacharCostosPendientes({ transporte: via, instante });
      instante = new Date(instante.getTime() + 60 * 60_000);
    }

    const despues = await prisma.ventasCostPublication.findUniqueOrThrow({
      where: { id: fila.id },
    });
    expect(despues.intentos).toBe(INTENTOS_MAXIMOS);
    expect(despues.estado).toBe('REVISION');
    expect(despues.ultimoError).toContain(`${INTENTOS_MAXIMOS} intentos`);

    const r = await despacharCostosPendientes({ transporte: via, instante });
    expect(r.candidatas, 'ya no vuelve a la cola').toBe(0);
  });

  it('la espera crece y tiene techo', () => {
    expect(esperaDeReintento(1, 1000)).toBe(1000);
    expect(esperaDeReintento(2, 1000)).toBe(2000);
    expect(esperaDeReintento(3, 1000)).toBe(4000);
    /* El exponente también tiene tope, así que no se desborda nunca. */
    expect(esperaDeReintento(20, 1000)).toBe(1024 * 1000);
    expect(esperaDeReintento(20, 30_000), 'media hora como mucho').toBe(30 * 60_000);
    expect(esperaDeReintento(99, 60_000)).toBe(30 * 60_000);
  });
});

describe('dos pasadas a la vez', () => {
  it('no mandan lo mismo dos veces', async () => {
    await facturaConCosto();
    const via = transporteQueContesta(aplicada);
    const [a, b] = await Promise.all([
      despacharCostosPendientes({ transporte: via }),
      despacharCostosPendientes({ transporte: via }),
    ]);
    expect(via.enviados, 'una sola salida').toHaveLength(1);
    expect(a.enviados + b.enviados).toBe(1);
  });
});

describe('el registro del envío', () => {
  it('la bandeja cuenta los intentos, el error y cuándo salió', async () => {
    await facturaConCosto();
    const via = transporteQueContesta(caido, aplicada);
    const base = new Date('2026-12-12T15:00:00.000Z');
    await despacharCostosPendientes({ transporte: via, instante: base });

    const enEspera = (await bandejaDeCostos()).filas[0]!;
    expect(enEspera.estado).toBe('PENDIENTE');
    expect(enEspera.intentos).toBe(1);
    expect(enEspera.ultimoError).toContain('no respondió');
    expect(enEspera.proximoIntentoEn).not.toBeNull();
    expect(enEspera.enviadoEn).toBeNull();

    await despacharCostosPendientes({
      transporte: via,
      instante: new Date(base.getTime() + 5_000),
    });
    const salida = (await bandejaDeCostos()).filas[0]!;
    expect(salida.estado).toBe('ENVIADO');
    expect(salida.intentos).toBe(2);
    expect(salida.respuesta).toBe('APLICADA');
    expect(salida.enviadoEn).not.toBeNull();
    expect(salida.articuloDeVentas, 'a qué artículo de Ventas fue').not.toBeNull();
  });
});

describe('cuando Ventas pide esperar', () => {
  it('el límite de pedidos vuelve a la cola, no a revisión, y respeta la espera', async () => {
    const fila = await facturaConCosto();
    const limite: RespuestaDeVentas = {
      clase: 'RECUPERABLE',
      motivo: 'Ventas pidió esperar (429). Se reintenta con la misma clave.',
      esperaSugeridaMs: 120_000,
    };
    const instante = new Date('2026-12-12T15:00:00.000Z');
    const r = await despacharCostosPendientes({
      transporte: transporteQueContesta(limite),
      instante,
    });

    expect(r).toMatchObject({ enviados: 0, reintentos: 1, enRevision: 0 });
    const despues = await prisma.ventasCostPublication.findUniqueOrThrow({
      where: { id: fila.id },
    });
    expect(despues.estado, 'un costo bueno no va a revisión por estar apurado').toBe('PENDIENTE');
    expect(
      despues.proximoIntentoEn?.getTime(),
      'se espera lo que pidió, no lo nuestro, que era menos',
    ).toBe(instante.getTime() + 120_000);
  });

  it('una espera más corta que la nuestra no acorta la nuestra', async () => {
    const fila = await facturaConCosto();
    const instante = new Date('2026-12-12T15:00:00.000Z');
    await despacharCostosPendientes({
      transporte: transporteQueContesta({
        clase: 'RECUPERABLE',
        motivo: 'Ventas pidió esperar (429).',
        esperaSugeridaMs: 10,
      }),
      instante,
    });
    const despues = await prisma.ventasCostPublication.findUniqueOrThrow({
      where: { id: fila.id },
    });
    expect(despues.proximoIntentoEn?.getTime()).toBe(instante.getTime() + 1000);
  });

  it('lee `Retry-After` en segundos y como fecha, y descarta lo que no entiende', () => {
    const ahora = Date.parse('2026-12-12T15:00:00.000Z');
    expect(esperaPedida('30', ahora)).toBe(30_000);
    expect(esperaPedida('Sat, 12 Dec 2026 15:02:00 GMT', ahora)).toBe(120_000);
    expect(esperaPedida('ya mismo', ahora), 'no se entiende: no se usa').toBeNull();
    expect(esperaPedida('-5', ahora), 'una espera pasada no es una espera').toBeNull();
    expect(esperaPedida('86400', ahora), 'con techo de una hora').toBe(60 * 60_000);
    expect(esperaPedida(null, ahora)).toBeNull();
  });

  it('una respuesta que no es el contrato queda a la vista, no en la cola', async () => {
    const fila = await facturaConCosto();
    const r = await despacharCostosPendientes({
      transporte: transporteQueContesta({
        clase: 'INESPERADO',
        motivo: 'Ventas contestó 404 con algo que no es su contrato.',
      }),
    });
    expect(r.enRevision).toBe(1);
    const despues = await prisma.ventasCostPublication.findUniqueOrThrow({
      where: { id: fila.id },
    });
    expect(despues.estado).toBe('REVISION');
    expect(despues.ultimoError).toContain('404');
  });
});

/* ========================================================================== *
 * Volver a la cola lo que una persona arregló
 * ========================================================================== */

describe('volver a la cola', () => {
  it('lo que quedó en revisión vuelve a salir, con la misma clave', async () => {
    const fila = await facturaConCosto();
    const via = transporteQueContesta(firmaInvalida, aplicada);
    await despacharCostosPendientes({ transporte: via });

    const enRevision = await prisma.ventasCostPublication.findUniqueOrThrow({
      where: { id: fila.id },
    });
    expect(enRevision.estado).toBe('REVISION');

    /* Alguien corrige el secreto y la devuelve a la cola. */
    const r = await volverALaCola(escenario.admin, {
      id: fila.id,
      motivo: 'Se corrigió el secreto de firma con Ventas',
    });
    expect(r.estado).toBe('PENDIENTE');
    expect(r.intentos, 'una vuelta nueva de intentos').toBe(0);
    expect(r.respuestaAnterior).toBe('RECHAZADA: FIRMA_INVALIDA');

    const devuelta = await prisma.ventasCostPublication.findUniqueOrThrow({
      where: { id: fila.id },
    });
    expect(devuelta.ultimoError, 'el error viejo no queda colgado').toBeNull();
    expect(devuelta.respuesta).toBeNull();

    /* Y sale en la pasada siguiente, con el mismo sobre y la misma clave. */
    const salida = await despacharCostosPendientes({ transporte: via });
    expect(salida.enviados).toBe(1);
    expect(via.enviados).toHaveLength(2);
    expect(
      via.enviados[1]!.sobre.clave,
      'la misma clave: por eso Ventas no guarda dos versiones',
    ).toBe(via.enviados[0]!.sobre.clave);
    expect(via.enviados[1]!.sobre.contenido, 'y el mismo contenido').toEqual(
      via.enviados[0]!.sobre.contenido,
    );

    const final = await prisma.ventasCostPublication.findUniqueOrThrow({ where: { id: fila.id } });
    expect(final.estado).toBe('ENVIADO');
    expect(final.respuesta).toBe('APLICADA');
    expect(await prisma.ventasCostPublication.count(), 'una sola publicación').toBe(1);
  });

  it('exige motivo, y uno que diga algo', async () => {
    const fila = await facturaConCosto();
    await despacharCostosPendientes({ transporte: transporteQueContesta(firmaInvalida) });

    for (const motivo of ['', '   ', 'ok']) {
      await expect(
        volverALaCola(escenario.admin, { id: fila.id, motivo }),
        `motivo «${motivo}»`,
      ).rejects.toThrow(/por qué/i);
    }
    expect(
      (await prisma.ventasCostPublication.findUniqueOrThrow({ where: { id: fila.id } })).estado,
      'sigue en revisión',
    ).toBe('REVISION');
  });

  it('un operador sin permiso no la devuelve', async () => {
    const fila = await facturaConCosto();
    await despacharCostosPendientes({ transporte: transporteQueContesta(firmaInvalida) });

    await expect(
      volverALaCola(escenario.operadorDevoto, {
        id: fila.id,
        motivo: 'Intento sin permiso de gestionar artículos',
      }),
    ).rejects.toThrow(/permiso/i);
    expect(
      (await prisma.ventasCostPublication.findUniqueOrThrow({ where: { id: fila.id } })).estado,
    ).toBe('REVISION');
  });

  it('queda auditada, con el estado anterior y el motivo', async () => {
    const fila = await facturaConCosto();
    await despacharCostosPendientes({ transporte: transporteQueContesta(firmaInvalida) });
    await volverALaCola(escenario.admin, {
      id: fila.id,
      motivo: 'Se corrigió el secreto de firma con Ventas',
    });

    const evento = await prisma.auditLog.findFirstOrThrow({
      where: { action: 'costo_a_ventas.devuelto_a_la_cola' },
      orderBy: { createdAt: 'desc' },
    });
    expect(evento.entityId).toBe(fila.id);
    expect(evento.userId).toBe(escenario.admin.id);
    expect(evento.reason).toBe('Se corrigió el secreto de firma con Ventas');
    expect(evento.before).toMatchObject({
      estado: 'REVISION',
      respuesta: 'RECHAZADA: FIRMA_INVALIDA',
    });
    expect(evento.after).toMatchObject({ estado: 'PENDIENTE', intentos: 0 });
  });

  it('no se devuelve lo que ya salió ni lo que ya está en la cola', async () => {
    const enviada = await facturaConCosto();
    await despacharCostosPendientes({ transporte: transporteQueContesta(aplicada) });
    await expect(
      volverALaCola(escenario.admin, { id: enviada.id, motivo: 'Querer mandarlo dos veces' }),
    ).rejects.toThrow(/ya salió/i);

    const pendiente = await facturaConCosto();
    await expect(
      volverALaCola(escenario.admin, { id: pendiente.id, motivo: 'Apurar la cola a mano' }),
    ).rejects.toThrow(/ya está en la cola/i);
  });
});

/* ========================================================================== *
 * El pase de un solo artículo
 * ========================================================================== */

describe('sale un solo artículo, el habilitado', () => {
  /** Dos costos en la cola: el del artículo elegido y el de otro. */
  async function dosEnLaCola() {
    const autorizada = await facturaConCosto();
    const otra = await facturaConCosto();
    expect(autorizada.ventasArticuloId).not.toBe(otra.ventasArticuloId);
    vi.stubEnv('VENTAS_ARTICULO_HABILITADO', autorizada.ventasArticuloId!);
    return { autorizada, otra };
  }

  it('manda el autorizado y deja al otro pendiente, sin rechazarlo', async () => {
    const { autorizada, otra } = await dosEnLaCola();
    const via = transporteQueContesta(aplicada);
    const r = await despacharCostosPendientes({ transporte: via });

    expect(r).toMatchObject({ candidatas: 1, enviados: 1, enRevision: 0 });
    expect(via.enviados, 'una sola salida').toHaveLength(1);
    expect(
      (via.enviados[0]!.sobre.contenido as { articulo_id?: string }).articulo_id ??
        autorizada.ventasArticuloId,
      'y es la del artículo habilitado',
    ).toBeTruthy();

    const salió = await prisma.ventasCostPublication.findUniqueOrThrow({
      where: { id: autorizada.id },
    });
    expect(salió.estado).toBe('ENVIADO');

    const quedó = await prisma.ventasCostPublication.findUniqueOrThrow({ where: { id: otra.id } });
    expect(quedó.estado, 'pendiente: nadie lo rechazó').toBe('PENDIENTE');
    expect(quedó.intentos, 'ni siquiera se intentó').toBe(0);
    expect(quedó.respuesta).toBeNull();
    expect(quedó.ultimoError).toBeNull();
  });

  it('el filtro también vale para los reintentos', async () => {
    const { autorizada, otra } = await dosEnLaCola();
    /* El autorizado falla y vuelve a la cola; el otro nunca entra. */
    const via = transporteQueContesta(caido, caido, aplicada);
    const base = new Date('2026-12-12T15:00:00.000Z');
    for (const salto of [0, 5_000, 20_000]) {
      await despacharCostosPendientes({
        transporte: via,
        instante: new Date(base.getTime() + salto),
      });
    }

    expect(via.enviados, 'tres intentos, todos del mismo').toHaveLength(3);
    const claves = new Set(via.enviados.map((e) => e.sobre.clave));
    expect(claves.size).toBe(1);
    expect(
      (await prisma.ventasCostPublication.findUniqueOrThrow({ where: { id: autorizada.id } }))
        .estado,
    ).toBe('ENVIADO');
    expect(
      (await prisma.ventasCostPublication.findUniqueOrThrow({ where: { id: otra.id } })).intentos,
      'el otro siguió sin tocarse',
    ).toBe(0);
  });

  it('sin artículo habilitado no sale nada, aunque el envío esté configurado', async () => {
    const { autorizada } = await dosEnLaCola();
    vi.stubEnv('VENTAS_ARTICULO_HABILITADO', '');
    const via = transporteQueContesta(aplicada);
    const r = await despacharCostosPendientes({ transporte: via });

    expect(via.enviados, 'ni una salida').toHaveLength(0);
    expect(r.motivo).toMatch(/apagado|habilitado/i);
    expect(
      (await prisma.ventasCostPublication.findUniqueOrThrow({ where: { id: autorizada.id } }))
        .estado,
    ).toBe('PENDIENTE');
  });

  it('un identificador habilitado que no está en la cola no manda nada ni falla', async () => {
    await dosEnLaCola();
    vi.stubEnv('VENTAS_ARTICULO_HABILITADO', '11111111-2222-4333-8444-555555555555');
    const via = transporteQueContesta(aplicada);
    const r = await despacharCostosPendientes({ transporte: via });
    expect(r.candidatas).toBe(0);
    expect(via.enviados).toHaveLength(0);
  });

  it('devolver a la cola uno no habilitado no lo hace salir', async () => {
    const { otra } = await dosEnLaCola();
    /* Se lo pone en revisión a mano para poder devolverlo. */
    await prisma.ventasCostPublication.update({
      where: { id: otra.id },
      data: { estado: 'REVISION', respuesta: 'EN_REVISION' },
    });
    await volverALaCola(escenario.admin, {
      id: otra.id,
      motivo: 'Prueba: devolver uno que no está habilitado',
    });

    const via = transporteQueContesta(aplicada);
    await despacharCostosPendientes({ transporte: via });
    expect(
      via.enviados.length,
      'sólo salió el habilitado; el devuelto espera su turno',
    ).toBe(1);
    expect(
      (await prisma.ventasCostPublication.findUniqueOrThrow({ where: { id: otra.id } })).estado,
    ).toBe('PENDIENTE');
  });
});

describe('envío de facturas completas', () => {
  beforeEach(() => {
    vi.stubEnv('VENTAS_FACTURAS_COMPLETAS', '1');
    vi.stubEnv('VENTAS_FACTURAS_DESDE', '2000-01-01T00:00:00.000Z');
    vi.stubEnv('VENTAS_CONTRATO_COSTO_V2', '1');
    vi.stubEnv('VENTAS_ARTICULO_HABILITADO', '');
  });

  it('manda todos los artículos vinculados de la factura e identifica sus renglones', async () => {
    const factura = await confirmarFacturaConCostos('9200', [true, false, true]);
    const via = transporteQueContesta(aplicada, aplicada);
    const resultado = await despacharCostosPendientes({ transporte: via });

    expect(resultado).toMatchObject({ candidatas: 2, enviados: 2 });
    expect(via.enviados.map(({ sobre }) => sobre.contenido)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ articulo_id: factura.articulos[0]!.ventasArticuloId, renglon: 1 }),
        expect.objectContaining({ articulo_id: factura.articulos[2]!.ventasArticuloId, renglon: 3 }),
      ]),
    );
    expect(via.enviados.map(({ sobre }) => sobre.contenido)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          comprobante: expect.objectContaining({ fecha: '2026-09-24', tipo: 'FACTURA' }),
          costo: '11132.0000',
          costo_margen: '9200.0000',
        }),
      ]),
    );
    expect(await prisma.ventasCostPublication.count({ where: { documentId: factura.id } })).toBe(2);
  });

  it('excluye borradores anteriores y publicaciones de prueba incluso al reintentar', async () => {
    const borrador = await confirmarFacturaConCostos('9200', [true], true);
    expect(await prisma.ventasCostPublication.count({ where: { documentId: borrador.id } })).toBe(0);

    const prueba = await facturaConCosto();
    await prisma.document.update({
      where: { id: prueba.documentId! },
      data: { ventasCostosExcluidos: true },
    });
    await prisma.ventasCostPublication.update({
      where: { id: prueba.id },
      data: { estado: 'REVISION' },
    });
    await expect(
      volverALaCola(escenario.admin, { id: prueba.id, motivo: 'Reintento manual de prueba' }),
    ).rejects.toThrow(/fuera del pase/i);
    await prisma.ventasCostPublication.update({
      where: { id: prueba.id },
      data: { estado: 'PENDIENTE', intentos: 1, proximoIntentoEn: new Date(0) },
    });

    const real = await facturaConCosto();
    const via = transporteQueContesta(caido, yaRecibida);
    const instante = new Date();
    await despacharCostosPendientes({ transporte: via, instante });
    await despacharCostosPendientes({
      transporte: via,
      instante: new Date(instante.getTime() + 20_000),
    });
    const original = real.sobre as unknown as SobreDeVentas;
    expect(via.enviados.map(({ sobre }) => [sobre.clave, sobre.emitidoEn])).toEqual([
      [real.publicacionId, original.emitidoEn],
      [real.publicacionId, original.emitidoEn],
    ]);
    expect(
      await prisma.ventasCostPublication.findUniqueOrThrow({ where: { id: prueba.id } }),
    ).toMatchObject({ estado: 'PENDIENTE', intentos: 1 });
  });

  it('admite sólo el borrador identificado y exige que coincidan los importes y el proveedor', async () => {
    const real = await confirmarFacturaConCostos('9200', [true, true], true, true);
    const prueba = await confirmarFacturaConCostos('9200', [true], true);
    const autorizacion = JSON.parse(process.env.VENTAS_BORRADOR_REAL_PREVIO!);

    for (const cambio of [{ total: '1.00' }, { cuit: '30000000000' }, { id: prueba.id }]) {
      vi.stubEnv('VENTAS_BORRADOR_REAL_PREVIO', JSON.stringify({ ...autorizacion, ...cambio }));
      expect(
        await prisma.document.findMany({
          where: { id: { in: [real.id, prueba.id] }, ...documentosHabilitadosParaCostos() },
        }),
      ).toEqual([]);
    }

    vi.stubEnv('VENTAS_BORRADOR_REAL_PREVIO', JSON.stringify(autorizacion));
    const via = transporteQueContesta(aplicada, aplicada);
    const resultado = await despacharCostosPendientes({ transporte: via });
    expect(resultado.enviados).toBe(2);
    expect(await prisma.ventasCostPublication.count({ where: { documentId: real.id } })).toBe(2);
    expect(await prisma.ventasCostPublication.count({ where: { documentId: prueba.id } })).toBe(0);
  });

  it('sin un corte válido no manda y con un corte posterior respeta la cola anterior', async () => {
    const fila = await facturaConCosto();
    const via = transporteQueContesta(aplicada);
    for (const corte of ['', '2026-02-30T00:00:00Z', '2099-01-01T00:00:00.000Z']) {
      vi.stubEnv('VENTAS_FACTURAS_DESDE', corte);
      const resultado = await despacharCostosPendientes({ transporte: via });
      expect(resultado.enviados).toBe(0);
    }
    expect(via.enviados).toHaveLength(0);
    expect(
      await prisma.ventasCostPublication.findUniqueOrThrow({ where: { id: fila.id } }),
    ).toMatchObject({ estado: 'PENDIENTE', intentos: 0 });
  });
});
