import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { prisma } from '@/lib/db';
import { limpiarBase, sembrarEscenario, type Escenario } from './ayudas';
import { confirmDocument, createDocument } from '@/lib/services/documents';
import { registrarLectura } from '@/lib/services/lectura';
import { getStorage, buildDocumentKey } from '@/lib/storage';
import { enviarPendientes } from '@/lib/services/contabilidad';
import { encolarSalidaDeVentaParaStock } from '@/lib/services/contabilidad/stock';
import { canonico, firmar } from '@/lib/services/contabilidad/sobre';
import { problemasDelSobre } from '../ayudas/contrato-contabilidad';
import { encolarControlDiario } from '@/lib/services/contabilidad/control-diario';
import {
  LOS_CALVOS_TEXT,
  LOS_CALVOS_ENCABEZADO_OCR,
  LOS_CALVOS_ARTICULOS_OCR,
  LOS_CALVOS_RESUMEN_OCR,
  LOS_CALVOS_PRINTED,
  LOS_CALVOS_ITEMS,
} from '../fixtures/los-calvos';

/**
 * El publicador de Stock ERP: los movimientos físicos hacia Contabilidad.
 *
 * Todo sintético y sin red. Lo que esta prueba vigila, además de que los sobres
 * validen, es **la frontera entre los dos módulos**: la factura viaja por
 * `contabilidad.compras` y la mercadería por `contabilidad.stock`, firmadas con
 * secretos distintos. Si eso se mezcla, Contabilidad recibe la misma entrada
 * dos veces o rechaza todo lo de Stock con 401, y las dos cosas son silenciosas
 * desde acá.
 */

let escenario: Escenario;

const SECRETO_COMPRAS = 'secreto-de-compras-sintetico-00000000000';
const SECRETO_STOCK = 'secreto-de-stock-sintetico-000000000000';

function encender() {
  process.env.CONTABILIDAD_EVENTOS_URL = 'http://127.0.0.1:65000';
  process.env.CONTABILIDAD_AMBIENTE = 'pruebas';
  process.env.CONTABILIDAD_SECRETO_COMPRAS = SECRETO_COMPRAS;
  process.env.CONTABILIDAD_SECRETO_STOCK = SECRETO_STOCK;
  process.env.CONTABILIDAD_INTENTOS_MAX = '3';
  process.env.CONTABILIDAD_ESPERA_BASE_MS = '1000';
  process.env.CONTABILIDAD_ESPERA_MAX_MS = '4000';
}

function apagar() {
  for (const k of [
    'CONTABILIDAD_EVENTOS_URL',
    'CONTABILIDAD_AMBIENTE',
    'CONTABILIDAD_SECRETO_COMPRAS',
    'CONTABILIDAD_SECRETO_STOCK',
    'CONTABILIDAD_INTENTOS_MAX',
    'CONTABILIDAD_ESPERA_BASE_MS',
    'CONTABILIDAD_ESPERA_MAX_MS',
  ]) {
    delete process.env[k];
  }
}

/**
 * Un receptor que **verifica la firma con el secreto de cada sistema**, como el
 * de verdad, y lleva su libro de asientos por clave.
 *
 * Es lo que hace que esta prueba sirva: un receptor que acepta cualquier firma
 * no habría notado que Stock salía firmado con la clave de Compras.
 */
