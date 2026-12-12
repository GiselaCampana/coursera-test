import { execFileSync } from 'node:child_process';
import { describe, it, expect, beforeAll } from 'vitest';
import { prisma } from '@/lib/db';
import { limpiarBase, sembrarEscenario, type Escenario } from '../integration/ayudas';
import { confirmDocument, createDocument } from '@/lib/services/documents';
import {
  pedirMaestroAVentas,
  confirmarVinculo,
  revisarVinculosContraElMaestro,
  vistaPreviaDeVinculos,
  type ArticuloDeVentas,
} from '@/lib/services/ventas/maestro';
import { anotarCostosDeFactura } from '@/lib/services/ventas/costos';
import { firmar, sobreParaEnviar, type SobreDeVentas } from '@/lib/services/ventas/contrato';
import { Decimal } from '@/lib/money';

/**
 * **Homologación: las dos aplicaciones de verdad, con datos de prueba.**
 *
 * No corre en el CI y no corre sola: hace falta un servidor de Ventas y Caja
 * levantado en `homologacion` y las variables que lo apuntan. Sin ellas se
 * saltea entera.
 *
 *     VENTAS_MAESTRO_URL=http://127.0.0.1:3100/api/v1/articulos \
 *     VENTAS_MAESTRO_TOKEN=... VENTAS_MAESTRO_DISPOSITIVO=movil-prueba-a \
 *     VENTAS_EVENTOS_URL=http://127.0.0.1:3100/api/v1/compras/eventos \
 *     VENTAS_SECRETO_COMPRAS=... VENTAS_AMBIENTE=homologacion \
 *     VENTAS_CONTRATO_COSTO_V2=1 \
 *     npx vitest run --config vitest.homologacion.config.ts
 *
 * Lo que se demuestra, en orden:
 *
 *  1. Compras **lee el maestro** de Ventas por su ruta y vincula un artículo
 *     que ya existía allá, por su **identificador estable**.
 *  2. En Ventas se mueven los PLU: al artículo vinculado le cambian el número y
 *     el viejo pasa a ser de otro. Compras publica con la copia vieja y el
 *     costo **llega igual al artículo correcto**, porque lo identifica el id.
 *  3. **Reenviar** el mismo evento devuelve `YA_RECIBIDA`: ni otra versión ni
 *     otro artículo.
 *  4. Un vínculo cuyo artículo **ya no está** en el maestro queda en revisión y
 *     **no publica**: en la duda no se manda.
 *
 * **La base de Ventas tiene que arrancar recién sembrada.** Sus registros de
 * integración son de sólo agregado —un disparador impide borrarlos, y está
 * bien que así sea—, así que un costo de una corrida anterior haría que la
 * versión 1 volviera como `IGNORADA_VERSION_ANTERIOR`: la respuesta correcta a
 * un evento repetido, y no lo que esta prueba quiere medir.
 */

const HAY_SERVIDOR = Boolean(
  process.env.VENTAS_EVENTOS_URL?.trim() && process.env.VENTAS_MAESTRO_TOKEN?.trim(),
);

/** El PLU que la semilla de Ventas le da al queso de máquina. */
const PLU_QUESO = 101;
/** Y al jamón cocido, que va a quedarse con el número viejo del queso. */
const PLU_JAMON = 1211;
const PLU_NUEVO_DEL_QUESO = 9101;

/** SQL contra la base de Ventas: mover un PLU es trabajo de ese lado. */
function enVentas(sql: string) {
  const url = process.env.VENTAS_BASE_URL;
  if (!url) throw new Error('Falta VENTAS_BASE_URL para preparar los datos de Ventas.');
  return execFileSync('psql', [url, '-tAc', sql], { encoding: 'utf8' }).trim();
}

