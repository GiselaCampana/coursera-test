import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { prisma } from "@/lib/db";
import { limpiarBase, sembrarEscenario, type Escenario } from "./ayudas";
import { confirmDocument, createDocument } from "@/lib/services/documents";
import {
  confirmarVinculo,
  confirmarVinculosEnBloque,
  diagnosticar,
  emparejar,
  pendientesDeVinculacion,
  revisarVinculosContraElMaestro,
  vistaPreviaDeVinculos,
  type ArticuloDeVentas,
} from "@/lib/services/ventas/maestro";
import { anotarCostosDeFactura } from "@/lib/services/ventas/costos";
import { Decimal } from "@/lib/money";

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
    id: "3f8b1c20-9d44-4a1e-8b77-2c5e9a104d31",
    plu: 4101,
    descripcion: "Longaniza corta",
    unidad: "KG",
    codigos: ["7790001000019"],
    familiaComercial: "Fiambres",
    habilitado: true,
  },
  {
    id: "5a2c7e41-1b63-4f29-9c08-7d4e3b215f62",
    plu: 4102,
    descripcion: "Queso Sardo",
    unidad: "UNIT",
    codigos: ["7790001000026"],
    familiaComercial: "Quesos",
    habilitado: true,
  },
  {
    id: "9c1f8a40-5e2b-4d6a-9f31-0b7c2d84e551",
    plu: 4103,
    descripcion: "Jamón cocido",
    unidad: "KG",
    codigos: ["7790001000033"],
    familiaComercial: "Fiambres",
    habilitado: true,
  },
];

async function articuloLocal(opciones: {
  plu: string;
  nombre?: string;
  unidad?: "KG" | "UNIT";
  barcode?: string | null;
  vinculo?: { id: string; plu: number };
}) {
  return prisma.product.create({
    data: {
      internalCode: opciones.plu,
      normalizedName: opciones.nombre ?? `ARTICULO ${opciones.plu}`,
      purchaseUnit: opciones.unidad ?? "KG",
      barcode: opciones.barcode ?? null,
      saleMode: "AL_CORTE",
      active: true,
      targetMarginPct: "0.45",
      marginBasis: "SOBRE_COSTO",
      cashDiscountPct: "0",
      roundingRule: "NEAREST_100",
      ...(opciones.vinculo
        ? {
            ventasArticuloId: opciones.vinculo.id,
            ventasPlu: opciones.vinculo.plu,
            ventasVinculo: "VINCULADO" as const,
          }
        : {}),
    },
  });
}

let numero = 90000;

async function factura(productId: string, precio = "9200") {
  const borrador = await createDocument(
    escenario.admin,
    escenario.sucursales.devoto,
  );
  const neto = new Decimal("10").mul(precio);
  return confirmDocument(escenario.admin, {
    documentId: borrador.id,
    supplierId: escenario.proveedorId,
    docType: "FACTURA",
    letter: "A",
    purchaseMode: "GENERAL",
    pointOfSale: "0004",
    number: String(numero++),
    issueDate: "2026-09-24",
    printed: {
      netTotal: neto.toFixed(2),
      ivaTotal: neto.mul("0.21").toFixed(2),
      total: neto.mul("1.21").toFixed(2),
    },
    items: [
      {
        lineNumber: 1,
        supplierCode: "X1",
        description: "ARTICULO",
        quantity: "10",
        unit: "KG" as const,
        unitNetPrice: precio,
        discountPct: "0",
        ivaRate: "0.21",
        productId,
        matchMethod: "MANUAL",
        clasificacion: "MERCADERIA" as const,
        expenseKind: null,
      },
    ],
    payment: {
      dueDate: "2026-10-24",
      paymentMethod: "TRANSFERENCIA",
      notes: null,
    },
  });
}

/* ========================================================================== *
 * La vista previa
 * ========================================================================== */

