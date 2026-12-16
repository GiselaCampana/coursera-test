import { execFileSync } from 'node:child_process';
import { prisma } from '@/lib/db';
import { confirmDocument, createDocument } from '@/lib/services/documents';
import type { AuthUser } from '@/lib/auth/session';
import { Decimal } from '@/lib/money';

/**
 * Lo que comparten las tres partes de la homologación del envío automático.
 *
 * **Ninguna de estas funciones manda el evento.** Arman la factura, miran la
 * bandeja y le preguntan a Ventas: el que manda es el proceso de la aplicación,
 * que corre aparte.
 */

export const HAY_SERVIDOR = Boolean(
  process.env.VENTAS_EVENTOS_URL?.trim() && process.env.VENTAS_MAESTRO_TOKEN?.trim(),
);

/** SQL contra la base de Ventas: mover un PLU es trabajo de ese lado. */
export function enVentas(sql: string): string {
  const url = process.env.VENTAS_BASE_URL;
  if (!url) throw new Error('Falta VENTAS_BASE_URL para preparar los datos de Ventas.');
  return execFileSync('psql', [url, '-tAc', sql], { encoding: 'utf8' }).trim();
}

export async function pedirAVentas(ruta: string) {
  const base = new URL(process.env.VENTAS_MAESTRO_URL!);
  const r = await fetch(`${base.origin}${ruta}`, {
    headers: {
      authorization: `Bearer ${process.env.VENTAS_MAESTRO_TOKEN}`,
      'x-dispositivo': process.env.VENTAS_MAESTRO_DISPOSITIVO!,
    },
  });
  return { estado: r.status, cuerpo: (await r.json()) as Record<string, unknown> };
}

export function dormir(ms: number) {
  return new Promise((listo) => setTimeout(listo, ms));
}

/**
 * Espera a que la bandeja de la aplicación haga lo suyo.
 *
 * Mira la fila cada medio segundo hasta que la condición se cumpla. No empuja
 * nada: si el proceso de la aplicación no está corriendo, esto se agota y la
 * prueba falla, que es exactamente lo que tiene que pasar.
 */
export async function esperarEnLaBandeja(
  publicacionId: string,
  cumple: (fila: {
    estado: string;
    intentos: number;
    respuesta: string | null;
    ultimoError: string | null;
    enviadoEn: Date | null;
    proximoIntentoEn: Date | null;
  }) => boolean,
  opciones: { segundos?: number; que?: string } = {},
) {
  const limite = Date.now() + (opciones.segundos ?? 90) * 1000;
  let ultima = await prisma.ventasCostPublication.findUniqueOrThrow({ where: { publicacionId } });
  while (Date.now() < limite) {
    if (cumple(ultima)) return ultima;
    await dormir(500);
    ultima = await prisma.ventasCostPublication.findUniqueOrThrow({ where: { publicacionId } });
  }
  throw new Error(
    `La bandeja no llegó a ${opciones.que ?? 'lo esperado'} en ${opciones.segundos ?? 90} s. ` +
      `Última: estado=${ultima.estado} intentos=${ultima.intentos} ` +
      `respuesta=${ultima.respuesta ?? '—'} error=${ultima.ultimoError ?? '—'}`,
  );
}

/*
 * El número del comprobante arranca del reloj: las tres partes corren en
 * procesos distintos y un contador que empieza siempre en el mismo número
 * choca contra el duplicado que la aplicación —bien— no deja cargar dos veces.
 */
let numero = 10_000 + (Math.floor(Date.now() / 1000) % 80_000);

/** Una ficha local, vinculada al artículo de Ventas que se le diga. */
export async function articuloLocal(opciones: {
  codigo: string;
  nombre: string;
  ventasArticuloId: string;
  ventasPlu: number;
}) {
  return prisma.product.create({
    data: {
      internalCode: opciones.codigo,
      normalizedName: opciones.nombre,
      purchaseUnit: 'KG',
      saleMode: 'AL_CORTE',
      active: true,
      targetMarginPct: '0.45',
      marginBasis: 'SOBRE_COSTO',
      cashDiscountPct: '0',
      roundingRule: 'NEAREST_100',
      ventasArticuloId: opciones.ventasArticuloId,
      ventasPlu: opciones.ventasPlu,
      ventasVinculo: 'VINCULADO',
    },
  });
}

/**
 * Confirma una factura de 10 kg al precio que se le diga.
 *
 * Confirmar **anota** el costo en la bandeja. Nada más: el envío es del proceso
 * de la aplicación.
 */
export async function facturaDe(
  admin: AuthUser,
  opciones: { productId: string; sucursalId: string; proveedorId: string; precio?: string },
) {
  const precio = opciones.precio ?? '9200';
  const borrador = await createDocument(admin, opciones.sucursalId);
  const neto = new Decimal('10').mul(precio);
  const factura = await confirmDocument(admin, {
    documentId: borrador.id,
    supplierId: opciones.proveedorId,
    docType: 'FACTURA',
    letter: 'A',
    purchaseMode: 'GENERAL',
    pointOfSale: '0004',
    number: String(numero++),
    issueDate: '2026-12-12',
    printed: {
      netTotal: neto.toFixed(2),
      ivaTotal: neto.mul('0.21').toFixed(2),
      total: neto.mul('1.21').toFixed(2),
    },
    items: [
      {
        lineNumber: 1,
        supplierCode: 'H1',
        description: 'ARTICULO DE HOMOLOGACION',
        quantity: '10',
        unit: 'KG' as const,
        unitNetPrice: precio,
        discountPct: '0',
        ivaRate: '0.21',
        productId: opciones.productId,
        matchMethod: 'MANUAL',
        clasificacion: 'MERCADERIA' as const,
        expenseKind: null,
      },
    ],
    payment: { dueDate: '2027-01-12', paymentMethod: 'TRANSFERENCIA', notes: null },
  });
  const anotada = await prisma.ventasCostPublication.findFirstOrThrow({
    where: { productId: opciones.productId },
    orderBy: { version: 'desc' },
  });
  return { documentId: factura.documentId, anotada };
}
