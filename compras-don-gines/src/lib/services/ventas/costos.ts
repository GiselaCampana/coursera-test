import 'server-only';
import { createHash } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { Decimal } from '@/lib/money';
import { ahora } from '@/lib/datetime';
import {
  CONTRATO_CATALOGO,
  canonico,
  claveDeCosto,
  sobreDeCosto,
  type CostoPublicado,
  type SobreDeVentas,
} from './contrato';

/**
 * **El costo de cada artículo, versionado, hacia Ventas y Caja.**
 *
 * Ventas es el maestro del catálogo y del precio de venta; Compras le debe el
 * costo. Este módulo arma el sobre exacto que su contrato espera y lo deja en
 * `ventas_cost_publications`, que es a la vez el registro de qué se publicó y
 * la bandeja de salida de ese envío.
 *
 * Tres reglas que no se negocian, y las tres son sobre lo que **no** se manda:
 *
 * 1. **Sin unidad coincidente no se publica.** El contrato de costo NO lleva
 *    unidad: el costo se interpreta en la unidad que el artículo tiene en el
 *    catálogo de Ventas. Acá se publica sólo cuando la unidad de la factura
 *    coincide con la del artículo; si difieren, queda pendiente. Convertir por
 *    nuestra cuenta sería publicar un costo por kilo como si fuera por unidad.
 *
 *    Y queda un acuerdo pendiente con Ventas: `purchaseUnit` es una columna de
 *    procedencia mezclada —la escriben la sincronización, el formulario de
 *    precios y el backfill, con `?? 'KG'` por omisión—, así que no se puede
 *    afirmar que sea la unidad del catálogo de Ventas. Antes de encender el
 *    envío hay que confirmar la unidad por PLU contra ese catálogo.
 * 2. **Sin PLU numérico no se publica.** El contrato pide un entero de 1 a
 *    99999 y nuestro código interno es texto.
 * 3. **No se inventa el marcaje.** `marcaje_previsto` admite nulo y viaja nulo
 *    hasta que esté acordado con Ventas si es factor o porcentaje.
 *
 * Y una decisión que cambia el número, no sólo su forma: **se publica el costo
 * NETO**, no el costo final de Compras.
 *
 * `DocumentItem.unitCost` es el costo con IVA y percepciones incluidos: para
 * una factura de $9.200/kg al 21 % vale $11.132. Ventas calcula la ganancia
 * bruta como «venta **neta** − costo de lo vendido» y congela el costo vigente
 * en cada renglón vendido. Publicar el costo con IVA contra una venta neta
 * inflaría el costo un 21 % y mostraría un margen que no existe, en la ficha
 * del artículo y en el informe de decisiones.
 *
 * Así que se publica `netAmount ÷ cantidad`: el neto del renglón después de la
 * bonificación, sin IVA ni percepciones. Queda **pendiente de acordar** si las
 * percepciones —que no son recuperables como el IVA— tienen que sumarse, y qué
 * pasa si Don Ginés deja de ser responsable inscripto: ahí el IVA dejaría de
 * ser recuperable y el costo correcto sería otro.
 *
 * El sobre se guarda **sin firma**. La firma se calcula al enviar, sobre el
 * sobre guardado: es determinista, así que el reintento firma lo mismo, y de
 * paso encolar no necesita el secreto.
 */

export type MotivoPendiente =
  | 'PLU_NO_NUMERICO'
  | 'UNIDAD_DISTINTA_A_LA_DEL_ARTICULO'
  | 'COSTO_NO_POSITIVO'
  | 'SIN_FECHA_DE_VIGENCIA'
  | 'YA_PUBLICADO';

export interface CostoPendienteDePublicar {
  productId: string;
  plu: string | null;
  descripcion: string;
  motivo: MotivoPendiente;
}

export interface ResultadoDePublicacion {
  publicados: { productId: string; plu: number; version: number; costo: string }[];
  pendientes: CostoPendienteDePublicar[];
}

/** ¿Se anota lo que habría que publicar? Encendido por omisión: no envía nada. */
export function seAnotanCostosParaVentas(): boolean {
  return (process.env.VENTAS_PUBLICACION_COSTOS ?? '1').trim() !== '0';
}

/**
 * ¿Se envía de verdad?
 *
 * Apagado hasta que exista el receptor. Hoy Ventas **no tiene ruta pública ni
 * conexión real** —lo dice su propio código— así que encenderlo no tendría a
 * dónde mandar. Hacen falta las cuatro variables, y la última se pone recién
 * después de verificar el receptor.
 */