describe("vista previa de vinculaciones", () => {
  it("no escribe nada", async () => {
    await articuloLocal({ plu: "4101" });
    const antes = await prisma.product.findMany({ orderBy: { id: "asc" } });

    await vistaPreviaDeVinculos({ maestro: MAESTRO });

    const despues = await prisma.product.findMany({ orderBy: { id: "asc" } });
    expect(despues).toEqual(antes);
    expect(despues.every((p) => p.ventasArticuloId === null)).toBe(true);
  });

  it("el número encuentra al candidato, y el código comercial lo confirma", async () => {
    /*
     * 22/12/2026: el número solo dejó de alcanzar. El código interno de
     * Compras viene del Control de Stock anterior y no es la numeración de
     * Caja, así que un cruce puede ser casualidad. Acá el código de barras,
     * que está de los dos lados, lo confirma.
     */
    const p = await articuloLocal({
      plu: "4101",
      nombre: "LONGANIZA CORTA",
      barcode: "7790001000019",
    });
    const vista = await vistaPreviaDeVinculos({ maestro: MAESTRO });
    const fila = vista.filas.find((f) => f.productId === p.id)!;
    expect(fila.estado).toBe("CANDIDATO");
    expect(fila.criterio).toBe("PLU_Y_CODIGO");
    expect(fila.candidato?.id).toBe("3f8b1c20-9d44-4a1e-8b77-2c5e9a104d31");
    expect(fila.reparos).toEqual([]);
  });

  /*
   * Y el contrapeso: sin un código comercial que lo confirme, el mismo cruce
   * numérico va a revisión CON su candidato. Es la regla que impide que una
   * tanda de cien vincule lo que nadie miró.
   */
  it("una coincidencia SOLO numérica no es inequívoca: va a revisión", async () => {
    const p = await articuloLocal({ plu: "4101", nombre: "LONGANIZA CORTA" });
    const vista = await vistaPreviaDeVinculos({ maestro: MAESTRO });
    const fila = vista.filas.find((f) => f.productId === p.id)!;

    expect(fila.estado).toBe("A_REVISAR");
    expect(fila.conflictos).toContain("SIN_CODIGO_COMERCIAL");
    expect(fila.candidato?.id).toBe("3f8b1c20-9d44-4a1e-8b77-2c5e9a104d31");
    expect(fila.reparos.join(" ")).toMatch(/Control de Stock anterior/i);
  });

  it("la numeración interna de un proveedor tampoco confirma", async () => {
    /*
     * «LC-0001» identifica mercadería adentro de Los Calvos y en ningún otro
     * lado. Encuentra al candidato; no prueba que sea el mismo artículo.
     */
    const p = await articuloLocal({ plu: "SIN-CRUCE", nombre: "QUESO" });
    const proveedor = await prisma.supplier.findFirstOrThrow();
    await prisma.productAlias.create({
      data: {
        productId: p.id,
        supplierId: proveedor.id,
        supplierCode: "LC-0001",
        alias: "QUESO",
        normalized: "QUESO",
      },
    });
    await prisma.$executeRaw`UPDATE "products" SET "barcode" = NULL WHERE "id" = ${p.id}`;

    const vista = await vistaPreviaDeVinculos({
      maestro: [
        ...MAESTRO,
        {
          id: "aa11bb22-3344-4c55-9d66-7e88f99a0011",
          plu: 7001,
          descripcion: "Queso de prueba",
          unidad: "KG",
          codigos: ["LC-0001"],
          familiaComercial: "Quesos",
          habilitado: true,
        },
      ],
    });
    const fila = vista.filas.find((f) => f.productId === p.id)!;
    expect(fila.estado).toBe("A_REVISAR");
    expect(fila.conflictos).toContain("SIN_CODIGO_COMERCIAL");
    expect(fila.criterio).toBe("CODIGO_PROVEEDOR");
  });

  it("encuentra el candidato por código comercial cuando el PLU no coincide", async () => {
    const p = await articuloLocal({ plu: "8801", barcode: "7790001000033" });
    const vista = await vistaPreviaDeVinculos({ maestro: MAESTRO });
    const fila = vista.filas.find((f) => f.productId === p.id)!;
    expect(fila.criterio).toBe("CODIGO");
    expect(fila.candidato?.id).toBe("9c1f8a40-5e2b-4d6a-9f31-0b7c2d84e551");
  });

  it("el PLU y el código que apuntan a artículos distintos quedan a revisión", async () => {
    const p = await articuloLocal({ plu: "4101", barcode: "7790001000033" });
    const vista = await vistaPreviaDeVinculos({ maestro: MAESTRO });
    const fila = vista.filas.find((f) => f.productId === p.id)!;
    expect(fila.estado).toBe("A_REVISAR");
    expect(fila.candidato, "con dos candidatos no se elige ninguno").toBe(null);
    expect(fila.candidatos).toHaveLength(2);
    expect(fila.reparos[0]).toMatch(/artículos distintos/i);
  });

  it("una unidad distinta queda a revisión, con el motivo escrito", async () => {
    const p = await articuloLocal({ plu: "4102", unidad: "KG" });
    const vista = await vistaPreviaDeVinculos({ maestro: MAESTRO });
    const fila = vista.filas.find((f) => f.productId === p.id)!;
    expect(fila.estado).toBe("A_REVISAR");
    expect(fila.candidato?.id).toBe("5a2c7e41-1b63-4f29-9c08-7d4e3b215f62");
    expect(fila.reparos.join(" ")).toMatch(/unidad no coincide/i);
  });

  it("lo que no está en el maestro se ve como sin candidato", async () => {
    const p = await articuloLocal({ plu: "7777" });
    const vista = await vistaPreviaDeVinculos({ maestro: MAESTRO });
    const fila = vista.filas.find((f) => f.productId === p.id)!;
    expect(fila.estado).toBe("SIN_CANDIDATO");
    expect(fila.candidato).toBe(null);
  });

  it("un código interno que no es numérico se dice, no se adivina", () => {
    const filas = emparejar(
      [
        {
          id: "local-1",
          internalCode: "ART-00228",
          normalizedName: "ARTICULO RARO",
          barcode: null,
          purchaseUnit: "KG",
          active: true,
          ventasArticuloId: null,
          ventasVinculo: "PENDIENTE",
        },
      ],
      MAESTRO,
    );
    expect(filas[0]!.estado).toBe("SIN_CANDIDATO");
    expect(filas[0]!.reparos[0]).toMatch(/no es un número de PLU/i);
  });
});

/* ========================================================================== *
 * Vincular
 * ========================================================================== */