async function pedirAVentas(ruta: string) {
  const base = new URL(process.env.VENTAS_MAESTRO_URL!);
  const r = await fetch(`${base.origin}${ruta}`, {
    headers: {
      authorization: `Bearer ${process.env.VENTAS_MAESTRO_TOKEN}`,
      'x-dispositivo': process.env.VENTAS_MAESTRO_DISPOSITIVO!,
    },
  });
  return { estado: r.status, cuerpo: (await r.json()) as Record<string, unknown> };
}

/** Manda una publicación anotada, como lo haría la bandeja de salida. */
async function enviar(publicacionId: string) {
  const fila = await prisma.ventasCostPublication.findUniqueOrThrow({
    where: { publicacionId },
  });
  /* El sobre se guardó sin firma; se resella la hora y se firma al enviar. */
  const sobre = sobreParaEnviar(fila.sobre as unknown as SobreDeVentas, new Date());
  const r = await fetch(process.env.VENTAS_EVENTOS_URL!, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sobre, firma: firmar(sobre, process.env.VENTAS_SECRETO_COMPRAS!) }),
  });
  return { estado: r.status, cuerpo: (await r.json()) as { resultado: string; motivo?: string } };
}

let escenario: Escenario;
let maestro: ArticuloDeVentas[];
let queso: ArticuloDeVentas;