export function seEnviaAVentas(): boolean {
  return (
    Boolean(process.env.VENTAS_EVENTOS_URL?.trim()) &&
    Boolean(process.env.VENTAS_SECRETO_COMPRAS?.trim()) &&
    Boolean(process.env.VENTAS_AMBIENTE?.trim()) &&
    (process.env.VENTAS_CONTRATO_VERIFICADO ?? '').trim() === '1'
  );
}

function ambienteDeVentas(): string {
  return (process.env.VENTAS_AMBIENTE ?? 'pruebas').trim().toLowerCase();
}

/** El contrato pide un entero de 1 a 99999; el código interno es texto. */
export function pluNumerico(codigoInterno: string | null | undefined): number | null {
  if (!codigoInterno) return null;
  const limpio = codigoInterno.trim();
  if (!/^\d{1,5}$/.test(limpio)) return null;
  const n = Number(limpio);
  return n >= 1 && n <= 99999 ? n : null;
}

/** `Importe4`: hasta catorce enteros y cuatro decimales, sin signo. */
export function importeDelContrato(valor: Decimal): string | null {
  if (!valor.isFinite() || valor.lte(0)) return null;
  const texto = valor.toDecimalPlaces(4).toFixed(4);
  return /^\d{1,14}(\.\d{1,4})?$/.test(texto) ? texto : null;
}

interface RenglonACostear {
  productId: string;
  plu: string | null;
  descripcion: string;
  unidadDeLaFactura: string;
  unidadDelArticulo: string | null;
  costoUnitario: Decimal;
  vigenteDesde: Date | null;
}

/**
 * Escribe la publicación de un costo, o dice por qué no se puede.
 *
 * La versión se asigna acá, por artículo: la siguiente a la última publicada.
 * La clave del sobre sale de (artículo, versión) y es determinista, así que un
 * reintento lleva la misma clave y Ventas contesta `YA_RECIBIDA`.
 */
async function publicarUno(
  tx: Prisma.TransactionClient,
  r: RenglonACostear,
  origen: 'COMPRA' | 'CARGA_INICIAL',
  documentId: string | null,
  emitidoEn: Date,
): Promise<
  | { ok: true; productId: string; plu: number; version: number; costo: string }
  | { ok: false; pendiente: CostoPendienteDePublicar }
> {
  const pendiente = (motivo: MotivoPendiente) => ({
    ok: false as const,
    pendiente: { productId: r.productId, plu: r.plu, descripcion: r.descripcion, motivo },
  });

  const plu = pluNumerico(r.plu);
  if (plu === null) return pendiente('PLU_NO_NUMERICO');
  if (r.unidadDelArticulo === null || r.unidadDelArticulo !== r.unidadDeLaFactura) {
    return pendiente('UNIDAD_DISTINTA_A_LA_DEL_ARTICULO');
  }
  const costo = importeDelContrato(r.costoUnitario);
  if (costo === null) return pendiente('COSTO_NO_POSITIVO');
  if (!r.vigenteDesde) return pendiente('SIN_FECHA_DE_VIGENCIA');

  /* Reconfirmar una factura no publica otra versión del mismo costo. */
  if (documentId) {
    const previa = await tx.ventasCostPublication.findFirst({
      where: { documentId, productId: r.productId },
      select: { id: true },
    });
    if (previa) return pendiente('YA_PUBLICADO');
  }

  const ultima = await tx.ventasCostPublication.findFirst({
    where: { productId: r.productId },
    orderBy: { version: 'desc' },
    select: { version: true },
  });
  const version = (ultima?.version ?? 0) + 1;

  const contenido: CostoPublicado = {
    plu,
    version,
    costo,
    /* Sin acordar si es factor o porcentaje. El contrato admite el nulo. */
    marcaje_previsto: null,
    vigente_desde: r.vigenteDesde.toISOString(),
  };
  const clave = claveDeCosto(r.productId, version);
  const sobre: SobreDeVentas = sobreDeCosto(contenido, {
    ambiente: ambienteDeVentas(),
    /* Fuera de producción, todo lo que mandamos es sintético. */
    sintetico: ambienteDeVentas() !== 'produccion',
    clave,
    emitidoEn,
  });

  await tx.ventasCostPublication.create({
    data: {
      productId: r.productId,
      plu,
      version,
      costo,
      marcajePrevisto: null,
      vigenteDesde: r.vigenteDesde,
      publicacionId: clave,
      origen,
      documentId,
      sobre: sobre as unknown as Prisma.InputJsonValue,
      sobreHash: createHash('sha256').update(canonico(sobre)).digest('hex'),
      estado: 'PENDIENTE',
    },
  });

  return { ok: true, productId: r.productId, plu, version, costo };
}

/**
 * Anota el costo de cada artículo de una factura confirmada.
 *
 * Se llama dentro de la transacción que confirma, así que lee los renglones
 * definitivos. No habla con la red: encolar y enviar son dos actos distintos, y
 * una transacción abierta esperando a otro sistema es cómo se bloquea una base.
 */