describe("confirmar el vínculo", () => {
  it("conserva el id local, las facturas, los costos y los saldos", async () => {
    const p = await articuloLocal({ plu: "4101", nombre: "LONGANIZA CORTA" });
    const r = await factura(p.id);

    const antes = {
      id: p.id,
      documentos: await prisma.documentItem.count({
        where: { productId: p.id },
      }),
      costos: await prisma.costHistory.count({ where: { productId: p.id } }),
      movimientos: await prisma.purchaseMovement.count({
        where: { productId: p.id },
      }),
    };
    expect(antes.documentos).toBe(1);
    expect(antes.costos).toBe(1);
    expect(antes.movimientos).toBe(1);

    const vinculo = await confirmarVinculo(escenario.admin, {
      productId: p.id,
      ventasArticuloId: "3f8b1c20-9d44-4a1e-8b77-2c5e9a104d31",
      plu: 4101,
      unidadDeVentas: "KG",
      criterio: "PLU",
    });
    expect(vinculo.estado).toBe("VINCULADO");

    const despues = await prisma.product.findUniqueOrThrow({
      where: { id: p.id },
    });
    expect(despues.id, "el id local no cambia").toBe(antes.id);
    expect(despues.internalCode).toBe("4101");
    expect(despues.ventasArticuloId).toBe(
      "3f8b1c20-9d44-4a1e-8b77-2c5e9a104d31",
    );
    expect(despues.ventasPlu).toBe(4101);
    expect(
      await prisma.documentItem.count({ where: { productId: p.id } }),
    ).toBe(antes.documentos);
    expect(await prisma.costHistory.count({ where: { productId: p.id } })).toBe(
      antes.costos,
    );
    expect(
      await prisma.purchaseMovement.count({ where: { productId: p.id } }),
    ).toBe(antes.movimientos);
    expect(
      await prisma.document.count({
        where: { id: r.documentId, status: "VALIDADO" },
      }),
    ).toBe(1);
  });

  it("una unidad distinta se vincula pero queda en revisión", async () => {
    const p = await articuloLocal({ plu: "4102", unidad: "KG" });
    const r = await confirmarVinculo(escenario.admin, {
      productId: p.id,
      ventasArticuloId: "5a2c7e41-1b63-4f29-9c08-7d4e3b215f62",
      plu: 4102,
      unidadDeVentas: "UNIT",
      criterio: "PLU",
    });
    expect(r.estado).toBe("EN_REVISION");
    expect(r.nota).toMatch(/unidad no coincide/i);
  });

  it("un artículo de Ventas no se vincula a dos fichas", async () => {
    const a = await articuloLocal({ plu: "4101" });
    const b = await articuloLocal({ plu: "8101" });
    await confirmarVinculo(escenario.admin, {
      productId: a.id,
      ventasArticuloId: "3f8b1c20-9d44-4a1e-8b77-2c5e9a104d31",
      plu: 4101,
      unidadDeVentas: "KG",
    });
    await expect(
      confirmarVinculo(escenario.admin, {
        productId: b.id,
        ventasArticuloId: "3f8b1c20-9d44-4a1e-8b77-2c5e9a104d31",
        plu: 4101,
        unidadDeVentas: "KG",
      }),
    ).rejects.toThrow(/ya está vinculado/i);
  });

  it("un operador sin permiso no vincula", async () => {
    const p = await articuloLocal({ plu: "4101" });
    await expect(
      confirmarVinculo(escenario.operadorDevoto, {
        productId: p.id,
        ventasArticuloId: "3f8b1c20-9d44-4a1e-8b77-2c5e9a104d31",
        plu: 4101,
        unidadDeVentas: "KG",
      }),
    ).rejects.toThrow(/permiso/i);
  });

  it("después de vincular, la vista previa lo muestra como vinculado", async () => {
    const p = await articuloLocal({ plu: "4101" });
    await confirmarVinculo(escenario.admin, {
      productId: p.id,
      ventasArticuloId: "3f8b1c20-9d44-4a1e-8b77-2c5e9a104d31",
      plu: 4101,
      unidadDeVentas: "KG",
    });
    const vista = await vistaPreviaDeVinculos({ maestro: MAESTRO });
    const fila = vista.filas.find((f) => f.productId === p.id)!;
    expect(fila.estado).toBe("VINCULADO");
    expect(vista.resumen.VINCULADO).toBe(1);
  });
});

/* ========================================================================== *
 * El costo va al artículo vinculado
 * ========================================================================== */

