import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { prisma } from '@/lib/db';
import { limpiarBase, sembrarEscenario, type Escenario } from './ayudas';
import { confirmDocument, createDocument } from '@/lib/services/documents';
import {
  confirmarVinculo,
  emparejar,
  pendientesDeVinculacion,
  vistaPreviaDeVinculos,
  type ArticuloDeVentas,
} from '@/lib/services/ventas/maestro';
import { anotarCostosDeFactura } from '@/lib/services/ventas/costos';
import { Decimal } from '@/lib/money';

/**
 * **Un solo maestro de artículos, en Ventas y Caja.**
 *
 * Ventas define el artículo; Compras conserva su ficha para operar y la ata a
 * ese identificador. Lo que se mide acá:
 *
 *  - La vista previa **no escribe**, propone candidatos por PLU y por código
 *    comercial, y deja a revisión lo dudoso: dos candidatos, unidad distinta.
 *  - Vincular **conserva** el id local, las facturas, los costos históricos y
 *    los saldos. No fusiona registros ni mueve cantidades.
 *  - Un costo se publica al artículo **vinculado**, con el PLU del maestro, y
 *    un artículo sin vincular queda pendiente a la vista. **Publicar un costo
 *    no da de alta un artículo.**
 */

let escenario: Escenario;

beforeEach(async () => {
  await limpiarBase();
  escenario = await sembrarEscenario();
});

afterEach(() => vi.unstubAllEnvs());

const MAESTRO: ArticuloDeVentas[] = [
  {
    id: 'art-ventas-0001',
    plu: 4101,
    descripcion: 'Longaniza corta',
    unidad: 'KG',
    codigos: ['7790001000011'],
    familiaComercial: 'Fiambres',
    habilitado: true,
  },
  {
    id: 'art-ventas-0002',
    plu: 4102,
    descripcion: 'Queso Sardo',
    unidad: 'UNIT',
    codigos: ['7790001000028'],
    familiaComercial: 'Quesos',
    habilitado: true,
  },
  {
    id: 'art-ventas-0003',
    plu: 4103,
    descripcion: 'Jamón cocido',
    unidad: 'KG',
    codigos: ['7790001000035'],
    familiaComercial: 'Fiambres',
    habilitado: true,
  },
];

async function articuloLocal(opciones: {
  plu: string;
  nombre?: string;
  unidad?: 'KG' | 'UNIT';
  barcode?: string | null;
  vinculo?: { id: string; plu: number };
}) {
  return prisma.product.create({
    data: {
      internalCode: opciones.plu,
      normalizedName: opciones.nombre ?? `ARTICULO ${opciones.plu}`,
      purchaseUnit: opciones.unidad ?? 'KG',
      barcode: opciones.barcode ?? null,
      saleMode: 'AL_CORTE',
      active: true,
      targetMarginPct: '0.45',
      marginBasis: 'SOBRE_COSTO',
      cashDiscountPct: '0',
      roundingRule: 'NEAREST_100',
      ...(opciones.vinculo
        ? {
            ventasArticuloId: opciones.vinculo.id,
            ventasPlu: opciones.vinculo.plu,
            ventasVinculo: 'VINCULADO' as const,
          }
        : {}),
    },
  });
}

let numero = 90000;

async function factura(productId: string, precio = '9200') {
  const borrador = await createDocument(escenario.admin, escenario.sucursales.devoto);
  const neto = new Decimal('10').mul(precio);
  return confirmDocument(escenario.admin, {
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
    items: [
      {
        lineNumber: 1,
        supplierCode: 'X1',
        description: 'ARTICULO',
        quantity: '10',
        unit: 'KG' as const,
        unitNetPrice: precio,
        discountPct: '0',
        ivaRate: '0.21',
        productId,
        matchMethod: 'MANUAL',
        clasificacion: 'MERCADERIA' as const,
        expenseKind: null,
      },
    ],
    payment: { dueDate: '2026-10-24', paymentMethod: 'TRANSFERENCIA', notes: null },
  });
}

/* ========================================================================== *
 * La vista previa
 * ========================================================================== */

