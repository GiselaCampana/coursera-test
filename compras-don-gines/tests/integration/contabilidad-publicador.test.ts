import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { prisma } from '@/lib/db';
import { limpiarBase, sembrarEscenario, type Escenario } from './ayudas';
import { confirmDocument, createDocument } from '@/lib/services/documents';
import { registrarLectura } from '@/lib/services/lectura';
import { getStorage, buildDocumentKey } from '@/lib/storage';
import { enviarPendientes, reencolar, estadoDeLaBandeja } from '@/lib/services/contabilidad';
import { espera } from '@/lib/services/contabilidad/publicador';
import { canonico, firmar } from '@/lib/services/contabilidad/sobre';
import { destinoDeContabilidad } from '@/lib/services/contabilidad/configuracion';
import { problemasDelSobre } from '../ayudas/contrato-contabilidad';
import { ForbiddenError } from '@/lib/errors';
import {
  LOS_CALVOS_TEXT,
  LOS_CALVOS_ENCABEZADO_OCR,
  LOS_CALVOS_ARTICULOS_OCR,
  LOS_CALVOS_RESUMEN_OCR,
  LOS_CALVOS_PRINTED,
  LOS_CALVOS_ITEMS,
} from '../fixtures/los-calvos';

/**
 * El publicador de eventos hacia Contabilidad.
 *
 * Todo con datos sintéticos y sin red: el `fetch` se reemplaza por uno de
 * prueba que simula lo que puede contestar el receptor. Las cinco situaciones
 * que pidió Contabilidad están acá, y la que importa más es la primera: que la
 * factura se guarde aunque Contabilidad esté caída. Si eso falla, la
 * integración puede dejar a Pueyrredón sin poder cargar una compra, y eso es
 * peor que no tener integración.
 */

let escenario: Escenario;

const SECRETO = 'secreto-de-pruebas-sintetico-0000000000';

function encender() {
  process.env.CONTABILIDAD_EVENTOS_URL = 'http://127.0.0.1:65000';
  process.env.CONTABILIDAD_AMBIENTE = 'pruebas';
  process.env.CONTABILIDAD_SECRETO_COMPRAS = SECRETO;
  process.env.CONTABILIDAD_INTENTOS_MAX = '3';
  process.env.CONTABILIDAD_ESPERA_BASE_MS = '1000';
  process.env.CONTABILIDAD_ESPERA_MAX_MS = '4000';
}

function apagar() {
  delete process.env.CONTABILIDAD_EVENTOS_URL;
  delete process.env.CONTABILIDAD_AMBIENTE;
  delete process.env.CONTABILIDAD_SECRETO_COMPRAS;
  delete process.env.CONTABILIDAD_INTENTOS_MAX;
  delete process.env.CONTABILIDAD_ESPERA_BASE_MS;
  delete process.env.CONTABILIDAD_ESPERA_MAX_MS;
}

/** Un `fetch` de prueba. Registra lo que se le manda y contesta lo que se le pide. */
function fetchDePrueba(
  respuestas: (() => { status: number; cuerpo?: unknown } | Error)[] | (() => { status: number; cuerpo?: unknown } | Error),
) {
  const recibido: { url: string; sobre: Record<string, unknown>; firma: string }[] = [];
  let i = 0;
  const siguiente = () => (Array.isArray(respuestas) ? respuestas[Math.min(i++, respuestas.length - 1)]() : respuestas());
  const fake = (async (url: string | URL | Request, init?: RequestInit) => {
    const cuerpo = JSON.parse(String(init?.body)) as { sobre: Record<string, unknown>; firma: string };
    recibido.push({ url: String(url), sobre: cuerpo.sobre, firma: cuerpo.firma });
    const r = siguiente();
    if (r instanceof Error) throw r;
    return new Response(JSON.stringify(r.cuerpo ?? {}), {
      status: r.status,
      headers: { 'content-type': 'application/json' },
    });
  }) as unknown as typeof fetch;
  return { fake, recibido };
}