describe("publicar el costo al artículo de Ventas", () => {
  it("usa el PLU del maestro, no el código interno de Compras", async () => {
    /* El código interno es 8801 y el PLU de Ventas es 4103: tiene que salir el 4103. */
    const p = await articuloLocal({
      plu: "8801",
      barcode: "7790001000033",
      vinculo: { id: "9c1f8a40-5e2b-4d6a-9f31-0b7c2d84e551", plu: 4103 },
    });
    await factura(p.id);

    const fila = await prisma.ventasCostPublication.findFirstOrThrow();
    expect(fila.plu, "el PLU del artículo vinculado").toBe(4103);
    expect(fila.ventasArticuloId).toBe("9c1f8a40-5e2b-4d6a-9f31-0b7c2d84e551");
    const contenido = (fila.sobre as Record<string, unknown>)
      .contenido as Record<string, unknown>;
    expect(contenido.plu).toBe(4103);
  });

  it("sin vínculo no se publica, y el caso queda a la vista", async () => {
    const p = await articuloLocal({ plu: "4101" });
    await factura(p.id);
    expect(await prisma.ventasCostPublication.count()).toBe(0);

    const pendientes = await pendientesDeVinculacion();
    expect(pendientes.some((x) => x.productId === p.id)).toBe(true);
  });

  it("un vínculo en revisión tampoco publica", async () => {
    const p = await articuloLocal({ plu: "4102", unidad: "KG" });
    await confirmarVinculo(escenario.admin, {
      productId: p.id,
      ventasArticuloId: "5a2c7e41-1b63-4f29-9c08-7d4e3b215f62",
      plu: 4102,
      unidadDeVentas: "UNIT",
    });
    const r = await factura(p.id);
    expect(await prisma.ventasCostPublication.count()).toBe(0);
    const pendiente = await anotarCostosDeFactura(prisma, r.documentId);
    expect(pendiente.pendientes[0]!.motivo).toBe("VINCULO_EN_REVISION");
  });

  it("los dos costos viajan juntos cuando el contrato los admite", async () => {
    const p = await articuloLocal({
      plu: "4101",
      vinculo: { id: "3f8b1c20-9d44-4a1e-8b77-2c5e9a104d31", plu: 4101 },
    });

    /* Con el contrato v1, el contenido tiene cinco claves y ninguna de más. */
    await factura(p.id);
    const v1 = await prisma.ventasCostPublication.findFirstOrThrow();
    const contenidoV1 = (v1.sobre as Record<string, unknown>)
      .contenido as Record<string, unknown>;
    expect(Object.keys(contenidoV1).sort()).toEqual([
      "costo",
      "marcaje_previsto",
      "plu",
      "version",
      "vigente_desde",
    ]);
    expect(contenidoV1.costo).toBe("11132.0000");
    expect(v1.costoNeto?.toFixed(4), "el de margen, guardado").toBe(
      "9200.0000",
    );

    /* Con la extensión encendida, los dos. */
    vi.stubEnv("VENTAS_CONTRATO_COSTO_V2", "1");
    const otro = await articuloLocal({
      plu: "4103",
      vinculo: { id: "9c1f8a40-5e2b-4d6a-9f31-0b7c2d84e551", plu: 4103 },
    });
    await factura(otro.id);
    const v2 = await prisma.ventasCostPublication.findFirstOrThrow({
      where: { productId: otro.id },
    });
    const contenidoV2 = (v2.sobre as Record<string, unknown>)
      .contenido as Record<string, unknown>;
    expect(Object.keys(contenidoV2).sort()).toEqual([
      "articulo_id",
      "costo",
      "costo_margen",
      "marcaje_previsto",
      "plu",
      "version",
      "vigente_desde",
    ]);
    expect(contenidoV2.costo, "comercial").toBe("11132.0000");
    expect(contenidoV2.costo_margen, "para margen").toBe("9200.0000");
    expect(contenidoV2.articulo_id, "y a quién se le pone").toBe(
      "9c1f8a40-5e2b-4d6a-9f31-0b7c2d84e551",
    );
  });

  it("la carga inicial no pisa un costo ya publicado, por más viejo que sea el histórico", async () => {
    const p = await articuloLocal({
      plu: "4101",
      vinculo: { id: "3f8b1c20-9d44-4a1e-8b77-2c5e9a104d31", plu: 4101 },
    });
    await factura(p.id, "9200");

    /* Un histórico más viejo, que aparece después de haber publicado. */
    await prisma.costHistory.create({
      data: {
        productId: p.id,
        date: new Date("2026-03-15T12:00:00Z"),
        kind: "COMPRA",
        unitNetPrice: "7000",
        unitCost: "8470",
      },
    });
    const { anotarCargaInicial } = await import("@/lib/services/ventas/costos");
    const r = await anotarCargaInicial();

    expect(r.publicados).toHaveLength(0);
    expect(r.pendientes[0]!.motivo).toBe("YA_PUBLICADO");
    const filas = await prisma.ventasCostPublication.findMany();
    expect(filas, "sigue habiendo un solo costo publicado").toHaveLength(1);
    expect(
      filas[0]!.vigenteDesde.toISOString().slice(0, 10),
      "el más nuevo",
    ).toBe("2026-09-24");
    expect(filas[0]!.costo.toFixed(4)).toBe("11132.0000");
  });

  it("una compra posterior sube la versión y conserva la anterior con su vigencia", async () => {
    const p = await articuloLocal({
      plu: "4101",
      vinculo: { id: "3f8b1c20-9d44-4a1e-8b77-2c5e9a104d31", plu: 4101 },
    });
    /* Primero el histórico, que es lo que hace la carga inicial. */
    await prisma.costHistory.create({
      data: {
        productId: p.id,
        date: new Date("2026-03-15T12:00:00Z"),
        kind: "COMPRA",
        unitNetPrice: "7000",
        unitCost: "8470",
      },
    });
    const { anotarCargaInicial } = await import("@/lib/services/ventas/costos");
    await anotarCargaInicial();
    /* Y después una compra nueva. */
    await factura(p.id, "9200");

    const filas = await prisma.ventasCostPublication.findMany({
      orderBy: { version: "asc" },
    });
    expect(filas).toHaveLength(2);
    expect(filas[0]!.version).toBe(1);
    expect(filas[0]!.vigenteDesde.toISOString().slice(0, 10)).toBe(
      "2026-03-15",
    );
    expect(filas[1]!.version).toBe(2);
    expect(filas[1]!.vigenteDesde.toISOString().slice(0, 10)).toBe(
      "2026-09-24",
    );
    expect(filas[0]!.publicacionId).not.toBe(filas[1]!.publicacionId);
  });
});

/* ========================================================================== *
 * El PLU se mueve: revisar el vínculo contra el maestro
 * ========================================================================== */