describe('vista previa de vinculaciones', () => {
  it('no escribe nada', async () => {
    await articuloLocal({ plu: '4101' });
    const antes = await prisma.product.findMany({ orderBy: { id: 'asc' } });

    await vistaPreviaDeVinculos({ maestro: MAESTRO });

    const despues = await prisma.product.findMany({ orderBy: { id: 'asc' } });
    expect(despues).toEqual(antes);
    expect(despues.every((p) => p.ventasArticuloId === null)).toBe(true);
  });

  it('encuentra el candidato por PLU', async () => {
    const p = await articuloLocal({ plu: '4101', nombre: 'LONGANIZA CORTA' });
    const vista = await vistaPreviaDeVinculos({ maestro: MAESTRO });
    const fila = vista.filas.find((f) => f.productId === p.id)!;
    expect(fila.estado).toBe('CANDIDATO');
    expect(fila.criterio).toBe('PLU');
    expect(fila.candidato?.id).toBe('art-ventas-0001');
    expect(fila.reparos).toEqual([]);
  });

  it('encuentra el candidato por código comercial cuando el PLU no coincide', async () => {
    const p = await articuloLocal({ plu: '8801', barcode: '7790001000035' });
    const vista = await vistaPreviaDeVinculos({ maestro: MAESTRO });
    const fila = vista.filas.find((f) => f.productId === p.id)!;
    expect(fila.criterio).toBe('CODIGO');
    expect(fila.candidato?.id).toBe('art-ventas-0003');
  });

  it('el PLU y el código que apuntan a artículos distintos quedan a revisión', async () => {
    const p = await articuloLocal({ plu: '4101', barcode: '7790001000035' });
    const vista = await vistaPreviaDeVinculos({ maestro: MAESTRO });
    const fila = vista.filas.find((f) => f.productId === p.id)!;
    expect(fila.estado).toBe('A_REVISAR');
    expect(fila.candidato, 'con dos candidatos no se elige ninguno').toBe(null);
    expect(fila.candidatos).toHaveLength(2);
    expect(fila.reparos[0]).toMatch(/artículos distintos/i);
  });

  it('una unidad distinta queda a revisión, con el motivo escrito', async () => {
    const p = await articuloLocal({ plu: '4102', unidad: 'KG' });
    const vista = await vistaPreviaDeVinculos({ maestro: MAESTRO });
    const fila = vista.filas.find((f) => f.productId === p.id)!;
    expect(fila.estado).toBe('A_REVISAR');
    expect(fila.candidato?.id).toBe('art-ventas-0002');
    expect(fila.reparos.join(' ')).toMatch(/unidad no coincide/i);
  });

  it('lo que no está en el maestro se ve como sin candidato', async () => {
    const p = await articuloLocal({ plu: '7777' });
    const vista = await vistaPreviaDeVinculos({ maestro: MAESTRO });
    const fila = vista.filas.find((f) => f.productId === p.id)!;
    expect(fila.estado).toBe('SIN_CANDIDATO');
    expect(fila.candidato).toBe(null);
  });

  it('un código interno que no es numérico se dice, no se adivina', () => {
    const filas = emparejar(
      [
        {
          id: 'local-1',
          internalCode: 'ART-00228',
          normalizedName: 'ARTICULO RARO',
          barcode: null,
          purchaseUnit: 'KG',
          active: true,
          ventasArticuloId: null,
          ventasVinculo: 'PENDIENTE',
        },
      ],
      MAESTRO,
    );
    expect(filas[0]!.estado).toBe('SIN_CANDIDATO');
    expect(filas[0]!.reparos[0]).toMatch(/no es un PLU numérico/i);
  });
});

/* ========================================================================== *
 * Vincular
 * ========================================================================== */

