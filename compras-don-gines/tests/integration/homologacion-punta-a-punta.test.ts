import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { prisma } from '@/lib/db';
import { limpiarBase, sembrarEscenario, type Escenario } from './ayudas';
import { confirmDocument, createDocument } from '@/lib/services/documents';
import { registrarLectura } from '@/lib/services/lectura';
import { getStorage, buildDocumentKey } from '@/lib/storage';
import { enviarPendientes, reencolar } from '@/lib/services/contabilidad';
import { canonico } from '@/lib/services/contabilidad/sobre';
import { problemasDelSobre } from '../ayudas/contrato-contabilidad';
import {
  LOS_CALVOS_TEXT,
  LOS_CALVOS_ENCABEZADO_OCR,
  LOS_CALVOS_ARTICULOS_OCR,
  LOS_CALVOS_RESUMEN_OCR,
  LOS_CALVOS_PRINTED,
  LOS_CALVOS_ITEMS,
} from '../fixtures/los-calvos';

/**
 * Las dos pruebas de homologación que pidió Gisela, de punta a punta.
 *
 * Todo sintético y sin red. La diferencia con `contabilidad-publicador.test.ts`
 * está en el receptor: ahí el `fetch` de prueba contesta lo que se le indica,
 * acá el receptor **deduplica de verdad**, por clave, y lleva su propio libro de
 * asientos. Eso cambia qué se puede afirmar: un receptor al que se le dice
 * «contestá DUPLICADO» no demuestra que no se duplique el asiento, sólo que
 * nosotros mandamos lo mismo. Acá el asiento lo cuenta el receptor.
 *
 * Lo que NO se puede probar desde acá: que el Contabilidad real deduplique. Eso
 * necesita el secreto compartido, que no está en este entorno. Lo verificado
 * contra el servicio real es que la ruta acepta la forma del contrato y valida
 * la firma (401 «Firma inválida para COMPRAS»).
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
  for (const k of [
    'CONTABILIDAD_EVENTOS_URL',
    'CONTABILIDAD_AMBIENTE',
    'CONTABILIDAD_SECRETO_COMPRAS',
    'CONTABILIDAD_INTENTOS_MAX',
    'CONTABILIDAD_ESPERA_BASE_MS',
    'CONTABILIDAD_ESPERA_MAX_MS',
  ]) {
    delete process.env[k];
  }
}

/**
 * Un Contabilidad de juguete que deduplica por clave, como el de verdad.
 *
 * Guarda un asiento por clave nueva y contesta `DUPLICADO` sin tocar el libro
 * cuando la clave ya está. Si llega la misma clave con otro contenido devuelve
 * 422, que es lo que hace el receptor real: una clave es una promesa de que el
 * hecho es el mismo.
 */
function contabilidadDeJuguete() {
  const asientos = new Map<string, { canonico: string; firma: string; veces: number }>();
  const pedidos: { clave: string; status: number; estado: string }[] = [];

  const fake = (async (_url: string | URL | Request, init?: RequestInit) => {
    const { sobre, firma } = JSON.parse(String(init?.body)) as {
      sobre: Record<string, unknown>;
      firma: string;
    };
    const clave = String(sobre.clave);
    const cuerpoCanonico = canonico(sobre);

    const previo = asientos.get(clave);
    let status = 200;
    let estado = 'PROCESADO';

    if (!previo) {
      asientos.set(clave, { canonico: cuerpoCanonico, firma, veces: 1 });
    } else if (previo.canonico !== cuerpoCanonico) {
      status = 422;
      estado = 'CONFLICTO_DE_CONTENIDO';
    } else {
      previo.veces += 1;
      estado = 'DUPLICADO';
    }

    pedidos.push({ clave, status, estado });
    return new Response(JSON.stringify({ estado }), {
      status,
      headers: { 'content-type': 'application/json' },
    });
  }) as unknown as typeof fetch;

  return {
    fake,
    pedidos,
    /** Cuántos asientos tiene el libro. Es la pregunta de Gisela. */
    asientos: () => asientos.size,
    asiento: (clave: string) => asientos.get(clave),
  };
}