describe.skipIf(!HAY_SERVIDOR)('homologación con Ventas y Caja', () => {
  beforeAll(async () => {
    await limpiarBase();
    escenario = await sembrarEscenario();
    /*
     * Los números, como los dejó la semilla de Ventas. En tres pasos y por
     * descripción: el PLU es único, así que devolver dos artículos a sus
     * números en el orden equivocado choca contra la restricción.
     */
    enVentas(
      `UPDATE productos SET plu = 99101 WHERE descripcion LIKE 'Queso de máquina%'; ` +
        `UPDATE productos SET plu = ${PLU_JAMON} WHERE descripcion LIKE 'Jamón cocido feteado%'; ` +
        `UPDATE productos SET plu = ${PLU_QUESO} WHERE descripcion LIKE 'Queso de máquina%';`,
    );
  });

  it('1. lee el maestro de Ventas por su ruta, con todos sus artículos', async () => {
    maestro = await pedirMaestroAVentas();
    expect(maestro.length, 'el maestro tiene que traer el catálogo entero').toBeGreaterThan(5);

    const encontrado = maestro.find((a) => a.plu === PLU_QUESO);
    expect(encontrado, `tiene que estar el PLU ${PLU_QUESO}`).toBeDefined();
    queso = encontrado!;
    expect(queso.id, 'el identificador estable es un UUID').toMatch(/^[0-9a-f-]{36}$/i);
    expect(queso.unidad).toBe('KG');
  });

  it('2. vincula el artículo local con el de Ventas, por su identificador', async () => {
    await prisma.product.create({
      data: {
        internalCode: String(PLU_QUESO),
        normalizedName: 'QUESO DE MAQUINA',
        purchaseUnit: 'KG',
        saleMode: 'AL_CORTE',
        active: true,
        targetMarginPct: '0.45',
        marginBasis: 'SOBRE_COSTO',
        cashDiscountPct: '0',
        roundingRule: 'NEAREST_100',
      },
    });

    const vista = await vistaPreviaDeVinculos({ maestro });
    const fila = vista.filas.find((f) => f.plu === String(PLU_QUESO))!;
    expect(fila.estado, 'un candidato y la unidad coincide').toBe('CANDIDATO');
    expect(fila.criterio).toBe('PLU');
    expect(fila.candidato!.id).toBe(queso.id);

    const r = await confirmarVinculo(escenario.admin, {
      productId: fila.productId,
      ventasArticuloId: queso.id,
      plu: queso.plu,
      unidadDeVentas: 'KG',
      criterio: 'PLU',
    });
    expect(r.estado).toBe('VINCULADO');
    expect(r.ventasArticuloId).toBe(queso.id);
  });

  it('3. el costo llega al artículo correcto aunque le hayan cambiado el PLU', async () => {
    /*
     * En Ventas mueven los números: al queso le ponen otro PLU y el viejo pasa
     * a ser del jamón. Compras todavía tiene guardada la copia vieja.
     */
    enVentas(
      `UPDATE productos SET plu = ${PLU_NUEVO_DEL_QUESO} WHERE id = '${queso.id}'; ` +
        `UPDATE productos SET plu = ${PLU_QUESO} WHERE plu = ${PLU_JAMON};`,
    );

    /* Una factura del 12/12: 10 kg a $9.200 el kilo, IVA 21 %. */
    const producto = await prisma.product.findFirstOrThrow({
      where: { internalCode: String(PLU_QUESO) },
    });
    const borrador = await createDocument(escenario.admin, escenario.sucursales.devoto);
    const neto = new Decimal('10').mul('9200');
    const factura = await confirmDocument(escenario.admin, {
      documentId: borrador.id,
      supplierId: escenario.proveedorId,
      docType: 'FACTURA',
      letter: 'A',
      purchaseMode: 'GENERAL',
      pointOfSale: '0004',
      number: '90001',
      issueDate: '2026-12-12',
      printed: {
        netTotal: neto.toFixed(2),
        ivaTotal: neto.mul('0.21').toFixed(2),
        total: neto.mul('1.21').toFixed(2),
      },
      items: [
        {
          lineNumber: 1,
          supplierCode: 'Q1',
          description: 'QUESO DE MAQUINA',
          quantity: '10',
          unit: 'KG' as const,
          unitNetPrice: '9200',
          discountPct: '0',
          ivaRate: '0.21',
          productId: producto.id,
          matchMethod: 'MANUAL',
          clasificacion: 'MERCADERIA' as const,
          expenseKind: null,
        },
      ],
      payment: { dueDate: '2027-01-12', paymentMethod: 'TRANSFERENCIA', notes: null },
    });
    expect(factura.documentId).toBeTruthy();

    const anotada = await prisma.ventasCostPublication.findFirstOrThrow({
      where: { productId: producto.id },
    });
    const contenido = (anotada.sobre as Record<string, unknown>).contenido as Record<
      string,
      unknown
    >;
    expect(contenido.costo, 'el comercial: 9.200 + 21 %').toBe('11132.0000');
    expect(contenido.costo_margen, 'el neto, para el margen').toBe('9200.0000');
    expect(contenido.articulo_id, 'el identificador del artículo de Ventas').toBe(queso.id);
    expect(contenido.plu, 'el PLU viaja viejo a propósito').toBe(PLU_QUESO);
    expect(contenido.vigente_desde, 'la medianoche argentina del 12/12').toBe(
      '2026-12-12T03:00:00.000Z',
    );

    const envio = await enviar(anotada.publicacionId);
    expect(envio.estado, JSON.stringify(envio.cuerpo)).toBe(200);
    expect(envio.cuerpo.resultado).toBe('APLICADA');

    /* En Ventas: el costo quedó en el queso, con su PLU nuevo. */
    const ficha = await pedirAVentas(`/api/v1/compras/costos/${PLU_NUEVO_DEL_QUESO}`);
    expect(ficha.estado).toBe(200);
    expect(ficha.cuerpo.articuloId).toBe(queso.id);
    const costos = ficha.cuerpo.costos as { costo: string; costoMargen: string | null }[];
    expect(costos).toHaveLength(1);
    expect(costos[0]!.costo).toBe('11132.0000');
    expect(costos[0]!.costoMargen).toBe('9200.0000');

    /* Y el artículo que hoy tiene el PLU viejo no recibió nada. */
    const delJamon = await pedirAVentas(`/api/v1/compras/costos/${PLU_QUESO}`);
    expect(delJamon.estado).toBe(200);
    expect((delJamon.cuerpo.costos as unknown[]).length, 'ningún costo ajeno').toBe(0);
  });

  it('4. reenviar el mismo evento no duplica el artículo ni la versión', async () => {
    const anotada = await prisma.ventasCostPublication.findFirstOrThrow();
    const otra = await enviar(anotada.publicacionId);
    expect(otra.cuerpo.resultado).toBe('YA_RECIBIDA');

    const ficha = await pedirAVentas(`/api/v1/compras/costos/${PLU_NUEVO_DEL_QUESO}`);
    expect((ficha.cuerpo.costos as unknown[]).length, 'una sola versión').toBe(1);
    expect(
      Number(enVentas(`SELECT count(*) FROM productos WHERE id = '${queso.id}'`)),
      'ningún artículo nuevo',
    ).toBe(1);
  });

  it('5. después del reparto de PLU, el vínculo se corrige contra el maestro', async () => {
    const actual = await pedirMaestroAVentas();
    const r = await revisarVinculosContraElMaestro(actual);
    expect(r.corregidos).toBe(1);
    expect(r.filas.find((f) => f.ventasArticuloId === queso.id)!.pluNuevo).toBe(
      PLU_NUEVO_DEL_QUESO,
    );
    const producto = await prisma.product.findFirstOrThrow({
      where: { internalCode: String(PLU_QUESO) },
    });
    expect(producto.ventasPlu).toBe(PLU_NUEVO_DEL_QUESO);
    expect(producto.ventasVinculo).toBe('VINCULADO');
  });

  it('6. si el artículo ya no está y su PLU hoy es de otro, el envío queda en revisión', async () => {
    /* Un artículo local vinculado a un identificador que Ventas ya no tiene. */
    const huerfano = await prisma.product.create({
      data: {
        /* Un código interno libre: el de la semilla de Compras ya está tomado. */
        internalCode: '7777',
        normalizedName: 'JAMON COCIDO',
        purchaseUnit: 'KG',
        saleMode: 'AL_CORTE',
        active: true,
        targetMarginPct: '0.45',
        marginBasis: 'SOBRE_COSTO',
        cashDiscountPct: '0',
        roundingRule: 'NEAREST_100',
        ventasArticuloId: '00000000-1111-4222-8333-444444444444',
        ventasPlu: PLU_QUESO,
        ventasVinculo: 'VINCULADO',
      },
    });

    const r = await revisarVinculosContraElMaestro(await pedirMaestroAVentas());
    const fila = r.filas.find((f) => f.productId === huerfano.id)!;
    expect(fila.decision).toBe('A_REVISAR');
    expect(fila.motivo, 'y dice de quién es hoy ese PLU').toContain('Jamón');

    const borrador = await createDocument(escenario.admin, escenario.sucursales.devoto);
    const neto = new Decimal('5').mul('8000');
    const factura = await confirmDocument(escenario.admin, {
      documentId: borrador.id,
      supplierId: escenario.proveedorId,
      docType: 'FACTURA',
      letter: 'A',
      purchaseMode: 'GENERAL',
      pointOfSale: '0004',
      number: '90002',
      issueDate: '2026-12-12',
      printed: {
        netTotal: neto.toFixed(2),
        ivaTotal: neto.mul('0.21').toFixed(2),
        total: neto.mul('1.21').toFixed(2),
      },
      items: [
        {
          lineNumber: 1,
          supplierCode: 'J1',
          description: 'JAMON COCIDO',
          quantity: '5',
          unit: 'KG' as const,
          unitNetPrice: '8000',
          discountPct: '0',
          ivaRate: '0.21',
          productId: huerfano.id,
          matchMethod: 'MANUAL',
          clasificacion: 'MERCADERIA' as const,
          expenseKind: null,
        },
      ],
      payment: { dueDate: '2027-01-12', paymentMethod: 'TRANSFERENCIA', notes: null },
    });

    const publicacion = await anotarCostosDeFactura(prisma, factura.documentId);
    expect(publicacion.publicados.length, 'en la duda no se manda').toBe(0);
    expect(publicacion.pendientes[0]!.motivo).toBe('VINCULO_EN_REVISION');
    expect(
      await prisma.ventasCostPublication.count({ where: { productId: huerfano.id } }),
    ).toBe(0);
  });
});
