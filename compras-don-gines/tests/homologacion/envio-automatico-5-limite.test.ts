import { describe, it, expect, beforeAll } from 'vitest';
import { prisma } from '@/lib/db';
import { comoUsuario } from '../integration/ayudas';
import type { AuthUser } from '@/lib/auth/session';
import {
  articuloLocal,
  dormir,
  enVentas,
  facturaDe,
  HAY_SERVIDOR,
  pedirAVentas,
} from './ayudas-envio';

/**
 * **Conexión directa, caso 5: el límite de pedidos.**
 *
 * Se corre con Ventas levantado con un límite chico (`COMPRAS_EVENTOS_RAFAGA=2`)
 * y la aplicación de Compras con el secreto correcto. Cuatro facturas seguidas
 * hacen que una misma pasada de la bandeja se pase del límite.
 *
 * Lo que tiene que pasar: lo que sobra **vuelve a la cola**, no a revisión, y
 * sale en la pasada siguiente. Un costo bueno no puede terminar a la vista de
 * una persona por haber llegado apurado.
 *
 * Y de paso, lo que quedó del caso anterior: una fila en revisión por la firma
 * **sigue en revisión** cuando el secreto se arregla. No se reintenta sola, y
 * hoy tampoco hay forma de devolverla a la cola: está anotado como lo que falta.
 */

let admin: AuthUser;

describe.skipIf(!HAY_SERVIDOR)('conexión directa · límite de pedidos', () => {
  beforeAll(async () => {
    const usuario = await prisma.user.findFirstOrThrow({
      where: { role: { scopeAllBranches: true } },
      include: { role: true },
    });
    admin = comoUsuario({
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
  });

  it('lo que se pasa del límite vuelve a la cola y sale después', async () => {
    const idDelPategras = enVentas(
      `SELECT id FROM productos WHERE descripcion LIKE 'Queso pategrás%' LIMIT 1`,
    );
    const local = await articuloLocal({
      codigo: '8105',
      nombre: 'QUESO PATEGRAS',
      ventasArticuloId: idDelPategras,
      ventasPlu: 105,
    });
    const sucursal = await prisma.branch.findFirstOrThrow();
    const proveedor = await prisma.supplier.findFirstOrThrow();

    /* Cuatro facturas del mismo artículo: cuatro costos para una sola pasada. */
    const claves: string[] = [];
    for (const precio of ['7000', '7100', '7200', '7300']) {
      const { anotada } = await facturaDe(admin, {
        productId: local.id,
        sucursalId: sucursal.id,
        proveedorId: proveedor.id,
        precio,
      });
      claves.push(anotada.publicacionId);
    }
    expect(claves).toHaveLength(4);

    /*
     * Se mira seguido para alcanzar a ver el estado intermedio: lo demorado
     * vuelve a la cola con su motivo, y después sale.
     */
    let vistaDemora: { intentos: number; ultimoError: string | null } | null = null;
    const limite = Date.now() + 120_000;
    let todas = await prisma.ventasCostPublication.findMany({ where: { publicacionId: { in: claves } } });
    while (Date.now() < limite && todas.some((f) => f.estado !== 'ENVIADO')) {
      for (const f of todas) {
        if (f.estado === 'PENDIENTE' && /esperar|429/i.test(f.ultimoError ?? '')) {
          vistaDemora = { intentos: f.intentos, ultimoError: f.ultimoError };
        }
      }
      await dormir(200);
      todas = await prisma.ventasCostPublication.findMany({
        where: { publicacionId: { in: claves } },
      });
    }

    expect(
      vistaDemora,
      'alguna tuvo que pasarse del límite y volver a la cola con su motivo',
    ).not.toBeNull();
    expect(vistaDemora!.ultimoError).toMatch(/esperar/i);

    /* Ninguna terminó en revisión por estar apurada. */
    expect(todas.filter((f) => f.estado === 'REVISION'), 'ninguna a revisión').toHaveLength(0);
    expect(todas.every((f) => f.estado === 'ENVIADO'), 'las cuatro salieron').toBe(true);
    expect(todas.some((f) => f.intentos > 1), 'al menos una necesitó más de un intento').toBe(true);

    /* Del otro lado: las cuatro versiones, una sola vez cada una. */
    const ficha = await pedirAVentas('/api/v1/compras/costos/105');
    const costos = ficha.cuerpo.costos as { version: number; costo: string }[];
    expect(costos.map((c) => c.version).sort((a, b) => a - b)).toEqual([1, 2, 3, 4]);
    expect(
      Number(
        enVentas(
          `SELECT count(*) FROM costos_producto c JOIN productos p ON p.id = c.producto_id WHERE p.plu = 105`,
        ),
      ),
    ).toBe(4);
  });

  it('la que quedó en revisión por la firma sigue ahí cuando el secreto se arregla', async () => {
    const mortadela = await prisma.ventasCostPublication.findFirstOrThrow({
      where: { product: { internalCode: '8103' } },
    });
    expect(mortadela.estado, 'no se reintenta sola, y está bien que no').toBe('REVISION');
    expect(mortadela.respuesta).toBe('RECHAZADA: FIRMA_INVALIDA');
    expect(mortadela.intentos).toBe(1);

    const ficha = await pedirAVentas('/api/v1/compras/costos/103');
    expect((ficha.cuerpo.costos as unknown[]).length, 'sigue sin llegar').toBe(0);
  });
});