/** Una factura sintética, leída y lista para confirmar. */
async function facturaSintetica(): Promise<string> {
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
      sha256: `homolog-${documento.id}`,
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

const COMUNES = {
  docType: 'FACTURA' as const,
  letter: 'A',
  pointOfSale: '0010',
  issueDate: '2026-08-14',
  printed: LOS_CALVOS_PRINTED,
};

function renglones() {
  return LOS_CALVOS_ITEMS.map((item, i) => ({
    ...item,
    productId: escenario.productos[String(1001 + i)] ?? null,
  }));
}

describe('homologación: la factura sintética de punta a punta', () => {
  beforeEach(async () => {
    await limpiarBase();
    escenario = await sembrarEscenario();
    encender();
  });
  afterEach(apagar);

  it('llega a Contabilidad con UN solo asiento, y reenviarla tres veces no agrega ninguno', async () => {
    const documentId = await facturaSintetica();
    await confirmDocument(escenario.admin, {
      documentId,
      supplierId: escenario.proveedorId,
      ...COMUNES,
      number: '00212401',
      items: renglones(),
      payment: { dueDate: '2026-09-13', paymentMethod: 'TRANSFERENCIA', notes: null },
    });

    const fila = await prisma.integrationOutbox.findFirstOrThrow({ where: { documentId } });
    expect(fila.eventKey).toBe(`compras:doc:${documentId}:0`);
    expect(problemasDelSobre(fila.sobre)).toEqual([]);
    const canonicoOriginal = canonico(fila.sobre);

    const contabilidad = contabilidadDeJuguete();

    // Primer envío: nace el asiento.
    const primero = await enviarPendientes({ hacerFetch: contabilidad.fake });
    expect(primero.enviados).toBe(1);
    expect(contabilidad.asientos()).toBe(1);

    /*
     * Y ahora el reenvío, tres veces, que es la pregunta de Gisela.
     *
     * Se fuerza a REVISION antes de cada uno porque un ENVIADO no se reencola:
     * esa guarda es justamente lo que impide el reenvío accidental. Acá se la
     * saltea a propósito para probar el caso peor, el reenvío deliberado.
     */
    for (let i = 0; i < 3; i++) {
      await prisma.integrationOutbox.update({
        where: { id: fila.id },
        data: { estado: 'REVISION', ultimoError: `reenvío deliberado ${i + 1} de la prueba` },
      });
      await reencolar(escenario.admin, fila.id, `reenvío ${i + 1} para verificar el asiento único`);
      await enviarPendientes({ hacerFetch: contabilidad.fake });
    }

    // UN asiento. Es lo que había que comprobar.
    expect(contabilidad.asientos()).toBe(1);

    // Y el receptor lo vio cuatro veces: una nueva y tres duplicadas.
    expect(contabilidad.pedidos).toHaveLength(4);
    expect(contabilidad.pedidos.map((p) => p.estado)).toEqual([
      'PROCESADO',
      'DUPLICADO',
      'DUPLICADO',
      'DUPLICADO',
    ]);
    // Ningún 422: nunca llegó la misma clave con otro contenido.
    expect(contabilidad.pedidos.every((p) => p.status === 200)).toBe(true);

    // Siempre la misma clave, el mismo sobre byte por byte y la misma firma.
    const asiento = contabilidad.asiento(fila.eventKey)!;
    expect(asiento.veces).toBe(4);
    expect(asiento.canonico).toBe(canonicoOriginal);
    expect(new Set(contabilidad.pedidos.map((p) => p.clave)).size).toBe(1);

    // Y de nuestro lado sigue habiendo una sola fila para ese hecho.
    expect(await prisma.integrationOutbox.count({ where: { documentId } })).toBe(1);
  });

  it('con vencimiento y pago sin programar: viaja el vencimiento y NO se inventa fecha de pago', async () => {
    /*
     * El caso que pidió Gisela, y el que hizo aparecer un error real.
     *
     * Son dos fechas distintas y el sistema las tiene separadas a propósito:
     *   - `Document.appliedDueDate` es el vencimiento DEL COMPROBANTE.
     *   - `PaymentSchedule.dueDate` es cuándo DECIDIMOS pagarlo.
     * El publicador mandaba la segunda bajo el nombre `dueDate`, así que
     * Contabilidad calculaba la deuda vencida contra una decisión nuestra; y una
     * factura guardada sin programar el pago llegaba SIN vencimiento aunque lo
     * tuviéramos. Esta prueba fija las dos mitades.
     */
    const documentId = await facturaSintetica();

    // El operador de sucursal no puede programar pagos: guarda sin fecha.
    await confirmDocument(escenario.operadorPueyrredon, {
      documentId,
      supplierId: escenario.proveedorId,
      ...COMUNES,
      number: '00212402',
      items: renglones(),
    });

    const doc = await prisma.document.findUniqueOrThrow({
      where: { id: documentId },
      include: { paymentSchedule: true },
    });

    // Punto de partida: hay vencimiento del comprobante y NO hay fecha de pago.
    expect(doc.appliedDueDate).not.toBeNull();
    expect(doc.paymentSchedule).not.toBeNull();
    expect(doc.paymentSchedule!.dueDate).toBeNull();
    expect(doc.paymentSchedule!.status).toBe('PENDIENTE_DE_PROGRAMACION');

    const fila = await prisma.integrationOutbox.findFirstOrThrow({ where: { documentId } });
    expect(problemasDelSobre(fila.sobre)).toEqual([]);

    const sobre = fila.sobre as unknown as {
      contenido: {
        dueDate: string | null;
        dueDateOrigin: string | null;
        paymentSchedule: {
          plannedPaymentDate: string | null;
          plannedPaymentDateProvisional: boolean;
          events: unknown[];
        } | null;
      };
    };
    const c = sobre.contenido;

    // 1. El vencimiento del comprobante viaja, y dice de dónde salió.
    const esperado = doc.appliedDueDate!.toISOString().slice(0, 10);
    expect(c.dueDate).toBe(esperado);
    expect(c.dueDateOrigin).toBe('PLAZO_DEL_PROVEEDOR');

    // 2. La fecha de pago va NULA. No se inventa ninguna.
    expect(c.paymentSchedule).not.toBeNull();
    expect(c.paymentSchedule!.plannedPaymentDate).toBeNull();
    expect(c.paymentSchedule!.plannedPaymentDateProvisional).toBe(false);

    // 3. Y no viaja ningún evento de pago: no hubo pago.
    expect(c.paymentSchedule!.events).toEqual([]);

    /*
     * 4. La prueba que importa de verdad: la fecha del vencimiento NO aparece
     *    en ningún campo que hable de pago.
     *
     * Sin esto, cualquier relleno futuro que copie el vencimiento a la fecha de
     * pago pasaría las tres afirmaciones de arriba.
     */
    const camposDePago = JSON.stringify(c.paymentSchedule);
    expect(camposDePago).not.toContain(esperado);

    // 5. Y el viejo nombre mal puesto no vuelve por la ventana.
    const plano = JSON.parse(JSON.stringify(c.paymentSchedule)) as Record<string, unknown>;
    expect(Object.keys(plano)).not.toContain('dueDate');
    expect(Object.keys(plano)).not.toContain('dueDateProvisional');
  });

  it('con el pago programado, las dos fechas viajan y son distintas', async () => {
    /*
     * El complemento del caso anterior: cuando alguien sí programa el pago, el
     * vencimiento y la fecha elegida son dos datos distintos y tienen que
     * llegar los dos, sin pisarse. Con los nombres viejos esto era imposible de
     * ver, porque sólo viajaba uno.
     */
    const documentId = await facturaSintetica();
    await confirmDocument(escenario.admin, {
      documentId,
      supplierId: escenario.proveedorId,
      ...COMUNES,
      number: '00212403',
      items: renglones(),
      // A propósito distinta del vencimiento: se decide pagar antes.
      payment: { dueDate: '2026-08-20', paymentMethod: 'TRANSFERENCIA', notes: null },
    });

    const doc = await prisma.document.findUniqueOrThrow({
      where: { id: documentId },
      include: { paymentSchedule: true },
    });
    const fila = await prisma.integrationOutbox.findFirstOrThrow({ where: { documentId } });
    const c = (fila.sobre as unknown as {
      contenido: {
        dueDate: string | null;
        paymentSchedule: { plannedPaymentDate: string | null } | null;
      };
    }).contenido;

    const vencimiento = doc.appliedDueDate!.toISOString().slice(0, 10);
    expect(c.dueDate).toBe(vencimiento);
    expect(c.paymentSchedule!.plannedPaymentDate).toBe('2026-08-20');
    // Y no son la misma fecha: el caso que el nombre viejo escondía.
    expect(c.paymentSchedule!.plannedPaymentDate).not.toBe(c.dueDate);
  });
});
