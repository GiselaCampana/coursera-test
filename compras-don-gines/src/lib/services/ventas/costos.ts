import 'server-only';
import { createHash } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import { z } from 'zod';
import { prisma } from '@/lib/db';
import { Decimal } from '@/lib/money';
import { ahora, medianocheArgentina } from '@/lib/datetime';
import {
  CONTRATO_CATALOGO,
  admiteArticuloEstable,
  admiteCostoParaMargen,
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
 *    99999 y nuestro código interno es texto. Y el PLU que viaja es el del
 *    artículo **vinculado**, no el código interno de acá.
 *
 *    El que identifica al destino, igual, no es el PLU: es el identificador
 *    estable del maestro, que viaja en `articulo_id` con la extensión del
 *    contrato. El PLU es un número de catálogo —se cambia, se reasigna— y un
 *    costo que viaje sólo con él llega al artículo que hoy tenga ese número.
 * 3. **No se inventa el marcaje.** `marcaje_previsto` admite nulo y viaja nulo
 *    hasta que esté acordado con Ventas si es factor o porcentaje.
 *
 * **Qué número viaja: el costo comercial.**
 *
 * El costo comercial es el que mira un propietario para decidir un precio:
 * neto después de bonificaciones, **más IVA y más las percepciones
 * atribuibles**. Para una factura de $9.200/kg al 21 %, son $11.132/kg. Es
 * `DocumentItem.unitCost`, el costo que el dominio de costeo ya arma con la
 * política vigente, y es el que va en `contenido.costo`.
 *
 * **Y por qué guardamos además el neto.**
 *
 * Ese mismo campo `costo` es el que Ventas congela en cada renglón vendido y
 * con el que calcula «ganancia bruta = venta **neta** − costo de lo vendido».
 * Contra una venta neta, el costo comercial no es el término correcto de esa
 * resta: el margen saldría más chico del que es. Son dos usos distintos del
 * mismo número, y el contrato tiene un solo campo.
 *
 * Mientras ese campo sea uno solo, esta aplicación guarda los dos —`costo` y
 * `costoNeto`— en `ventas_cost_publications`, publica el comercial, que es el
 * que pidió la ficha de propietarios, y **el envío queda apagado hasta que
 * Ventas pueda recibir los dos por separado**. Lo que hay que acordar con
 * Ventas está en el documento de la entrega; esta aplicación ya tiene los dos
 * valores calculados para el día que el contrato los admita.
 *
 * El sobre se guarda **sin firma**. La firma se calcula al enviar, sobre el
 * sobre guardado: es determinista, así que el reintento firma lo mismo, y de
 * paso encolar no necesita el secreto.
 */

export type MotivoPendiente =
  /** No está vinculado al maestro de Ventas: no hay a quién publicarle. */
  | 'SIN_VINCULO_CON_VENTAS'
  /** El vínculo está en revisión —identidad o unidad— y no se publica. */
  | 'VINCULO_EN_REVISION'
  | 'PLU_NO_NUMERICO'
  | 'UNIDAD_DISTINTA_A_LA_DEL_ARTICULO'
  | 'COSTO_NO_POSITIVO'
  | 'SIN_FECHA_DE_VIGENCIA'
  /**
   * El identificador del maestro no tiene la forma que exige el contrato.
   *
   * Ventas lo valida como UUID y rechaza el costo **entero** si no lo es, con
   * «el costo no cumple el contrato», que no dice cuál era el problema. Mejor
   * no mandarlo y decirlo acá: mandarlo sin el identificador sería volver a
   * publicar por PLU, que es justo lo que se está dejando de hacer.
   */
  | 'ARTICULO_SIN_IDENTIFICADOR_VALIDO'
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
 * **El único artículo habilitado a salir.**
 *
 * El pase empieza con un artículo y nada más: uno que Gisela o Mathías
 * eligieron, por su identificador estable de Ventas. Todo lo demás se anota en
 * la bandeja y **se queda pendiente**, sin salir y sin quedar en revisión: no
 * es un error, es que todavía no está habilitado.
 *
 * Es una lista de uno a propósito. Ampliarla es otra aprobación, y que sea una
 * variable —y no una lista en el código— hace que ampliarla no sea un
 * despliegue con cambios adentro.
 *
 * Sin este identificador **no se manda nada**: un pase de un solo artículo que
 * se queda sin el artículo no es un pase a todo, es un pase a nada.
 */
export function articuloHabilitadoParaVentas(): string | null {
  const valor = process.env.VENTAS_ARTICULO_HABILITADO?.trim();
  return valor ? valor : null;
}

/** Configuración explícita del pase. Sin corte válido el envío completo queda apagado. */
export function envioDeFacturasCompletas(): boolean {
  return process.env.VENTAS_FACTURAS_COMPLETAS?.trim() === '1';
}

export function corteDeFacturasParaVentas(): Date | null {
  const valor = process.env.VENTAS_FACTURAS_DESDE?.trim() ?? '';
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z$/.test(valor)) return null;
  const corte = new Date(valor);
  const canonico = valor.length === 20 ? valor.replace('Z', '.000Z') : valor;
  return Number.isFinite(corte.getTime()) && corte.toISOString() === canonico ? corte : null;
}