describe('confirmar el vínculo', () => {
  it('conserva el id local, las facturas, los costos y los saldos', async () => {
    const p = await articuloLocal({ plu: '4101', nombre: 'LONGANIZA CORTA' });
    const r = await factura(p.id);

    const antes = {
      id: p.id,
      documentos: await prisma.documentItem.count({ where: { productId: p.id } }),
      costos: await prisma.costHistory.count({ where: { productId: p.id } }),
      movimientos: await prisma.purchaseMovement.count({ where: { productId: p.id } }),
    };
    expect(antes.documentos).toBe(1);
    expect(antes.costos).toBe(1);
    expect(antes.movimientos).toBe(1);

    const vinculo = await confirmarVinculo(escenario.admin, {
      productId: p.id,
      ventasArticuloId: 'art-ventas-0001',
      plu: 4101,
      unidadDeVentas: 'KG',
      criterio: 'PLU',
    });
    expect(vinculo.estado).toBe('VINCULADO');

    const despues = await prisma.product.findUniqueOrThrow({ where: { id: p.id } });
    expect(despues.id, 'el id local no cambia').toBe(antes.id);
    expect(despues.internalCode).toBe('4101');
    expect(despues.ventasArticuloId).toBe('art-ventas-0001');
    expect(despues.ventasPlu).toBe(4101);
    expect(await prisma.documentItem.count({ where: { productId: p.id } })).toBe(antes.documentos);
    expect(await prisma.costHistory.count({ where: { productId: p.id } })).toBe(antes.costos);
    expect(await prisma.purchaseMovement.count({ where: { productId: p.id } })).toBe(
      antes.movimientos,
    );
    expect(await prisma.document.count({ where: { id: r.documentId, status: 'VALIDADO' } })).toBe(1);
  });

  it('una unidad distinta se vincula pero queda en revisión', async () => {
    const p = await articuloLocal({ plu: '4102', unidad: 'KG' });
    const r = await confirmarVinculo(escenario.admin, {
      productId: p.id,
      ventasArticuloId: 'art-ventas-0002',
      plu: 4102,
      unidadDeVentas: 'UNIT',
      criterio: 'PLU',
    });
    expect(r.estado).toBe('EN_REVISION');
    expect(r.nota).toMatch(/unidad no coincide/i);
  });

  it('un artículo de Ventas no se vincula a dos fichas', async () => {
    const a = await articuloLocal({ plu: '4101' });
    const b = await articuloLocal({ plu: '8101' });
    await confirmarVinculo(escenario.admin, {
      productId: a.id,
      ventasArticuloId: 'art-ventas-0001',
      plu: 4101,
      unidadDeVentas: 'KG',
    });
    await expect(
      confirmarVinculo(escenario.admin, {
        productId: b.id,
        ventasArticuloId: 'art-ventas-0001',
        plu: 4101,
        unidadDeVentas: 'KG',
      }),
    ).rejects.toThrow(/ya está vinculado/i);
  });

  it('un operador sin permiso no vincula', async () => {
    const p = await articuloLocal({ plu: '4101' });
    await expect(
      confirmarVinculo(escenario.operadorDevoto, {
        productId: p.id,
        ventasArticuloId: 'art-ventas-0001',
        plu: 4101,
        unidadDeVentas: 'KG',
      }),
    ).rejects.toThrow(/permiso/i);
  });

  it('después de vincular, la vista previa lo muestra como vinculado', async () => {
    const p = await articuloLocal({ plu: '4101' });
    await confirmarVinculo(escenario.admin, {
      productId: p.id,
      ventasArticuloId: 'art-ventas-0001',
      plu: 4101,
      unidadDeVentas: 'KG',
    });
    const vista = await vistaPreviaDeVinculos({ maestro: MAESTRO });
    const fila = vista.filas.find((f) => f.productId === p.id)!;
    expect(fila.estado).toBe('VINCULADO');
    expect(vista.resumen.VINCULADO).toBe(1);
  });
});

/* ========================================================================== *
 * El costo va al artículo vinculado
 * ========================================================================== */