export async function anotarCostosDeFactura(
  tx: Prisma.TransactionClient,
  documentId: string,
): Promise<ResultadoDePublicacion> {
  const vacio: ResultadoDePublicacion = { publicados: [], pendientes: [] };
  if (!seAnotanCostosParaVentas()) return vacio;

  const doc = await tx.document.findUnique({
    where: { id: documentId },
    select: {
      id: true,
      docType: true,
      issueDate: true,
      items: {
        orderBy: { lineNumber: 'asc' },
        select: {
          productId: true,
          description: true,
          unit: true,
          quantity: true,
          netAmount: true,
          expenseKind: true,
          product: { select: { internalCode: true, purchaseUnit: true } },
        },
      },
    },
  });
  /* Sólo una factura fija un costo. Un remito no trae importes. */
  if (!doc || doc.docType !== 'FACTURA') return vacio;

  const emitidoEn = ahora();
  const resultado: ResultadoDePublicacion = { publicados: [], pendientes: [] };

  for (const it of doc.items) {
    /* Un gasto se paga, no se costea como mercadería. */
    if (it.expenseKind || !it.productId || !it.product) continue;
    if (new Decimal(it.quantity.toString()).lte(0)) continue;

    const r = await publicarUno(
      tx,
      {
        productId: it.productId,
        plu: it.product.internalCode,
        descripcion: it.description,
        unidadDeLaFactura: it.unit,
        unidadDelArticulo: it.product.purchaseUnit,
        /* El neto del renglón por unidad: sin IVA ni percepciones. */
        costoUnitario: new Decimal(it.netAmount.toString()).div(
          new Decimal(it.quantity.toString()),
        ),
        vigenteDesde: doc.issueDate,
      },
      'COMPRA',
      doc.id,
      emitidoEn,
    );
    if (r.ok) resultado.publicados.push(r);
    else resultado.pendientes.push(r.pendiente);
  }

  return resultado;
}

export interface FilaDeCargaInicial {
  productId: string;
  plu: string | null;
  descripcion: string;
  costo: string;
  unidad: string;
  unidadDelArticulo: string;
  fecha: string;
  comprobante: string | null;
  /**
   * De dónde salió el número, que es lo que hay que revisar antes de mandarlo.
   *
   * `NETO_DEL_RENGLON`: el neto del renglón de su factura dividido la cantidad.
   * Es el costo neto exacto, con la bonificación ya descontada.
   *
   * `PRECIO_NETO_IMPRESO`: el precio unitario impreso que guardó el historial,
   * porque su comprobante ya no está o el renglón no se puede ubicar. **No
   * refleja bonificaciones**, así que puede ser mayor que el costo real.
   */
  baseDelCosto: 'NETO_DEL_RENGLON' | 'PRECIO_NETO_IMPRESO';
  /** Null si se puede publicar; el motivo si no. */
  pendientePor: MotivoPendiente | null;
}

/**
 * **Qué se mandaría en la carga inicial, antes de mandar nada.**
 *
 * El último costo vigente de cada artículo, con su fecha de corte y el
 * comprobante del que salió, más los casos sin correspondencia y su motivo.
 * Es de sólo lectura a propósito: la carga inicial se mira antes de hacerla.
 */