describe("cuando el PLU cambia de manos en Ventas", () => {
  it("si al artículo le cambiaron el PLU, se corrige la copia y el vínculo sigue", async () => {
    const local = await articuloLocal({
      plu: "4101",
      vinculo: { id: "3f8b1c20-9d44-4a1e-8b77-2c5e9a104d31", plu: 4101 },
    });
    /* En Ventas, el mismo artículo pasó a tener el PLU 4201. */
    const maestro: ArticuloDeVentas[] = [
      { ...MAESTRO[0]!, plu: 4201 },
      ...MAESTRO.slice(1),
    ];

    const r = await revisarVinculosContraElMaestro(maestro);
    expect(r.corregidos).toBe(1);
    expect(r.aRevisar).toBe(0);
    expect(r.filas[0]!.decision).toBe("PLU_CORREGIDO");

    const despues = await prisma.product.findUniqueOrThrow({
      where: { id: local.id },
    });
    expect(
      despues.ventasPlu,
      "la identidad es el id estable; el PLU es un atributo",
    ).toBe(4201);
    expect(despues.ventasArticuloId).toBe(
      "3f8b1c20-9d44-4a1e-8b77-2c5e9a104d31",
    );
    expect(despues.ventasVinculo).toBe("VINCULADO");
  });

  it("el costo sale con el PLU nuevo y con el identificador del artículo", async () => {
    const local = await articuloLocal({
      plu: "4101",
      vinculo: { id: "3f8b1c20-9d44-4a1e-8b77-2c5e9a104d31", plu: 4101 },
    });
    await revisarVinculosContraElMaestro([{ ...MAESTRO[0]!, plu: 4201 }]);

    vi.stubEnv("VENTAS_CONTRATO_COSTO_V2", "1");
    const f = await factura(local.id);
    const fila = await prisma.ventasCostPublication.findFirstOrThrow();
    expect(fila.documentId).toBe(f.documentId);
    expect(fila.plu, "el PLU vigente del maestro").toBe(4201);
    const contenido = (fila.sobre as Record<string, unknown>)
      .contenido as Record<string, unknown>;
    expect(contenido.plu).toBe(4201);
    expect(contenido.articulo_id).toBe("3f8b1c20-9d44-4a1e-8b77-2c5e9a104d31");
  });

  it("si el artículo ya no está y su PLU hoy es de otro, el envío queda en revisión", async () => {
    /*
     * El caso peligroso: el PLU 4101 lo tiene ahora «Jamón cocido». Publicar
     * por PLU le pondría a ese artículo el costo de nuestra longaniza.
     */
    const local = await articuloLocal({
      plu: "4101",
      vinculo: { id: "3f8b1c20-9d44-4a1e-8b77-2c5e9a104d31", plu: 4101 },
    });
    const maestro: ArticuloDeVentas[] = [{ ...MAESTRO[2]!, plu: 4101 }];

    const r = await revisarVinculosContraElMaestro(maestro);
    expect(r.aRevisar).toBe(1);
    expect(r.filas[0]!.motivo).toContain("Jamón cocido");

    const despues = await prisma.product.findUniqueOrThrow({
      where: { id: local.id },
    });
    expect(despues.ventasVinculo).toBe("EN_REVISION");
    expect(
      despues.ventasArticuloId,
      "no se desvincula ni se reasigna solo",
    ).toBe("3f8b1c20-9d44-4a1e-8b77-2c5e9a104d31");

    /* Y lo que importa: ese costo no sale. */
    const f = await factura(local.id);
    const publicacion = await anotarCostosDeFactura(prisma, f.documentId);
    expect(publicacion.publicados.length).toBe(0);
    expect(publicacion.pendientes[0]!.motivo).toBe("VINCULO_EN_REVISION");
    expect(await prisma.ventasCostPublication.count()).toBe(0);
  });

  it("con `aplicar: false` informa y no escribe", async () => {
    const local = await articuloLocal({
      plu: "4101",
      vinculo: { id: "3f8b1c20-9d44-4a1e-8b77-2c5e9a104d31", plu: 4101 },
    });
    const r = await revisarVinculosContraElMaestro(
      [{ ...MAESTRO[0]!, plu: 4201 }],
      {
        aplicar: false,
      },
    );
    expect(r.corregidos).toBe(1);
    const despues = await prisma.product.findUniqueOrThrow({
      where: { id: local.id },
    });
    expect(despues.ventasPlu, "la vista previa no escribe").toBe(4101);
  });
});

/* ========================================================================== *
 * 18/12/2026: el maestro pedido a Caja con un sobre firmado, y la vinculación
 * de una factura puntual (la autorizada antes del pase).
 * ========================================================================== */

