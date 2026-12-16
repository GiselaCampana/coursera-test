import { describe, it, expect, beforeAll } from 'vitest';
import { prisma } from '@/lib/db';
import { comoUsuario } from '../integration/ayudas';
import type { AuthUser } from '@/lib/auth/session';
import {
  articuloLocal,
  esperarEnLaBandeja,
  enVentas,
  facturaDe,
  HAY_SERVIDOR,
  pedirAVentas,
} from './ayudas-envio';

/**
 * **Conexión directa, caso 4: el secreto no coincide.**
 *
 * Se corre con la aplicación de Compras levantada **con otro secreto** del que
 * tiene Ventas. Es el error de configuración más fácil de cometer el día que se
 * conecta de verdad —dos tableros, dos variables— y el más caro si la bandeja
 * lo trata como un problema de red: seis reintentos para volver al mismo lugar,
 * y un costo que nadie mira porque parece que está en camino.
 *
 * Lo que tiene que pasar: Ventas lo rechaza, la fila queda **en revisión** y
 * **no vuelve a la cola**. Y del otro lado, el sobre inválido no ocupa la clave
 * de idempotencia, así que una vez corregido el secreto el mismo costo entra.
 */

let admin: AuthUser;

describe.skipIf(!HAY_SERVIDOR)('conexión directa · secreto equivocado', () => {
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

  it('Ventas rechaza la firma y la bandeja no insiste', async () => {
    const idDeLaMortadela = enVentas(
      `SELECT id FROM productos WHERE descripcion LIKE 'Mortadela%' LIMIT 1`,
    );
    expect(idDeLaMortadela).toMatch(/^[0-9a-f-]{36}$/i);

    const local = await articuloLocal({
      codigo: '8103',
      nombre: 'MORTADELA',
      ventasArticuloId: idDeLaMortadela,
      ventasPlu: 103,
    });
    const sucursal = await prisma.branch.findFirstOrThrow();
    const proveedor = await prisma.supplier.findFirstOrThrow();

    const { anotada } = await facturaDe(admin, {
      productId: local.id,
      sucursalId: sucursal.id,
      proveedorId: proveedor.id,
      precio: '6000',
    });

    const final = await esperarEnLaBandeja(anotada.publicacionId, (f) => f.estado === 'REVISION', {
      que: 'quedar en revisión por la firma',
    });
    expect(final.respuesta).toBe('RECHAZADA: FIRMA_INVALIDA');
    expect(final.intentos, 'un intento, no seis').toBe(1);
    expect(final.proximoIntentoEn, 'no vuelve a la cola').toBeNull();
    expect(final.enviadoEn).toBeNull();

    /* Del otro lado no quedó nada: ni el costo ni la clave ocupada. */
    const ficha = await pedirAVentas('/api/v1/compras/costos/103');
    expect((ficha.cuerpo.costos as unknown[]).length).toBe(0);
    expect(
      Number(
        enVentas(`SELECT count(*) FROM publicaciones_compras WHERE id = '${anotada.publicacionId}'`),
      ),
      'un sobre inválido no ocupa el identificador',
    ).toBe(0);
  });
});