function contabilidadQueVerificaFirmas() {
  const secretos: Record<string, string> = {
    COMPRAS: SECRETO_COMPRAS,
    STOCK: SECRETO_STOCK,
  };
  const asientos = new Map<string, { canonico: string; veces: number }>();
  const pedidos: {
    clave: string;
    sistema: string;
    contrato: string;
    tipo: string;
    status: number;
    estado: string;
  }[] = [];

  const fake = (async (_url: string | URL | Request, init?: RequestInit) => {
    const { sobre, firma } = JSON.parse(String(init?.body)) as {
      sobre: Record<string, unknown>;
      firma: string;
    };
    const metadatos = sobre.metadatos as { sistemaOrigen?: string } | undefined;
    const sistema = String(metadatos?.sistemaOrigen);
    const registrar = (status: number, estado: string) => {
      pedidos.push({
        clave: String(sobre.clave),
        sistema,
        contrato: String(sobre.contrato),
        tipo: String(sobre.tipo),
        status,
        estado,
      });
      return new Response(JSON.stringify({ estado, motivo: estado }), {
        status,
        headers: { 'content-type': 'application/json' },
      });
    };

    const secreto = secretos[sistema];
    if (!secreto) return registrar(400, `SISTEMA_DESCONOCIDO_${sistema}`);
    if (firmar(sobre as never, secreto) !== firma) {
      return registrar(401, `FIRMA_INVALIDA_PARA_${sistema}`);
    }

    const cuerpo = canonico(sobre);
    const previo = asientos.get(String(sobre.clave));
    if (!previo) {
      asientos.set(String(sobre.clave), { canonico: cuerpo, veces: 1 });
      return registrar(200, 'PROCESADO');
    }
    if (previo.canonico !== cuerpo) return registrar(422, 'CONFLICTO_DE_CONTENIDO');
    previo.veces += 1;
    return registrar(200, 'DUPLICADO');
  }) as unknown as typeof fetch;

  return { fake, pedidos, asientos: () => asientos.size, asiento: (k: string) => asientos.get(k) };
}

async function facturaLeida(): Promise<string> {
  const documento = await createDocument(
    escenario.operadorPueyrredon,
    escenario.sucursales.pueyrredon,
  );
  const storage = await getStorage();
  const key = buildDocumentKey({
    documentId: documento.id,
    pageOrder: 1,
    variant: 'work',
    extension: 'txt',
  });
  await storage.put(key, Buffer.from(LOS_CALVOS_TEXT, 'utf8'), 'text/plain');
  await prisma.documentFile.create({
    data: {
      documentId: documento.id,
      pageOrder: 1,
      storageKey: key,
      mimeType: 'text/plain',
      originalMimeType: 'text/plain',
      sizeBytes: 10,
      originalSizeBytes: 10,
      sha256: `stock-${documento.id}`,
    },
  });
  await registrarLectura(escenario.operadorPueyrredon, documento.id, {
    intento: 1,
    estrategia: 'prueba',
    proveedor: 'tesseract-local',
    modelo: 'tesseract 5 · spa',
    duracionMs: 1,
    confianza: 0.9,
    observaciones: [],
    paginas: [
      {
        numero: 1,
        textoCompleto: [
          LOS_CALVOS_ENCABEZADO_OCR,
          LOS_CALVOS_ARTICULOS_OCR,
          LOS_CALVOS_RESUMEN_OCR,
        ].join('\n'),
        textoEncabezado: LOS_CALVOS_ENCABEZADO_OCR,
        textoArticulos: LOS_CALVOS_ARTICULOS_OCR,
        textoResumen: LOS_CALVOS_RESUMEN_OCR,
        confianza: 0.9,
        inclinacion: 0,
        perspectivaCorregida: true,
        regiones: null,
      },
    ],
  });
  return documento.id;
}

async function confirmar(documentId: string, numero: string) {
  return confirmDocument(escenario.admin, {
    documentId,
    supplierId: escenario.proveedorId,
    docType: 'FACTURA',
    letter: 'A',
    pointOfSale: '0010',
    number: numero,
    issueDate: '2026-08-14',
    printed: LOS_CALVOS_PRINTED,
    items: LOS_CALVOS_ITEMS.map((item, i) => ({
      ...item,
      productId: escenario.productos[String(1001 + i)] ?? null,
    })),
    payment: { dueDate: '2026-08-14', paymentMethod: 'TRANSFERENCIA', notes: null },
  });
}

