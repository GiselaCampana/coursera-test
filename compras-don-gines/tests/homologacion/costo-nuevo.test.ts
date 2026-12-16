import { describe, it, expect } from 'vitest';
import { prisma } from '@/lib/db';
import { comoUsuario } from '../integration/ayudas';
import { confirmDocument, createDocument } from '@/lib/services/documents';
import { firmar, sobreParaEnviar, type SobreDeVentas } from '@/lib/services/ventas/contrato';
import { Decimal } from '@/lib/money';

/**
 * **Un costo nuevo sobre el artículo que ya se vendió.**
 *
 * Continúa la corrida de `con-ventas.test.ts` y **no limpia nada**: necesita el
 * vínculo y la versión 1 que dejó aquélla. Entre las dos pasa una venta hecha
 * desde la caja de homologación, que es lo que le da sentido a esto: la venta
 * cerrada tiene que conservar el costo que congeló aunque llegue uno nuevo.
 *
 * Se corre con las mismas variables que la otra, y con la misma configuración.
 */

const HAY_SERVIDOR = Boolean(
  process.env.VENTAS_EVENTOS_URL?.trim() && process.env.VENTAS_MAESTRO_TOKEN?.trim(),
);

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

async function enviar(publicacionId: string) {
  const fila = await prisma.ventasCostPublication.findUniqueOrThrow({ where: { publicacionId } });
  const sobre = sobreParaEnviar(fila.sobre as unknown as SobreDeVentas, new Date());
  const r = await fetch(process.env.VENTAS_EVENTOS_URL!, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sobre, firma: firmar(sobre, process.env.VENTAS_SECRETO_COMPRAS!) }),
  });
  return { estado: r.status, cuerpo: (await r.json()) as { resultado: string; motivo?: string } };
}

describe.skipIf(!HAY_SERVIDOR)('un costo nuevo sobre lo ya vendido', () => {
  it('una segunda factura publica la versión 2 y Ventas la aplica al mismo artículo', async () => {
    const producto = await prisma.product.findFirstOrThrow({
      where: { ventasArticuloId: { not: null }, ventasVinculo: 'VINCULADO' },
    });
    /* El mismo administrador de la corrida anterior, con su rol de verdad. */
    const usuario = await prisma.user.findFirstOrThrow({
      where: { role: { scopeAllBranches: true } },
      include: { role: true },
    });
    const admin = comoUsuario({
      id: usuario.id,
      email: usuario.email,
      name: usuario.name,
      branchId: usuario.branchId,
      roleId: usuario.roleId,
      roleCode: usuario.role.code,
      roleName: usuario.role.name,
      permissions: usuario.role.permissions,
      scopeAllBranches: usuario.role.scopeAllBranches,
    });
    const proveedor = await prisma.supplier.findFirstOrThrow();
    const sucursal = await prisma.branch.findFirstOrThrow();

    const borrador = await createDocument(admin, sucursal.id);
    const neto = new Decimal('10').mul('10000');
    const factura = await confirmDocument(admin, {
      documentId: borrador.id,
      supplierId: proveedor.id,
      docType: 'FACTURA',
      letter: 'A',
      purchaseMode: 'GENERAL',
      pointOfSale: '0004',
      number: '90003',
      issueDate: '2026-12-12',
      printed: {
        netTotal: neto.toFixed(2),
        ivaTotal: neto.mul('0.21').toFixed(2),
        total: neto.mul('1.21').toFixed(2),
      },
      items: [
        {
          lineNumber: 1,
          supplierCode: 'Q2',
          description: 'QUESO DE MAQUINA',
          quantity: '10',
          unit: 'KG' as const,
          unitNetPrice: '10000',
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
      where: { productId: producto.id, version: 2 },
    });
    const contenido = (anotada.sobre as Record<string, unknown>).contenido as Record<
      string,
      unknown
    >;
    expect(contenido.costo, '10.000 + 21 %').toBe('12100.0000');
    expect(contenido.costo_margen).toBe('10000.0000');
    expect(contenido.articulo_id).toBe(producto.ventasArticuloId);

    const envio = await enviar(anotada.publicacionId);
    expect(envio.estado, JSON.stringify(envio.cuerpo)).toBe(200);
    expect(envio.cuerpo.resultado).toBe('APLICADA');

    const ficha = await pedirAVentas(`/api/v1/compras/costos/${producto.ventasPlu}`);
    const costos = ficha.cuerpo.costos as { version: number; costo: string }[];
    expect(costos.map((c) => c.version), 'las dos versiones, la nueva primero').toEqual([2, 1]);
    expect(costos[0]!.costo).toBe('12100.0000');
  });
});