export async function vistaPreviaDeCargaInicial(opciones: { hasta?: Date } = {}) {
  const corte = opciones.hasta ?? ahora();

  const ultimos = await prisma.costHistory.findMany({
    where: { date: { lte: corte }, kind: 'COMPRA' },
    orderBy: [{ productId: 'asc' }, { date: 'desc' }, { id: 'desc' }],
    select: {
      productId: true,
      date: true,
      documentId: true,
      unitNetPrice: true,
      document: { select: { fullNumber: true } },
      product: { select: { internalCode: true, normalizedName: true, purchaseUnit: true } },
    },
  });

  /*
   * El neto exacto de cada renglón, cuando su comprobante todavía está.
   *
   * `CostHistory` guarda el precio unitario impreso y el costo con impuestos,
   * y ninguno de los dos es el costo neto después de la bonificación. Ese
   * número vive en el renglón, así que se busca ahí; donde no esté, la fila lo
   * dice y queda para revisar antes de mandarla.
   */
  const pares = ultimos
    .filter((c) => c.documentId)
    .map((c) => ({ documentId: c.documentId!, productId: c.productId }));
  const renglones = pares.length
    ? await prisma.documentItem.findMany({
        where: { OR: pares },
        select: { documentId: true, productId: true, netAmount: true, quantity: true },
      })
    : [];
  const netoDelRenglon = new Map<string, Decimal>();
  for (const r of renglones) {
    if (!r.productId) continue;
    const cantidad = new Decimal(r.quantity.toString());
    if (cantidad.lte(0)) continue;
    netoDelRenglon.set(
      `${r.documentId}|${r.productId}`,
      new Decimal(r.netAmount.toString()).div(cantidad),
    );
  }

  const yaPublicados = new Set(
    (await prisma.ventasCostPublication.findMany({ select: { productId: true } })).map(
      (p) => p.productId,
    ),
  );

  const vistos = new Set<string>();
  const filas: FilaDeCargaInicial[] = [];

  for (const c of ultimos) {
    if (vistos.has(c.productId)) continue;
    vistos.add(c.productId);

    const unidad = c.product.purchaseUnit;
    const exacto = c.documentId ? netoDelRenglon.get(`${c.documentId}|${c.productId}`) : undefined;
    const costo = exacto ?? new Decimal(c.unitNetPrice.toString());
    const baseDelCosto = exacto ? 'NETO_DEL_RENGLON' : 'PRECIO_NETO_IMPRESO';
    let pendientePor: MotivoPendiente | null = null;
    if (yaPublicados.has(c.productId)) pendientePor = 'YA_PUBLICADO';
    else if (pluNumerico(c.product.internalCode) === null) pendientePor = 'PLU_NO_NUMERICO';
    else if (importeDelContrato(costo) === null) pendientePor = 'COSTO_NO_POSITIVO';

    filas.push({
      productId: c.productId,
      plu: c.product.internalCode,
      descripcion: c.product.normalizedName,
      costo: costo.toDecimalPlaces(4).toFixed(4),
      unidad,
      unidadDelArticulo: unidad,
      fecha: c.date.toISOString(),
      comprobante: c.document?.fullNumber ?? null,
      baseDelCosto,
      pendientePor,
    });
  }

  return {
    corte: corte.toISOString(),
    publicables: filas.filter((f) => f.pendientePor === null).length,
    pendientes: filas.filter((f) => f.pendientePor !== null).length,
    filas,
  };
}

/**
 * Anota la carga inicial: un costo por artículo, con su vigencia vieja.
 *
 * `emitidoEn` es **hoy**, no la fecha del costo: Ventas rechaza con
 * `ANTERIOR_AL_PUNTO_DE_CORTE` todo lo emitido antes del punto de corte de la
 * conexión. La fecha vieja viaja donde corresponde, en `vigente_desde`, que es
 * lo que hace que el costo rija desde entonces en su historial.
 */
export async function anotarCargaInicial(opciones: { hasta?: Date } = {}) {
  const vista = await vistaPreviaDeCargaInicial(opciones);
  const emitidoEn = ahora();
  const resultado: ResultadoDePublicacion = { publicados: [], pendientes: [] };

  for (const f of vista.filas) {
    if (f.pendientePor !== null) {
      resultado.pendientes.push({
        productId: f.productId,
        plu: f.plu,
        descripcion: f.descripcion,
        motivo: f.pendientePor,
      });
      continue;
    }
    const r = await prisma.$transaction((tx) =>
      publicarUno(
        tx,
        {
          productId: f.productId,
          plu: f.plu,
          descripcion: f.descripcion,
          unidadDeLaFactura: f.unidad,
          unidadDelArticulo: f.unidadDelArticulo,
          costoUnitario: new Decimal(f.costo),
          vigenteDesde: new Date(f.fecha),
        },
        'CARGA_INICIAL',
        null,
        emitidoEn,
      ),
    );
    if (r.ok) resultado.publicados.push(r);
    else resultado.pendientes.push(r.pendiente);
  }

  return { corte: vista.corte, ...resultado };
}

/** Lo que está esperando salir, para mirarlo antes de encender el envío. */
export async function bandejaDeCostos() {
  const filas = await prisma.ventasCostPublication.findMany({
    orderBy: [{ createdAt: 'desc' }],
    take: 200,
    select: {
      id: true,
      plu: true,
      version: true,
      costo: true,
      vigenteDesde: true,
      origen: true,
      estado: true,
      respuesta: true,
      publicacionId: true,
      createdAt: true,
      product: { select: { normalizedName: true } },
    },
  });
  return {
    contrato: `${CONTRATO_CATALOGO.nombre} v${CONTRATO_CATALOGO.version}`,
    envioEncendido: seEnviaAVentas(),
    filas: filas.map((f) => ({
      id: f.id,
      plu: f.plu,
      articulo: f.product.normalizedName,
      version: f.version,
      costo: f.costo.toFixed(4),
      vigenteDesde: f.vigenteDesde.toISOString(),
      origen: f.origen,
      estado: f.estado,
      respuesta: f.respuesta,
      clave: f.publicacionId,
      anotadoEn: f.createdAt.toISOString(),
    })),
  };
}