const BorradorRealPrevio = z.object({
  id: z.string().regex(/^[a-z0-9]{20,36}$/i),
  cuit: z.string().regex(/^\d{11}$/),
  puntoDeVenta: z.string().regex(/^\d{1,5}$/),
  numero: z.string().regex(/^\d{1,8}$/),
  fecha: z.iso.date(),
  total: z.string().regex(/^\d+\.\d{2}$/),
}).strict();

/** La excepción identifica un solo borrador real anterior al pase y su comprobante de origen. */
export function documentosHabilitadosParaCostos(): Prisma.DocumentWhereInput {
  const nuevos: Prisma.DocumentWhereInput = { ventasCostosExcluidos: false };
  const valor = process.env.VENTAS_BORRADOR_REAL_PREVIO?.trim();
  if (!envioDeFacturasCompletas() || !valor) return nuevos;

  let json: unknown;
  try {
    json = JSON.parse(valor);
  } catch {
    return nuevos;
  }
  const resultado = BorradorRealPrevio.safeParse(json);
  if (!resultado.success) return nuevos;

  const { id, cuit, puntoDeVenta, numero, fecha, total } = resultado.data;
  const cuitImpreso = `${cuit.slice(0, 2)}-${cuit.slice(2, 10)}-${cuit.slice(10)}`;
  const punto = String(Number(puntoDeVenta));
  const folio = String(Number(numero));
  const dia = new Date(fecha + 'T00:00:00.000Z');
  return {
    OR: [
      nuevos,
      {
        id,
        docType: 'FACTURA',
        pointOfSale: { in: [punto, punto.padStart(4, '0'), punto.padStart(5, '0')] },
        number: { in: [folio, folio.padStart(8, '0')] },
        issueDate: { gte: dia, lt: new Date(dia.getTime() + 86_400_000) },
        total,
        supplier: { is: { cuit: { in: [cuit, cuitImpreso] } } },
      },
    ],
  };
}

/**
 * ¿Se envía de verdad?
 *
 * Apagado hasta que exista el receptor y hasta que haya un artículo habilitado.
 * Hacen falta las cuatro variables de destino —la última se pone recién después
 * de verificar el receptor— y el identificador del artículo del pase.
 */