describe("maestro de Caja con sobre firmado", () => {
  const SECRETO = "secreto-de-prueba-de-cuarenta-caracteres!!";

  it("firma cada página con el secreto, pagina por PLU y arma el maestro", async () => {
    const { pedirMaestroFirmado } =
      await import("@/lib/services/ventas/maestro");
    const { firmar } = await import("@/lib/services/ventas/contrato");
    const pedidos: { sobre: Record<string, unknown>; firma: string }[] = [];
    const paginas = [
      { articulos: MAESTRO.slice(0, 2), cursor: MAESTRO[1]!.plu },
      { articulos: MAESTRO.slice(2), cursor: null },
    ];
    const maestro = await pedirMaestroFirmado({
      url: "https://caja.invalid/api/v1/compras/maestro",
      secreto: SECRETO,
      ambiente: "pruebas",
      limite: 2,
      enviar: async (_url, cuerpo) => {
        const p = JSON.parse(cuerpo) as {
          sobre: Record<string, unknown>;
          firma: string;
        };
        pedidos.push(p);
        const respuesta = paginas[pedidos.length - 1]!;
        return { ok: true, status: 200, json: async () => respuesta };
      },
    });
    expect(maestro.map((a) => a.plu)).toEqual(MAESTRO.map((a) => a.plu));
    expect(pedidos).toHaveLength(2);
    for (const p of pedidos) {
      expect(p.sobre).toMatchObject({
        contrato: "compras.catalogo",
        version: 1,
        ambiente: "pruebas",
        tipo: "CONSULTA_MAESTRO",
      });
      // La firma es la del sobre tal como viajó.
      expect(p.firma).toBe(firmar(p.sobre as never, SECRETO));
    }
    expect(pedidos[0]!.sobre.contenido).toEqual({ limite: 2 });
    expect(pedidos[1]!.sobre.contenido).toEqual({
      limite: 2,
      cursor: MAESTRO[1]!.plu,
    });
    // Cada página lleva su propia clave.
    expect(pedidos[0]!.sobre.clave).not.toBe(pedidos[1]!.sobre.clave);
  });

  it("si Caja rechaza el pedido, no propone nada y dice por qué", async () => {
    const { pedirMaestroFirmado } =
      await import("@/lib/services/ventas/maestro");
    await expect(
      pedirMaestroFirmado({
        url: "https://caja.invalid/api/v1/compras/maestro",
        secreto: SECRETO,
        ambiente: "produccion",
        enviar: async () => ({
          ok: false,
          status: 409,
          json: async () => ({ codigo: "SIN_CONEXION_ACTIVA" }),
        }),
      }),
    ).rejects.toThrow(/SIN_CONEXION_ACTIVA/);
  });

  it("sin la conexión configurada no intenta nada", async () => {
    const { pedirMaestroFirmado } =
      await import("@/lib/services/ventas/maestro");
    vi.stubEnv("VENTAS_EVENTOS_URL", "");
    await expect(
      pedirMaestroFirmado({ secreto: SECRETO, ambiente: "pruebas" }),
    ).rejects.toThrow(/VENTAS_EVENTOS_URL/);
  });
});

describe("vincular los artículos de una factura puntual", () => {
  it("con el comprobante, la vista previa trae sólo sus artículos", async () => {
    const enLaFactura = await articuloLocal({
      plu: "4101",
      nombre: "LONGANIZA CORTA",
    });
    await articuloLocal({ plu: "4102", nombre: "OTRO ARTICULO" });
    const r = await factura(enLaFactura.id);
    const vista = await vistaPreviaDeVinculos({
      maestro: MAESTRO,
      documentId: r.documentId,
    });
    expect(vista.filas.map((f) => f.productId)).toEqual([enLaFactura.id]);
    expect(vista.articulosDeVentas.map((a) => a.plu)).toEqual(
      MAESTRO.map((a) => a.plu),
    );
    expect(JSON.stringify(vista.articulosDeVentas)).not.toMatch(
      /precio|costo/i,
    );
  });

  it("un vínculo a revisión se muestra para volver a decidirlo, no como vinculado", async () => {
    const p = await articuloLocal({ plu: "4101" });
    await confirmarVinculo(escenario.admin, {
      productId: p.id,
      ventasArticuloId: MAESTRO[0]!.id,
      plu: 4101,
      unidadDeVentas: "KG",
      aRevisar: "No estoy segura de que sea el mismo",
    });
    const fila = (await vistaPreviaDeVinculos({ maestro: MAESTRO })).filas.find(
      (f) => f.productId === p.id,
    )!;
    expect(fila.estado).toBe("A_REVISAR");
  });
});

/* ========================================================================== *
 * La vinculación, para todos los proveedores
 * ========================================================================== */

/**
 * **La pantalla dejó de ser la de un proveedor.**
 *
 * Arrancó mirando una factura autorizada de Los Calvos, que era lo que había
 * que poder confirmar primero. El catálogo entero no se revisa así: hacen falta
 * filtros para trabajar de a tandas, y una manera de confirmar de una los que
 * no tienen nada que decidir.
 *
 * Lo que esto cuida es la frontera: **inequívoco** sigue queriendo decir un
 * candidato único, con la unidad que coincide y el artículo habilitado. Vincular
 * de a cien no afloja esa definición; sólo evita apretar cien botones.
 */
