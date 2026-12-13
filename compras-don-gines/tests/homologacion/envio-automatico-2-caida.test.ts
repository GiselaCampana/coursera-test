import { describe, it, expect, beforeAll } from 'vitest';
import { prisma } from '@/lib/db';
import { comoUsuario } from '../integration/ayudas';
import type { AuthUser } from '@/lib/auth/session';
import { articuloLocal, esperarEnLaBandeja, enVentas, facturaDe } from './ayudas-envio';

/**
 * **El envío automático, parte 2: Ventas se cayó.**
 *
 * Se corre con el servidor de Ventas **apagado** y la aplicación de Compras
 * andando. Confirma una factura y mira cómo la bandeja insiste sin darla por
 * enviada. No limpia nada: continúa la parte 1.
 *
 * La base de Ventas sigue en pie —lo que se simula es la caída de su
 * aplicación, que es la forma habitual de este problema: el proceso se cae o se
 * reinicia y la base queda—, así que de ahí sale el identificador del artículo.
 */

/** Sin el servidor andando no hay nada que simular: se saltea. */
const HAY_BASE = Boolean(process.env.VENTAS_BASE_URL?.trim());

let admin: AuthUser;

describe.skipIf(!HAY_BASE)('envío automático · Ventas caído', () => {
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

  it('insiste con espera creciente y no da por enviado lo que no sabe', async () => {
    const idDelSalame = enVentas(
      `SELECT id FROM productos WHERE descripcion LIKE 'Salame milán%' LIMIT 1`,
    );
    expect(idDelSalame, 'la semilla de Ventas trae el salame').toMatch(/^[0-9a-f-]{36}$/i);

    const local = await articuloLocal({
      codigo: '8102',
      nombre: 'SALAME MILAN',
      ventasArticuloId: idDelSalame,
      ventasPlu: 102,
    });
    const sucursal = await prisma.branch.findFirstOrThrow();
    const proveedor = await prisma.supplier.findFirstOrThrow();

    const { anotada } = await facturaDe(admin, {
      productId: local.id,
      sucursalId: sucursal.id,
      proveedorId: proveedor.id,
      precio: '7500',
    });

    /* La aplicación intenta sola. Lo que se mira es que insista y no mienta. */
    const enEspera = await esperarEnLaBandeja(anotada.publicacionId, (f) => f.intentos >= 2, {
      que: 'intentar dos veces',
    });
    expect(enEspera.estado, 'sigue pendiente, no fallida').toBe('PENDIENTE');
    expect(enEspera.enviadoEn, 'nada que no se sepa se da por enviado').toBeNull();
    expect(enEspera.respuesta, 'Ventas no contestó nada').toBeNull();
    expect(enEspera.ultimoError).toContain('Ventas');
    expect(enEspera.proximoIntentoEn, 'vuelve a la cola con su espera').not.toBeNull();

    /* La espera crece: el segundo intento se programa más lejos que el primero. */
    const primera = enEspera.proximoIntentoEn!.getTime() - enEspera.lastTriedAt!.getTime();
    const luego = await esperarEnLaBandeja(anotada.publicacionId, (f) => f.intentos >= 3, {
      que: 'intentar una vez más',
    });
    const segunda = luego.proximoIntentoEn!.getTime() - luego.lastTriedAt!.getTime();
    expect(segunda, 'cada vez espera más').toBeGreaterThan(primera);

    /* Y la factura quedó confirmada igual: el envío no la arrastra. */
    const documento = await prisma.document.findFirstOrThrow({
      where: { items: { some: { productId: local.id } } },
    });
    expect(documento.status).toBe('VALIDADO');
  });
});