export function seEnviaAVentas(): boolean {
  return (
    Boolean(process.env.VENTAS_EVENTOS_URL?.trim()) &&
    Boolean(process.env.VENTAS_SECRETO_COMPRAS?.trim()) &&
    Boolean(process.env.VENTAS_AMBIENTE?.trim()) &&
    (process.env.VENTAS_CONTRATO_VERIFICADO ?? '').trim() === '1' &&
    (envioDeFacturasCompletas()
      ? corteDeFacturasParaVentas() !== null && admiteArticuloEstable()
      : ambienteDeVentas() !== 'produccion' && articuloHabilitadoParaVentas() !== null)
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
  /** El identificador estable del artículo en Ventas, si está vinculado. */
  ventasArticuloId: string | null;
  /** El PLU del artículo de Ventas, resuelto desde el vínculo. */
  ventasPlu: number | null;
  estadoDelVinculo: string;
  plu: string | null;
  descripcion: string;
  unidadDeLaFactura: string;
  unidadDelArticulo: string | null;
  /** El que viaja: neto con bonificaciones, IVA y percepciones atribuibles. */
  costoComercial: Decimal;
  /** El mismo renglón sin IVA ni percepciones. Se guarda, no se publica. */
  costoNeto: Decimal | null;
  vigenteDesde: Date | null;
  comprobante?: CostoPublicado['comprobante'];
  renglon?: number;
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

  /*
   * El PLU sale del artículo VINCULADO, no del código interno de Compras.
   *
   * El contrato publica por PLU, pero el que manda es el maestro de Ventas: su
   * número puede no ser el mismo que el código interno de esta aplicación, y
   * publicar con el nuestro le pondría el costo a otro artículo.
   */
  if (!r.ventasArticuloId) return pendiente('SIN_VINCULO_CON_VENTAS');
  if (r.estadoDelVinculo !== 'VINCULADO') return pendiente('VINCULO_EN_REVISION');
  const plu = r.ventasPlu ?? pluNumerico(r.plu);
  if (plu === null) return pendiente('PLU_NO_NUMERICO');
  if (r.unidadDelArticulo === null || r.unidadDelArticulo !== r.unidadDeLaFactura) {
    return pendiente('UNIDAD_DISTINTA_A_LA_DEL_ARTICULO');
  }
  const costo = importeDelContrato(r.costoComercial);
  if (costo === null) return pendiente('COSTO_NO_POSITIVO');
  const costoNeto = r.costoNeto === null ? null : importeDelContrato(r.costoNeto);
  if (!r.vigenteDesde) return pendiente('SIN_FECHA_DE_VIGENCIA');
  if (admiteArticuloEstable() && !/^[0-9a-f-]{36}$/i.test(r.ventasArticuloId)) {
    return pendiente('ARTICULO_SIN_IDENTIFICADOR_VALIDO');
  }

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
    /*
     * El instante en que empezó el día de la factura **en Buenos Aires**.
     *
     * Acá la fecha de emisión es la medianoche UTC de su día; mandada así, la
     * ficha de propietarios —que muestra en hora argentina— la corría al día
     * anterior: «vigente desde 11/12» para una factura del 12/12. Y el costo
     * regía desde las 21:00 del día anterior, que tampoco era cierto.
     */
    vigente_desde: medianocheArgentina(r.vigenteDesde).toISOString(),
    /*
     * Los dos campos de la extensión viajan sólo cuando el contrato los admite:
     * v1 es `.strict()` y rechazaría el costo entero por un campo de más.
     */
    ...(admiteCostoParaMargen() && costoNeto !== null ? { costo_margen: costoNeto } : {}),
    ...(admiteArticuloEstable() ? { articulo_id: r.ventasArticuloId } : {}),
    ...(envioDeFacturasCompletas() && r.comprobante ? { comprobante: r.comprobante } : {}),
    ...(envioDeFacturasCompletas() && r.renglon ? { renglon: r.renglon } : {}),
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
      costoNeto,
      ventasArticuloId: r.ventasArticuloId,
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

  const doc = await tx.document.findFirst({
    where: { id: documentId, ...documentosHabilitadosParaCostos() },
    select: {
      id: true,
      docType: true,
      issueDate: true,
      pointOfSale: true,
      number: true,
      supplier: { select: { tradeName: true } },
      items: {
        orderBy: { lineNumber: 'asc' },
        select: {
          lineNumber: true,
          productId: true,
          description: true,
          unit: true,
          quantity: true,
          netAmount: true,
          unitCost: true,
          expenseKind: true,
          product: {
            select: {
              internalCode: true,
              purchaseUnit: true,
              ventasArticuloId: true,
              ventasPlu: true,
              ventasVinculo: true,
            },
          },
        },
      },
    },
  });
  /* Sólo una factura fija un costo. Un remito no trae importes. */
  if (!doc || doc.docType !== 'FACTURA') return vacio;
  const proveedor = doc.supplier?.tradeName.trim().slice(0, 120);
  const numero = [doc.pointOfSale, doc.number].filter(Boolean).join('-').trim().slice(0, 40);
  const comprobante =
    proveedor && numero && doc.issueDate
      ? { proveedor, tipo: 'FACTURA', numero, fecha: doc.issueDate.toISOString().slice(0, 10) }
      : undefined;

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
        ventasArticuloId: it.product.ventasArticuloId,
        ventasPlu: it.product.ventasPlu,
        estadoDelVinculo: it.product.ventasVinculo,
        plu: it.product.internalCode,
        descripcion: it.description,
        unidadDeLaFactura: it.unit,
        unidadDelArticulo: it.product.purchaseUnit,
        /* El costo comercial: lo que mira un propietario para poner precio. */
        costoComercial: new Decimal(it.unitCost.toString()),
        /* El mismo renglón sin impuestos, para el día que el contrato lo admita. */
        costoNeto: new Decimal(it.netAmount.toString()).div(new Decimal(it.quantity.toString())),
        vigenteDesde: doc.issueDate,
        comprobante,
        renglon: it.lineNumber >= 1 && it.lineNumber <= 9999 ? it.lineNumber : undefined,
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
  /** El costo comercial: con bonificaciones, IVA y percepciones atribuibles. */
  costo: string;
  /** El mismo costo sin impuestos, cuando su renglón todavía existe. */
  costoNeto: string | null;
  unidad: string;
  unidadDelArticulo: string;
  /** El artículo de Ventas al que iría, resuelto desde el vínculo. */
  ventasArticuloId: string | null;
  ventasPlu: number | null;
  fecha: string;
  comprobante: string | null;
  /**
   * De dónde salió el número, que es lo que hay que revisar antes de mandarlo.
   *
   * `COSTO_DEL_HISTORIAL`: el costo comercial que guardó el historial de
   * costos cuando se confirmó aquella factura. Es el mismo criterio que una
   * compra nueva.
   *
   * Siempre es ése: el historial lo guarda en todas sus filas. Lo que puede
   * faltar es el **neto** de al lado, cuando el renglón de su comprobante ya no
   * se puede ubicar; entonces `costoNeto` viene nulo y se dice acá.
   */
  baseDelCosto: 'COSTO_DEL_HISTORIAL';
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
      unitCost: true,
      document: { select: { fullNumber: true } },
      product: {
        select: {
          internalCode: true,
          normalizedName: true,
          purchaseUnit: true,
          ventasArticuloId: true,
          ventasPlu: true,
          ventasVinculo: true,
        },
      },
    },
  });

  /*
   * El neto exacto de cada renglón, cuando su comprobante todavía está.
   *
   * El costo comercial sale del historial, que lo guarda en todas sus filas.
   * El neto de al lado no: ése vive en el renglón, así que se busca ahí, y
   * donde no esté la fila lo dice en vez de inventarlo.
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
    const neto = c.documentId ? netoDelRenglon.get(`${c.documentId}|${c.productId}`) : undefined;
    const costo = new Decimal(c.unitCost.toString());
    let pendientePor: MotivoPendiente | null = null;
    if (yaPublicados.has(c.productId)) pendientePor = 'YA_PUBLICADO';
    else if (!c.product.ventasArticuloId) pendientePor = 'SIN_VINCULO_CON_VENTAS';
    else if (c.product.ventasVinculo !== 'VINCULADO') pendientePor = 'VINCULO_EN_REVISION';
    else if ((c.product.ventasPlu ?? pluNumerico(c.product.internalCode)) === null)
      pendientePor = 'PLU_NO_NUMERICO';
    else if (importeDelContrato(costo) === null) pendientePor = 'COSTO_NO_POSITIVO';

    filas.push({
      productId: c.productId,
      plu: c.product.internalCode,
      descripcion: c.product.normalizedName,
      costo: costo.toDecimalPlaces(4).toFixed(4),
      costoNeto: neto ? neto.toDecimalPlaces(4).toFixed(4) : null,
      unidad,
      unidadDelArticulo: unidad,
      ventasArticuloId: c.product.ventasArticuloId,
      ventasPlu: c.product.ventasPlu,
      fecha: c.date.toISOString(),
      comprobante: c.document?.fullNumber ?? null,
      baseDelCosto: 'COSTO_DEL_HISTORIAL',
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
          ventasArticuloId: f.ventasArticuloId,
          ventasPlu: f.ventasPlu,
          estadoDelVinculo: 'VINCULADO',
          costoComercial: new Decimal(f.costo),
          costoNeto: f.costoNeto === null ? null : new Decimal(f.costoNeto),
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
      intentos: true,
      proximoIntentoEn: true,
      ultimoError: true,
      lastTriedAt: true,
      enviadoEn: true,
      ventasArticuloId: true,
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
      articuloDeVentas: f.ventasArticuloId,
      version: f.version,
      costo: f.costo.toFixed(4),
      vigenteDesde: f.vigenteDesde.toISOString(),
      origen: f.origen,
      estado: f.estado,
      respuesta: f.respuesta,
      clave: f.publicacionId,
      anotadoEn: f.createdAt.toISOString(),
      /* El registro del envío: cuántas veces se intentó y cómo terminó. */
      intentos: f.intentos,
      ultimoIntentoEn: f.lastTriedAt?.toISOString() ?? null,
      proximoIntentoEn: f.proximoIntentoEn?.toISOString() ?? null,
      ultimoError: f.ultimoError,
      enviadoEn: f.enviadoEn?.toISOString() ?? null,
    })),
  };
}