async function facturaDePueyrredon(): Promise<string> {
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
      sha256: `cont-${documento.id}`,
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

async function confirmar(documentId: string) {
  return confirmDocument(escenario.admin, {
    documentId,
    supplierId: escenario.proveedorId,
    docType: 'FACTURA',
    letter: 'A',
    pointOfSale: '0010',
    number: '00212356',
    issueDate: '2026-08-14',
    printed: LOS_CALVOS_PRINTED,
    items: LOS_CALVOS_ITEMS.map((item, i) => ({
      ...item,
      productId: escenario.productos[String(1001 + i)] ?? null,
    })),
    payment: { dueDate: '2026-08-14', paymentMethod: 'TRANSFERENCIA', notes: null },
  });
}

describe('publicar una factura a Contabilidad', () => {
  beforeEach(async () => {
    await limpiarBase();
    escenario = await sembrarEscenario();
    encender();
  });
  afterEach(apagar);

  it('EL HITO: al confirmar queda el evento, y sale firmado y válido contra el contrato', async () => {
    const documentId = await facturaDePueyrredon();
    await confirmar(documentId);

    // 1. Quedó en la bandeja, con la clave estable del contrato.
    const fila = await prisma.integrationOutbox.findFirstOrThrow({ where: { documentId } });
    expect(fila.destino).toBe('CONTABILIDAD');
    expect(fila.eventKey).toBe(`compras:doc:${documentId}:0`);
    expect(fila.tipo).toBe('FACTURA_PROVEEDOR');
    expect(fila.contrato).toBe('contabilidad.compras');
    expect(fila.estado).toBe('PENDIENTE');
    expect(fila.sintetico).toBe(true);
    expect(fila.ambiente).toBe('pruebas');

    /*
     * 2. El sobre valida contra el esquema del contrato.
     *
     * Es lo que evita descubrir en la prueba conjunta que falta un campo: si el
     * contenido no cumple su esquema, Contabilidad contesta 400 y el evento
     * queda en revisión sin haber generado ningún asiento.
     */
    expect(problemasDelSobre(fila.sobre)).toEqual([]);

    // 3. Se envía, firmado con el secreto, y queda ENVIADO con lo que contestó.
    const { fake, recibido } = fetchDePrueba(() => ({
      status: 200,
      cuerpo: { estado: 'PROCESADO', asiento: { estado: 'BORRADOR' } },
    }));
    const resumen = await enviarPendientes({ hacerFetch: fake });
    expect(resumen).toMatchObject({ enviados: 1, reintentar: 0, revision: 0, agotados: 0 });

    expect(recibido).toHaveLength(1);
    expect(recibido[0].url).toBe('http://127.0.0.1:65000/api/v1/integraciones/eventos');
    // La firma la verifica el receptor; acá se comprueba que es la del sobre que viajó.
    expect(recibido[0].firma).toBe(firmar(recibido[0].sobre, SECRETO));

    const despues = await prisma.integrationOutbox.findUniqueOrThrow({ where: { id: fila.id } });
    expect(despues.estado).toBe('ENVIADO');
    expect(despues.respuesta).toBe('PROCESADO');
    expect(despues.enviadoEn).not.toBeNull();
    expect(despues.ultimoError).toBeNull();
  });

  it('el contenido del sobre es el de la factura, importe por importe', async () => {
    const documentId = await facturaDePueyrredon();
    await confirmar(documentId);
    const fila = await prisma.integrationOutbox.findFirstOrThrow({ where: { documentId } });
    const sobre = fila.sobre as unknown as {
      metadatos: Record<string, unknown>;
      contenido: {
        total: string;
        fullNumber: string;
        status: string;
        items: { netAmount: string; ivaAmount: string }[];
        paymentSchedule: { events: unknown[]; plannedAmount: string };
      };
    };

    expect(sobre.contenido.fullNumber).toBe('0010-00212356');
    expect(sobre.contenido.status).toBe('VALIDADO');
    expect(sobre.contenido.total).toBe('2196120.52');
    expect(sobre.contenido.items).toHaveLength(9);

    /*
     * Los importes viajan como cadena, con sus centavos.
     *
     * Si viajaran como número de punto flotante, 2196120.52 podría llegar como
     * 2196120.5200000001 y el asiento no cerraría por un centavo que nadie
     * puso. La suma de los netos tiene que dar exactamente la de la factura.
     */
    const sumar = (vs: string[]) =>
      vs.reduce((a, v) => a + Math.round(Number(v) * 100), 0) / 100;
    expect(sumar(sobre.contenido.items.map((i) => i.netAmount)).toFixed(2)).toBe('1792751.44');
    expect(sumar(sobre.contenido.items.map((i) => i.ivaAmount)).toFixed(2)).toBe('376477.81');

    // El comprobante viaja una vez y SIN sus pagos: el pago es otro hecho.
    expect(sobre.contenido.paymentSchedule.events).toEqual([]);
    expect(sobre.contenido.paymentSchedule.plannedAmount).toBe('2196120.52');

    // Y el CUIT del comprador viaja nulo, declarado, no inventado.
    expect(sobre.metadatos.entidadCuit).toBeNull();
    expect(sobre.metadatos.sucursal).toBe('pueyrredon');
    expect(sobre.metadatos.fechaEconomica).toBe('2026-08-14');
  });

  it('1) con Contabilidad caída la factura se guarda igual, y el evento espera', async () => {
    /*
     * La prueba que justifica toda la arquitectura.
     *
     * Contabilidad no puede impedir operar. Acá el envío falla por red y se
     * comprueba lo que de verdad importa: el comprobante quedó VALIDADO, con
     * sus nueve movimientos de compra, y el evento quedó esperando.
     */
    const documentId = await facturaDePueyrredon();
    const resultado = await confirmar(documentId);
    expect(resultado.report.canSave).toBe(true);

    const guardado = await prisma.document.findUniqueOrThrow({
      where: { id: documentId },
      include: { purchaseMovements: true, paymentSchedule: true },
    });
    expect(guardado.status).toBe('VALIDADO');
    expect(guardado.purchaseMovements).toHaveLength(9);
    expect(guardado.paymentSchedule).not.toBeNull();

    const { fake } = fetchDePrueba(() => new Error('fetch failed: ECONNREFUSED'));
    const resumen = await enviarPendientes({ hacerFetch: fake });
    expect(resumen).toMatchObject({ enviados: 0, reintentar: 1, revision: 0, agotados: 0 });

    const fila = await prisma.integrationOutbox.findFirstOrThrow({ where: { documentId } });
    expect(fila.estado).toBe('PENDIENTE');
    expect(fila.intentos).toBe(1);
    expect(fila.ultimoError).toContain('ECONNREFUSED');
    expect(fila.proximoIntentoEn).not.toBeNull();
    // Nada se borró: el hecho sigue entero, esperando.
    expect(fila.sobreHash).toHaveLength(64);
  });

  it('2) cuando Contabilidad vuelve, el evento sale solo', async () => {
    const documentId = await facturaDePueyrredon();
    await confirmar(documentId);

    const caida = fetchDePrueba(() => ({ status: 503, cuerpo: { error: 'no disponible' } }));
    await enviarPendientes({ hacerFetch: caida.fake });
    let fila = await prisma.integrationOutbox.findFirstOrThrow({ where: { documentId } });
    expect(fila.estado).toBe('PENDIENTE');
    expect(fila.intentos).toBe(1);

    /*
     * La espera se respeta: un envío antes de la hora no lo toca.
     *
     * Sin esto el publicador haría reintentos en bucle contra un servicio
     * caído, que es la forma más rápida de que el receptor nos bloquee.
     */
    const antesDeHora = fetchDePrueba(() => ({ status: 200, cuerpo: { estado: 'PROCESADO' } }));
    const nada = await enviarPendientes({ hacerFetch: antesDeHora.fake, now: fila.lastTriedAt! });
    expect(nada.enviados).toBe(0);
    expect(antesDeHora.recibido).toHaveLength(0);

    // Pasada la espera, sale.
    const luego = new Date(fila.proximoIntentoEn!.getTime() + 1000);
    const recuperada = fetchDePrueba(() => ({ status: 200, cuerpo: { estado: 'PROCESADO' } }));
    const resumen = await enviarPendientes({ hacerFetch: recuperada.fake, now: luego });
    expect(resumen.enviados).toBe(1);

    fila = await prisma.integrationOutbox.findFirstOrThrow({ where: { documentId } });
    expect(fila.estado).toBe('ENVIADO');
    expect(fila.respuesta).toBe('PROCESADO');
  });

  it('3) al agotar los intentos queda AGOTADO, y se reencola a mano', async () => {
    const documentId = await facturaDePueyrredon();
    await confirmar(documentId);
    const fila0 = await prisma.integrationOutbox.findFirstOrThrow({ where: { documentId } });

    // Tres intentos (CONTABILIDAD_INTENTOS_MAX=3), todos caídos.
    let now = new Date('2026-08-14T10:00:00Z');
    for (let i = 0; i < 3; i++) {
      const caida = fetchDePrueba(() => new Error('timeout'));
      await enviarPendientes({ hacerFetch: caida.fake, now });
      now = new Date(now.getTime() + 60 * 60 * 1000);
    }

    let fila = await prisma.integrationOutbox.findUniqueOrThrow({ where: { id: fila0.id } });
    expect(fila.estado).toBe('AGOTADO');
    expect(fila.intentos).toBe(3);

    // Un agotado no se reintenta solo: la cola no lo vuelve a tocar.
    const otra = fetchDePrueba(() => ({ status: 200, cuerpo: { estado: 'PROCESADO' } }));
    await enviarPendientes({ hacerFetch: otra.fake, now });
    expect(otra.recibido).toHaveLength(0);

    // El reencolado necesita permiso y motivo.
    await expect(
      reencolar(escenario.operadorPueyrredon, fila.id, 'probando'),
    ).rejects.toThrow(ForbiddenError);
    await expect(reencolar(escenario.admin, fila.id, 'x')).rejects.toThrow(/motivo|Explicá/i);

    await reencolar(escenario.admin, fila.id, 'Contabilidad volvió después del corte.');
    fila = await prisma.integrationOutbox.findUniqueOrThrow({ where: { id: fila0.id } });
    expect(fila.estado).toBe('PENDIENTE');
    expect(fila.intentos).toBe(0);

    // Y quedó el rastro de quién lo pidió y por qué.
    const asiento = await prisma.auditLog.findFirst({
      where: { entityId: fila.id, action: 'integracion.evento_reencolado' },
    });
    expect(asiento).not.toBeNull();
    expect(asiento!.reason).toContain('después del corte');

    // Ahora sí sale, con la MISMA clave y el MISMO sobre.
    const buena = fetchDePrueba(() => ({ status: 200, cuerpo: { estado: 'DUPLICADO' } }));
    const resumen = await enviarPendientes({ hacerFetch: buena.fake, now });
    expect(resumen.enviados).toBe(1);
    expect(buena.recibido[0].sobre.clave).toBe(fila0.eventKey);
  });

  it('4) un reenvío lleva la misma clave y el mismo contenido: el receptor dice DUPLICADO', async () => {
    /*
     * La garantía de no duplicar asientos. El sobre guardado NO se reconstruye
     * al enviar: si se reconstruyera, un reenvío de mañana lo armaría con los
     * datos de mañana, la firma cambiaría, y el receptor lo rechazaría con 422
     * por ser la misma clave con otro contenido.
     */
    const documentId = await facturaDePueyrredon();
    await confirmar(documentId);
    const fila = await prisma.integrationOutbox.findFirstOrThrow({ where: { documentId } });
    const canonicoOriginal = canonico(fila.sobre);

    const primera = fetchDePrueba(() => ({ status: 200, cuerpo: { estado: 'PROCESADO' } }));
    await enviarPendientes({ hacerFetch: primera.fake });

    await reencolar(escenario.admin, fila.id, 'reenvío a mano para verificar la deduplicación')
      .catch(async () => {
        // Un ENVIADO no se reencola; se fuerza a REVISION para poder probar el reenvío.
        await prisma.integrationOutbox.update({
          where: { id: fila.id },
          data: { estado: 'REVISION', ultimoError: 'forzado por la prueba' },
        });
        await reencolar(escenario.admin, fila.id, 'reenvío a mano para verificar la deduplicación');
      });

    const segunda = fetchDePrueba(() => ({ status: 200, cuerpo: { estado: 'DUPLICADO' } }));
    await enviarPendientes({ hacerFetch: segunda.fake });

    // Byte por byte el mismo sobre, y la misma firma.
    expect(canonico(segunda.recibido[0].sobre)).toBe(canonicoOriginal);
    expect(segunda.recibido[0].firma).toBe(primera.recibido[0].firma);

    const final = await prisma.integrationOutbox.findUniqueOrThrow({ where: { id: fila.id } });
    expect(final.estado).toBe('ENVIADO');
    expect(final.respuesta).toBe('DUPLICADO');
    // Y sigue habiendo UNA sola fila para ese hecho.
    expect(await prisma.integrationOutbox.count({ where: { documentId } })).toBe(1);
  });

  it('5) un 422 queda en revisión y NO frena la cola del resto', async () => {
    /*
     * Un evento rechazado no puede parar a los demás. Si el primero de la cola
     * cortara el lote, un solo sobre mal armado dejaría a Contabilidad sin
     * recibir nada más, y el síntoma sería «no llega nada» en vez de «hay un
     * evento en revisión».
     */
    const doc1 = await facturaDePueyrredon();
    await confirmar(doc1);
    const doc2 = await facturaDePueyrredon();
    await confirmDocument(escenario.admin, {
      documentId: doc2,
      supplierId: escenario.proveedorId,
      docType: 'FACTURA',
      letter: 'A',
      pointOfSale: '0010',
      number: '00212357',
      issueDate: '2026-08-14',
      printed: LOS_CALVOS_PRINTED,
      items: LOS_CALVOS_ITEMS.map((item, i) => ({
        ...item,
        productId: escenario.productos[String(1001 + i)] ?? null,
      })),
      payment: { dueDate: '2026-08-14', paymentMethod: 'TRANSFERENCIA', notes: null },
    });

    expect(await prisma.integrationOutbox.count({ where: { estado: 'PENDIENTE' } })).toBe(2);

    // El primero se rechaza con 422; el segundo se acepta.
    let n = 0;
    const { fake, recibido } = fetchDePrueba(() => {
      n += 1;
      return n === 1
        ? { status: 422, cuerpo: { error: 'clave repetida con otro contenido' } }
        : { status: 200, cuerpo: { estado: 'PROCESADO' } };
    });
    const resumen = await enviarPendientes({ hacerFetch: fake });

    expect(recibido).toHaveLength(2);
    expect(resumen).toMatchObject({ enviados: 1, revision: 1, reintentar: 0, agotados: 0 });

    const enRevision = await prisma.integrationOutbox.findFirstOrThrow({
      where: { estado: 'REVISION' },
    });
    expect(enRevision.ultimoError).toContain('422');
    const enviado = await prisma.integrationOutbox.findFirstOrThrow({ where: { estado: 'ENVIADO' } });
    expect(enviado.documentId).not.toBe(enRevision.documentId);

    // Y un 422 no se reintenta solo.
    const otra = fetchDePrueba(() => ({ status: 200, cuerpo: { estado: 'PROCESADO' } }));
    await enviarPendientes({ hacerFetch: otra.fake });
    expect(otra.recibido).toHaveLength(0);
  });
});

describe('el publicador apagado, que es como viene', () => {
  beforeEach(async () => {
    await limpiarBase();
    escenario = await sembrarEscenario();
    apagar();
  });

  it('sin configuración no encola nada y la factura se guarda igual', async () => {
    const documentId = await facturaDePueyrredon();
    await confirmar(documentId);

    const guardado = await prisma.document.findUniqueOrThrow({ where: { id: documentId } });
    expect(guardado.status).toBe('VALIDADO');
    expect(await prisma.integrationOutbox.count()).toBe(0);

    const resumen = await enviarPendientes();
    expect(resumen.apagado).toBe(true);
    expect((await estadoDeLaBandeja()).encendido).toBe(false);
  });

  it('y NO se puede encender en un ambiente de producción', async () => {
    /*
     * El freno que importa. La integración está en homologación: los asientos
     * quedan en borrador y el contrato exige marcar los eventos como
     * sintéticos. Un interruptor que se puede prender por error en producción
     * no es un interruptor.
     */
    process.env.CONTABILIDAD_EVENTOS_URL = 'https://contabilidad.example.com';
    process.env.CONTABILIDAD_SECRETO_COMPRAS = SECRETO;
    for (const ambiente of ['produccion', 'production', 'prod', '']) {
      process.env.CONTABILIDAD_AMBIENTE = ambiente;
      expect(() => destinoDeContabilidad('COMPRAS')).toThrow(/producción|homologación/i);
    }
    apagar();
  });

  it('y con URL pero sin secreto avisa, en vez de firmar con nada', async () => {
    process.env.CONTABILIDAD_EVENTOS_URL = 'https://contabilidad.example.com';
    process.env.CONTABILIDAD_AMBIENTE = 'homologacion';
    delete process.env.CONTABILIDAD_SECRETO_COMPRAS;
    expect(() => destinoDeContabilidad('COMPRAS')).toThrow(/secreto/i);

    // Y un secreto corto tampoco pasa: el contrato pide 32 caracteres.
    process.env.CONTABILIDAD_SECRETO_COMPRAS = 'corto';
    expect(() => destinoDeContabilidad('COMPRAS')).toThrow(/32/);
    apagar();
  });
});

describe('la espera creciente', () => {
  it('duplica y tiene techo', () => {
    const p = { esperaBaseMs: 1000, esperaMaxMs: 4000 };
    expect(espera(1, p)).toBe(1000);
    expect(espera(2, p)).toBe(2000);
    expect(espera(3, p)).toBe(4000);
    expect(espera(9, p)).toBe(4000);
  });
});