describe('publicar el costo al artículo de Ventas', () => {
  it('usa el PLU del maestro, no el código interno de Compras', async () => {
    /* El código interno es 8801 y el PLU de Ventas es 4103: tiene que salir el 4103. */
    const p = await articuloLocal({
      plu: '8801',
      barcode: '7790001000035',
      vinculo: { id: 'art-ventas-0003', plu: 4103 },
    });
    await factura(p.id);

    const fila = await prisma.ventasCostPublication.findFirstOrThrow();
    expect(fila.plu, 'el PLU del artículo vinculado').toBe(4103);
    expect(fila.ventasArticuloId).toBe('art-ventas-0003');
    const contenido = (fila.sobre as Record<string, unknown>).contenido as Record<string, unknown>;
    expect(contenido.plu).toBe(4103);
  });

  it('sin vínculo no se publica, y el caso queda a la vista', async () => {
    const p = await articuloLocal({ plu: '4101' });
    await factura(p.id);
    expect(await prisma.ventasCostPublication.count()).toBe(0);

    const pendientes = await pendientesDeVinculacion();
    expect(pendientes.some((x) => x.productId === p.id)).toBe(true);
  });

  it('un vínculo en revisión tampoco publica', async () => {
    const p = await articuloLocal({ plu: '4102', unidad: 'KG' });
    await confirmarVinculo(escenario.admin, {
      productId: p.id,
      ventasArticuloId: 'art-ventas-0002',
      plu: 4102,
      unidadDeVentas: 'UNIT',
    });
    const r = await factura(p.id);
    expect(await prisma.ventasCostPublication.count()).toBe(0);
    const pendiente = await anotarCostosDeFactura(prisma, r.documentId);
    expect(pendiente.pendientes[0]!.motivo).toBe('VINCULO_EN_REVISION');
  });

  it('los dos costos viajan juntos cuando el contrato los admite', async () => {
    const p = await articuloLocal({ plu: '4101', vinculo: { id: 'art-ventas-0001', plu: 4101 } });

    /* Con el contrato v1, el contenido tiene cinco claves y ninguna de más. */
    await factura(p.id);
    const v1 = await prisma.ventasCostPublication.findFirstOrThrow();
    const contenidoV1 = (v1.sobre as Record<string, unknown>).contenido as Record<string, unknown>;
    expect(Object.keys(contenidoV1).sort()).toEqual([
      'costo',
      'marcaje_previsto',
      'plu',
      'version',
      'vigente_desde',
    ]);
    expect(contenidoV1.costo).toBe('11132.0000');
    expect(v1.costoNeto?.toFixed(4), 'el de margen, guardado') .toBe('9200.0000');

    /* Con la extensión encendida, los dos. */
    vi.stubEnv('VENTAS_CONTRATO_COSTO_V2', '1');
    const otro = await articuloLocal({
      plu: '4103',
      vinculo: { id: 'art-ventas-0003', plu: 4103 },
    });
    await factura(otro.id);
    const v2 = await prisma.ventasCostPublication.findFirstOrThrow({
      where: { productId: otro.id },
    });
    const contenidoV2 = (v2.sobre as Record<string, unknown>).contenido as Record<string, unknown>;
    expect(Object.keys(contenidoV2).sort()).toEqual([
      'costo',
      'costo_margen',
      'marcaje_previsto',
      'plu',
      'version',
      'vigente_desde',
    ]);
    expect(contenidoV2.costo, 'comercial').toBe('11132.0000');
    expect(contenidoV2.costo_margen, 'para margen').toBe('9200.0000');
  });

  it('la carga inicial no pisa un costo ya publicado, por más viejo que sea el histórico', async () => {
    const p = await articuloLocal({ plu: '4101', vinculo: { id: 'art-ventas-0001', plu: 4101 } });
    await factura(p.id, '9200');

    /* Un histórico más viejo, que aparece después de haber publicado. */
    await prisma.costHistory.create({
      data: {
        productId: p.id,
        date: new Date('2026-03-15T12:00:00Z'),
        kind: 'COMPRA',
        unitNetPrice: '7000',
        unitCost: '8470',
      },
    });
    const { anotarCargaInicial } = await import('@/lib/services/ventas/costos');
    const r = await anotarCargaInicial();

    expect(r.publicados).toHaveLength(0);
    expect(r.pendientes[0]!.motivo).toBe('YA_PUBLICADO');
    const filas = await prisma.ventasCostPublication.findMany();
    expect(filas, 'sigue habiendo un solo costo publicado').toHaveLength(1);
    expect(filas[0]!.vigenteDesde.toISOString().slice(0, 10), 'el más nuevo').toBe('2026-09-24');
    expect(filas[0]!.costo.toFixed(4)).toBe('11132.0000');
  });

  it('una compra posterior sube la versión y conserva la anterior con su vigencia', async () => {
    const p = await articuloLocal({ plu: '4101', vinculo: { id: 'art-ventas-0001', plu: 4101 } });
    /* Primero el histórico, que es lo que hace la carga inicial. */
    await prisma.costHistory.create({
      data: {
        productId: p.id,
        date: new Date('2026-03-15T12:00:00Z'),
        kind: 'COMPRA',
        unitNetPrice: '7000',
        unitCost: '8470',
      },
    });
    const { anotarCargaInicial } = await import('@/lib/services/ventas/costos');
    await anotarCargaInicial();
    /* Y después una compra nueva. */
    await factura(p.id, '9200');

    const filas = await prisma.ventasCostPublication.findMany({ orderBy: { version: 'asc' } });
    expect(filas).toHaveLength(2);
    expect(filas[0]!.version).toBe(1);
    expect(filas[0]!.vigenteDesde.toISOString().slice(0, 10)).toBe('2026-03-15');
    expect(filas[1]!.version).toBe(2);
    expect(filas[1]!.vigenteDesde.toISOString().slice(0, 10)).toBe('2026-09-24');
    expect(filas[0]!.publicacionId).not.toBe(filas[1]!.publicacionId);
  });
});