describe('el publicador de Stock ERP', () => {
  beforeEach(async () => {
    await limpiarBase();
    escenario = await sembrarEscenario();
    encender();
  });
  afterEach(apagar);

  it('al confirmar una compra quedan DOS eventos: la factura en Compras y la recepción en Stock', async () => {
    const documentId = await facturaLeida();
    await confirmar(documentId, '00300001');

    const filas = await prisma.integrationOutbox.findMany({
      where: { documentId },
      orderBy: { tipo: 'asc' },
    });
    expect(filas.map((f) => f.tipo)).toEqual(['FACTURA_PROVEEDOR', 'RECEPCION_APLICADA']);

    const factura = filas.find((f) => f.tipo === 'FACTURA_PROVEEDOR')!;
    const recepcion = filas.find((f) => f.tipo === 'RECEPCION_APLICADA')!;

    // Cada uno con su contrato y su clave. Dos hechos, dos claves.
    expect(factura.contrato).toBe('contabilidad.compras');
    expect(recepcion.contrato).toBe('contabilidad.stock');
    expect(factura.eventKey).toBe(`compras:doc:${documentId}:0`);
    expect(recepcion.eventKey).toBe(`stock:recepcion:${documentId}:0`);

    // Y los dos validan contra el esquema de SU contrato.
    expect(problemasDelSobre(factura.sobre)).toEqual([]);
    expect(problemasDelSobre(recepcion.sobre)).toEqual([]);

    const sobre = recepcion.sobre as unknown as {
      metadatos: { sistemaOrigen: string; dependeDe?: string[] };
      contenido: {
        operationId: string;
        branchStockKey: string;
        resolution: string;
        movimientos: { productId: string; quantity: string; direction: string }[];
      };
    };
    expect(sobre.metadatos.sistemaOrigen).toBe('STOCK');
    expect(sobre.contenido.resolution).toBe('APLICADA');
    expect(sobre.contenido.movimientos.length).toBeGreaterThan(0);
    expect(sobre.contenido.movimientos.every((m) => m.direction === 'IN')).toBe(true);
    expect(sobre.contenido.movimientos.every((m) => Boolean(m.productId))).toBe(true);

    /*
     * La recepción declara que depende de la factura.
     *
     * Los dos eventos salen de la misma transacción pero se envían por
     * separado, y nada garantiza el orden: sin esto Contabilidad podría recibir
     * la mercadería de una factura que todavía no conoce.
     */
    expect(sobre.metadatos.dependeDe).toEqual([`compras:doc:${documentId}:0`]);

    // Los movimientos informados son exactamente los que se aplicaron.
    const movimientos = await prisma.purchaseMovement.findMany({ where: { documentId } });
    expect(sobre.contenido.movimientos).toHaveLength(movimientos.length);
  });

  it('cada sobre se firma con el secreto de SU sistema, y el receptor lo acepta', async () => {
    /*
     * La prueba que justifica el cambio en el publicador.
     *
     * Firmaba todo con el secreto de Compras. El receptor de acá verifica la
     * firma con el secreto de cada sistema, igual que el de verdad, así que un
     * sobre de Stock firmado con la clave de Compras sale 401 y se ve.
     */
    const documentId = await facturaLeida();
    await confirmar(documentId, '00300002');

    const contabilidad = contabilidadQueVerificaFirmas();
    const resumen = await enviarPendientes({ hacerFetch: contabilidad.fake });

    expect(resumen.enviados).toBe(2);
    expect(resumen.revision).toBe(0);

    // Ninguna firma rechazada.
    const rechazos = contabilidad.pedidos.filter((p) => p.status !== 200);
    expect(rechazos).toEqual([]);

    // Uno por sistema, cada uno con su contrato.
    const porSistema = Object.fromEntries(
      contabilidad.pedidos.map((p) => [p.sistema, { contrato: p.contrato, tipo: p.tipo }]),
    );
    expect(porSistema).toEqual({
      COMPRAS: { contrato: 'contabilidad.compras', tipo: 'FACTURA_PROVEEDOR' },
      STOCK: { contrato: 'contabilidad.stock', tipo: 'RECEPCION_APLICADA' },
    });

    // Dos asientos: son dos hechos distintos, no uno duplicado.
    expect(contabilidad.asientos()).toBe(2);
  });

  it('reenviar la recepción no agrega un asiento', async () => {
    const documentId = await facturaLeida();
    await confirmar(documentId, '00300003');

    const fila = await prisma.integrationOutbox.findFirstOrThrow({
      where: { documentId, tipo: 'RECEPCION_APLICADA' },
    });
    const canonicoOriginal = canonico(fila.sobre);

    const contabilidad = contabilidadQueVerificaFirmas();
    await enviarPendientes({ hacerFetch: contabilidad.fake });

    for (let i = 0; i < 2; i++) {
      await prisma.integrationOutbox.update({
        where: { id: fila.id },
        data: { estado: 'PENDIENTE', proximoIntentoEn: null },
      });
      await enviarPendientes({ hacerFetch: contabilidad.fake });
    }

    const asiento = contabilidad.asiento(fila.eventKey)!;
    expect(asiento.veces).toBe(3);
    expect(asiento.canonico).toBe(canonicoOriginal);
    // Nunca la misma clave con otro contenido.
    expect(contabilidad.pedidos.filter((p) => p.status === 422)).toEqual([]);
    // Y sigue habiendo una sola fila de recepción.
    expect(
      await prisma.integrationOutbox.count({ where: { documentId, tipo: 'RECEPCION_APLICADA' } }),
    ).toBe(1);
  });

  it('una salida por venta viaja sin costo, con la valuación marcada Pendiente', async () => {
    /*
     * Lo que pidió Gisela, literal: si falta el costo, el campo va vacío y la
     * valuación queda Pendiente. Y el último precio de compra NO se usa como
     * costo definitivo, aunque lo tengamos a mano.
     */
    const productId = escenario.productos['1001']!;
    const movimiento = await prisma.salesMovement.create({
      data: {
        productId,
        branchId: escenario.sucursales.pueyrredon,
        date: new Date('2026-08-14T12:00:00Z'),
        quantity: '3.5',
        unit: 'KG',
        netAmount: '12345.67',
        source: 'MAXIREST',
        externalId: 'venta-sintetica-0001',
      },
    });

    const r = await prisma.$transaction((tx) => encolarSalidaDeVentaParaStock(tx, movimiento.id));
    expect(r.encolado).toBe(true);

    const fila = await prisma.integrationOutbox.findFirstOrThrow({
      where: { tipo: 'SALIDA_VENTA' },
    });
    expect(fila.contrato).toBe('contabilidad.stock');
    expect(fila.eventKey).toBe(`stock:salida-venta:${movimiento.id}:0`);
    expect(problemasDelSobre(fila.sobre)).toEqual([]);

    const sobre = fila.sobre as unknown as {
      metadatos: { sistemaOrigen: string; comprobante: unknown };
      contenido: {
        saleId: string;
        lineId: string;
        productoId: string;
        cantidad: string;
        costo: string | null;
        valuacion: string;
      };
    };
    expect(sobre.metadatos.sistemaOrigen).toBe('STOCK');
    // Una salida de stock no tiene comprobante de compra.
    expect(sobre.metadatos.comprobante).toBeNull();

    expect(sobre.contenido.saleId).toBe('venta-sintetica-0001');
    expect(sobre.contenido.lineId).toBe(movimiento.id);
    expect(sobre.contenido.productoId).toBe(productId);
    expect(sobre.contenido.cantidad).toBe('3.5');

    // EL PUNTO: costo nulo y valuación Pendiente.
    expect(sobre.contenido.costo).toBeNull();
    expect(sobre.contenido.valuacion).toBe('PENDIENTE');

    /*
     * Y el importe de la venta NO viaja como costo.
     *
     * Es la confusión fácil: hay un número a mano —`netAmount`— y poner ese
     * sería dar el precio de venta por costo. Un número plausible que nadie
     * revisa es peor que un nulo que se ve.
     */
    expect(JSON.stringify(sobre.contenido)).not.toContain('12345.67');
  });

  it('una factura de puro gasto no informa recepción: no movió mercadería', async () => {
    /*
     * Un gasto no deja movimiento de compra, así que no hay recepción que
     * informar. Informar una recepción vacía sería informar una entrada que no
     * ocurrió, y además rompería el esquema, que exige movimientos.
     */
    const documentId = await facturaLeida();
    await confirmar(documentId, '00300004');

    // Se le quitan los movimientos, que es el estado de una factura de gasto.
    await prisma.integrationOutbox.deleteMany({ where: { documentId } });
    await prisma.purchaseMovement.deleteMany({ where: { documentId } });

    const { encolarRecepcionParaStock } = await import('@/lib/services/contabilidad/stock');
    const r = await prisma.$transaction((tx) => encolarRecepcionParaStock(tx, documentId));

    expect(r.encolado).toBe(false);
    expect(r.motivo).toContain('no movió mercadería');
    expect(await prisma.integrationOutbox.count({ where: { documentId } })).toBe(0);
  });

  it('sin el secreto de Stock, la compra se guarda igual y sólo falta su evento', async () => {
    /*
     * La garantía que importa más de todas: que la integración no pueda dejar a
     * una sucursal sin poder cargar una compra. Si falta el secreto de Stock, la
     * factura se guarda, su evento de Compras sale, y lo único que no hay es el
     * de Stock.
     */
    delete process.env.CONTABILIDAD_SECRETO_STOCK;

    const documentId = await facturaLeida();
    await expect(confirmar(documentId, '00300005')).resolves.toBeTruthy();

    const doc = await prisma.document.findUniqueOrThrow({ where: { id: documentId } });
    expect(doc.status).toBe('VALIDADO');

    const filas = await prisma.integrationOutbox.findMany({ where: { documentId } });
    expect(filas.map((f) => f.tipo)).toEqual(['FACTURA_PROVEEDOR']);
  });

  it('Stock lleva su PROPIO control diario, separado del de Compras', async () => {
    /*
     * Los dos sistemas usan el mismo tipo `CONTROL_CONCILIACION` en la misma
     * bandeja. Sin separarlos por contrato, el control de Compras del martes
     * contaba como si Stock también lo hubiera hecho y el de Stock nunca se
     * generaba. El síntoma del otro lado habría sido «Stock nunca manda su
     * control», que es exactamente lo que el control existe para detectar.
     */
    const documentId = await facturaLeida();
    await confirmar(documentId, '00300006');

    const fecha = '2026-08-14';

    const compras = await prisma.$transaction((tx) =>
      encolarControlDiario(tx, fecha, 'pueyrredon', 1, 'COMPRAS'),
    );
    const stock = await prisma.$transaction((tx) =>
      encolarControlDiario(tx, fecha, 'pueyrredon', 1, 'STOCK'),
    );

    expect(compras.encolado).toBe(true);
    expect(stock.encolado).toBe(true);

    const controles = await prisma.integrationOutbox.findMany({
      where: { tipo: 'CONTROL_CONCILIACION' },
      orderBy: { contrato: 'asc' },
    });
    expect(controles).toHaveLength(2);
    expect(controles.map((c) => c.contrato)).toEqual([
      'contabilidad.compras',
      'contabilidad.stock',
    ]);
    // Claves distintas: dos controles, no uno pisando al otro.
    expect(new Set(controles.map((c) => c.eventKey)).size).toBe(2);

    // Y cada uno valida contra el esquema de SU contrato.
    for (const c of controles) expect(problemasDelSobre(c.sobre)).toEqual([]);

    // Cada control informa sólo los tipos de su sistema.
    const tiposDe = (contrato: string) => {
      const c = controles.find((x) => x.contrato === contrato)!;
      const cont = c.sobre as unknown as { contenido: { operaciones: { tipo: string }[] } };
      return [...new Set(cont.contenido.operaciones.map((o) => o.tipo))].sort();
    };
    expect(tiposDe('contabilidad.compras')).toEqual(['FACTURA_PROVEEDOR']);
    expect(tiposDe('contabilidad.stock')).toEqual(['RECEPCION_APLICADA']);

    // Y ninguno de los dos vuelve a pedirse: pedir dos veces es el mismo control.
    const otra = await prisma.$transaction((tx) =>
      encolarControlDiario(tx, fecha, 'pueyrredon', 1, 'STOCK'),
    );
    expect(otra.encolado).toBe(false);
    expect(await prisma.integrationOutbox.count({ where: { tipo: 'CONTROL_CONCILIACION' } })).toBe(2);
  });
});