describe("vincular para todos los proveedores", () => {
  it("filtra por proveedor sin perder la cuenta del catálogo entero", async () => {
    /*
     * Con nombres de verdad: desde el 22/12/2026 un código que coincide pero
     * con descripciones que no comparten una sola palabra va a revisión, y
     * «ARTICULO 4101» contra «Longaniza corta» no comparten nada.
     */
    const propio = await articuloLocal({
      plu: "4101",
      nombre: "LONGANIZA CORTA",
      barcode: "7790001000019",
    });
    await articuloLocal({
      plu: "4103",
      nombre: "JAMON COCIDO",
      barcode: "7790001000033",
    });
    /*
     * El segundo proveedor, a propósito: el escenario le pone el primero como
     * proveedor habitual a sus artículos, así que filtrar por ése no
     * discriminaría nada y la prueba no probaría el filtro.
     */
    const proveedor = await prisma.supplier.findUniqueOrThrow({
      where: { id: escenario.proveedorErrecaldeId },
    });
    await prisma.productAlias.create({
      data: {
        productId: propio.id,
        supplierId: proveedor.id,
        supplierCode: "LC-0001",
        alias: "LONGANIZA CORTA",
        normalized: "LONGANIZA CORTA",
      },
    });

    const filtrada = await vistaPreviaDeVinculos({
      maestro: MAESTRO,
      supplierId: proveedor.id,
    });

    const codigos = filtrada.filas.map((f) => f.codigoInterno);
    /* Entra el que ese proveedor factura… */
    expect(codigos).toContain("4101");
    /* …y no entra el que no tiene nada que ver con él. */
    expect(codigos).not.toContain("4103");

    /*
     * El resumen del filtro dice qué estoy mirando; el del catálogo, cuánto
     * falta. Sin el segundo, filtrar por un proveedor hace parecer que queda
     * un pendiente cuando quedan todos.
     */
    expect(filtrada.resumen.CANDIDATO).toBe(1);
    expect(filtrada.resumenDelCatalogo.CANDIDATO).toBe(2);
    expect(filtrada.locales).toBeLessThan(
      (await vistaPreviaDeVinculos({ maestro: MAESTRO })).locales,
    );
    expect(filtrada.proveedores.some((p) => p.id === proveedor.id)).toBe(true);
  });

  it("encuentra el candidato por el código del proveedor", async () => {
    /*
     * El proveedor factura con el EAN, que es bastante común. Es igualdad
     * exacta contra los códigos comerciales del maestro, no un parecido por
     * nombre: encuentra al candidato y después decide una persona.
     */
    const p = await articuloLocal({ plu: "SIN-NUMERO", nombre: "JAMON COCIDO" });
    const proveedor = await prisma.supplier.findFirstOrThrow();
    await prisma.productAlias.create({
      data: {
        productId: p.id,
        supplierId: proveedor.id,
        supplierCode: "7790001000033",
        alias: "JAMON",
        normalized: "JAMON",
      },
    });

    const vista = await vistaPreviaDeVinculos({ maestro: MAESTRO });
    const fila = vista.filas.find((f) => f.codigoInterno === "SIN-NUMERO")!;
    expect(fila.estado).toBe("CANDIDATO");
    expect(fila.criterio).toBe("CODIGO_PROVEEDOR");
    expect(fila.candidato?.plu).toBe(4103);
    /* Y la fila distingue los tres números en vez de llamarlos a todos PLU. */
    expect(fila.plu).toBeNull();
    expect(fila.codigosDeProveedor).toEqual([
      { proveedor: proveedor.tradeName, codigo: "7790001000033" },
    ]);
  });

  it("confirma de una tanda sólo los inequívocos, y deja una entrada de auditoría", async () => {
    const uno = await articuloLocal({
      plu: "4101",
      nombre: "LONGANIZA CORTA",
      barcode: "7790001000019",
    });
    const dos = await articuloLocal({
      plu: "4103",
      nombre: "JAMON COCIDO",
      barcode: "7790001000033",
    });
    /* Éste no es inequívoco: la unidad no coincide. */
    const dudoso = await articuloLocal({ plu: "4102", unidad: "KG" });

    const antes = await vistaPreviaDeVinculos({ maestro: MAESTRO });
    const inequivocas = antes.filas.filter((f) => f.estado === "CANDIDATO");
    expect(inequivocas.map((f) => f.codigoInterno).sort()).toEqual(["4101", "4103"]);
    expect(
      antes.filas.find((f) => f.codigoInterno === "4102")!.estado,
      "la unidad distinta no es inequívoca",
    ).toBe("A_REVISAR");

    const r = await confirmarVinculosEnBloque(escenario.admin, {
      productIds: [uno.id, dos.id, dudoso.id],
      esperado: 2,
      maestro: MAESTRO,
    });

    expect(r.vinculados).toBe(2);
    expect(r.salteados).toEqual([
      { productId: dudoso.id, motivo: "Dejó de ser inequívoco: se revisa de a uno." },
    ]);

    const vinculado = await prisma.product.findUniqueOrThrow({ where: { id: uno.id } });
    expect(vinculado.ventasVinculo).toBe("VINCULADO");
    expect(vinculado.ventasPlu).toBe(4101);
    /* El número encontró y el código confirmó: por eso queda PLU_Y_CODIGO. */
    expect(vinculado.ventasVinculoPor).toBe("PLU_Y_CODIGO");
    /* El dudoso sigue sin tocar: nadie lo decidió. */
    expect(
      (await prisma.product.findUniqueOrThrow({ where: { id: dudoso.id } })).ventasVinculo,
    ).toBe("PENDIENTE");

    /* UNA entrada, con los códigos: doscientas sueltas no dicen que fue una decisión. */
    const auditoria = await prisma.auditLog.findMany({
      where: { action: "articulo.vinculado_a_ventas" },
    });
    expect(auditoria).toHaveLength(1);
    expect(JSON.stringify(auditoria[0]!.after)).toContain('"4101"');
    expect(JSON.stringify(auditoria[0]!.after)).toContain('"4103"');
  });

  it("si la cuenta cambió entre mirar y confirmar, no escribe NADA", async () => {
    const uno = await articuloLocal({
      plu: "4101",
      nombre: "LONGANIZA CORTA",
      barcode: "7790001000019",
    });
    const dos = await articuloLocal({
      plu: "4103",
      nombre: "JAMON COCIDO",
      barcode: "7790001000033",
    });

    await expect(
      confirmarVinculosEnBloque(escenario.admin, {
        productIds: [uno.id, dos.id],
        /* La pantalla decía tres y la base tiene dos. */
        esperado: 3,
        maestro: MAESTRO,
      }),
    ).rejects.toThrow(/cuenta cambió/i);

    for (const p of [uno, dos]) {
      expect(
        (await prisma.product.findUniqueOrThrow({ where: { id: p.id } })).ventasVinculo,
      ).toBe("PENDIENTE");
    }
    expect(
      await prisma.auditLog.count({ where: { action: "articulo.vinculado_a_ventas" } }),
    ).toBe(0);
  });

  it("dos artículos de la misma tanda no pueden apuntar al mismo de Ventas", async () => {
    /*
     * Publicarían dos costos para el mismo artículo de Caja. La base no lo
     * impide —no hay unicidad en esa columna— así que lo impide la tanda, y
     * cuando lo encuentra no escribe nada.
     */
    /* Inequívoco de verdad: el número encuentra y el código lo confirma. */
    const uno = await articuloLocal({
      plu: "4101",
      nombre: "LONGANIZA CORTA",
      barcode: "7790001000019",
    });
    const dos = await articuloLocal({ plu: "4101-BIS", nombre: "LONGANIZA CORTA" });
    /*
     * Dos caminos al mismo artículo: uno lo encuentra por el PLU y el otro por
     * el código con el que lo factura su proveedor. El código de barras no
     * sirve para armar este caso —es único en Compras— y eso también dice algo:
     * el duplicado llega por los otros dos criterios.
     */
    const proveedor = await prisma.supplier.findFirstOrThrow();
    await prisma.productAlias.create({
      data: {
        productId: dos.id,
        supplierId: proveedor.id,
        supplierCode: "7790001000019",
        alias: "LONGANIZA",
        normalized: "LONGANIZA",
      },
    });

    /*
     * 22/12/2026: ahora esto se frena **antes**, en la vista previa.
     *
     * El control de unicidad cuenta, en una pasada previa, cuántas fichas
     * reclamarían cada artículo de Caja. Las dos quedan a revisión con
     * `NO_ES_UNICO`, así que ninguna llega a ser inequívoca y la tanda no
     * tiene qué vincular. El freno de adentro de la transacción sigue puesto
     * como última defensa, pero desde acá ya no se lo puede alcanzar: para
     * llegar hasta él habría que entrar por otro lado.
     */
    const vista = await vistaPreviaDeVinculos({ maestro: MAESTRO });
    for (const p of [uno, dos]) {
      const fila = vista.filas.find((f) => f.productId === p.id)!;
      expect(fila.estado, "ninguna de las dos puede ser inequívoca").toBe("A_REVISAR");
      expect(fila.conflictos).toContain("NO_ES_UNICO");
      expect(fila.reparos.join(" ")).toMatch(/dos costos para el mismo artículo/i);
    }

    const ids = vista.filas
      .filter((f) => f.estado === "CANDIDATO" && [uno.id, dos.id].includes(f.productId))
      .map((f) => f.productId);
    expect(ids, "no queda ninguna para la tanda").toEqual([]);

    for (const p of [uno, dos]) {
      expect(
        (await prisma.product.findUniqueOrThrow({ where: { id: p.id } })).ventasVinculo,
      ).toBe("PENDIENTE");
    }
  });

  it("sin el permiso no vincula ninguna tanda", async () => {
    const uno = await articuloLocal({ plu: "4101" });
    await expect(
      confirmarVinculosEnBloque(escenario.operadorDevoto, {
        productIds: [uno.id],
        esperado: 1,
        maestro: MAESTRO,
      }),
    ).rejects.toThrow(/permiso/i);
  });
});

describe("diagnóstico del maestro único (22/12/2026)", () => {
  const caja = (id: string, plu: number, unidad: "KG" | "UNIT", habilitado = true) => ({
    id,
    plu,
    descripcion: `ARTICULO ${plu}`,
    unidad,
    codigos: [],
    familiaComercial: null,
    habilitado,
  });
  const local = (
    codigo: string,
    vinculo: { id: string; plu: number } | null,
    unidadDeExistencia: "KG" | "UNIT" | null = null,
  ) => ({
    id: `p-${codigo}`,
    internalCode: codigo,
    normalizedName: `FICHA ${codigo}`,
    barcode: null,
    purchaseUnit: "KG" as const,
    active: true,
    ventasArticuloId: vinculo?.id ?? null,
    ventasVinculo: vinculo ? "VINCULADO" : "PENDIENTE",
    ventasPlu: vinculo?.plu ?? null,
    unidadDeExistencia,
  });

  it("cuenta vinculados y pendientes, y señala duplicados e incompatibles", () => {
    const maestro = [
      caja("a", 100, "KG"),
      caja("b", 200, "UNIT"),
      caja("c", 300, "KG", false),
      caja("d", 450, "KG"),
    ];
    const d = diagnosticar(
      [
        local("1", { id: "a", plu: 100 }, "KG"),
        local("2", { id: "a", plu: 100 }, "KG"), // duplicado: mismo artículo de Caja
        local("3", { id: "b", plu: 200 }, "KG"), // unidad distinta
        local("4", { id: "c", plu: 300 }), // deshabilitado en Caja
        local("5", { id: "d", plu: 400 }), // PLU cambiado en Caja
        local("6", { id: "z", plu: 999 }), // ya no está en el maestro
        local("7", null), // pendiente
      ],
      maestro,
      "EXPORTACION",
      new Date("2026-12-22T12:00:00Z"),
    );
    expect(d).toMatchObject({ activos: 7, vinculados: 6, pendientes: 1, maestro: 4 });
    expect(d.duplicados).toHaveLength(1);
    expect(d.duplicados[0]!.locales.map((l) => l.codigoInterno)).toEqual(["1", "2"]);
    const motivos = d.incompatibles.map((x) => `${x.codigoInterno}: ${x.motivo}`);
    expect(motivos).toEqual([
      expect.stringMatching(/^3: .*unidad/),
      expect.stringMatching(/^4: .*deshabilitado/),
      expect.stringMatching(/^5: El PLU cambió en Caja: 400 → 450/),
      expect.stringMatching(/^6: .*ya no está en el maestro/),
    ]);
  });
});
