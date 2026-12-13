import { describe, it, expect, beforeAll } from 'vitest';
import { prisma } from '@/lib/db';
import { comoUsuario } from '../integration/ayudas';
import type { AuthUser } from '@/lib/auth/session';
import { volverALaCola } from '@/lib/services/ventas/despacho';
import { esperarEnLaBandeja, enVentas, HAY_SERVIDOR, pedirAVentas } from './ayudas-envio';

/**
 * **Conexión directa, caso 6: lo que se arregló vuelve a salir.**
 *
 * Viene de la parte 4: un costo que Ventas rechazó porque el secreto de firma
 * no coincidía, y que quedó en revisión. Ahora la aplicación de Compras está
 * levantada con **el secreto correcto**, y lo que se prueba es el circuito
 * completo de la corrección:
 *
 *  1. Una persona con permiso lo devuelve a la cola, con un motivo, y queda
 *     auditado con el estado anterior.
 *  2. La bandeja lo manda sola, con **el mismo sobre y la misma clave**.
 *  3. Ventas lo aplica, y queda **una sola versión** del costo.
 *
 * El punto tres es el que importa: entre el rechazo y la corrección pudo pasar
 * cualquier cosa, y el receptor tiene que poder reconocer que es el mismo
 * evento. Por eso el sobre no se rearma y la clave no se toca.
 */

const PLU_MORTADELA = 103;

let admin: AuthUser;

describe.skipIf(!HAY_SERVIDOR)('conexión directa · volver a la cola', () => {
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

  it('corregida la credencial, el mismo costo sale y Ventas aplica una sola versión', async () => {
    const enRevision = await prisma.ventasCostPublication.findFirstOrThrow({
      where: { product: { internalCode: '8103' } },
    });
    expect(enRevision.estado, 'viene en revisión por la firma').toBe('REVISION');
    expect(enRevision.respuesta).toBe('RECHAZADA: FIRMA_INVALIDA');
    const clave = enRevision.publicacionId;

    /* Del otro lado todavía no hay nada, ni siquiera la clave ocupada. */
    expect(
      Number(enVentas(`SELECT count(*) FROM publicaciones_compras WHERE id = '${clave}'`)),
    ).toBe(0);

    /* La acción de una persona: con permiso, con motivo, auditada. */
    const r = await volverALaCola(admin, {
      id: enRevision.id,
      motivo: 'Se corrigió el secreto de firma compartido con Ventas',
    });
    expect(r.estado).toBe('PENDIENTE');
    expect(r.clave, 'la clave no cambia: es la identidad del evento').toBe(clave);

    const evento = await prisma.auditLog.findFirstOrThrow({
      where: { action: 'costo_a_ventas.devuelto_a_la_cola', entityId: enRevision.id },
      orderBy: { createdAt: 'desc' },
    });
    expect(evento.reason).toBe('Se corrigió el secreto de firma compartido con Ventas');
    expect(evento.before).toMatchObject({ estado: 'REVISION' });

    /* Y de acá en más no se toca nada: manda la bandeja, en su pasada. */
    const salida = await esperarEnLaBandeja(clave, (f) => f.estado === 'ENVIADO', {
      que: 'salir después de la corrección',
    });
    expect(salida.respuesta).toBe('APLICADA');
    expect(salida.intentos, 'la vuelta nueva de intentos').toBe(1);
    expect(salida.enviadoEn).not.toBeNull();

    /* Una sola versión del costo, y la clave ocupada una sola vez. */
    const ficha = await pedirAVentas(`/api/v1/compras/costos/${PLU_MORTADELA}`);
    const costos = ficha.cuerpo.costos as { version: number; costo: string }[];
    expect(costos, 'una sola versión').toHaveLength(1);
    expect(costos[0]!.version).toBe(1);
    expect(costos[0]!.costo, '6.000 + 21 %').toBe('7260.0000');
    expect(
      Number(enVentas(`SELECT count(*) FROM publicaciones_compras WHERE id = '${clave}'`)),
      'el evento entró una sola vez',
    ).toBe(1);
    expect(
      Number(
        enVentas(
          `SELECT count(*) FROM costos_producto c JOIN productos p ON p.id = c.producto_id ` +
            `WHERE p.plu = ${PLU_MORTADELA}`,
        ),
      ),
    ).toBe(1);
  });

  it('devuelto una vez, no se devuelve de nuevo: ya salió', async () => {
    const fila = await prisma.ventasCostPublication.findFirstOrThrow({
      where: { product: { internalCode: '8103' } },
    });
    await expect(
      volverALaCola(admin, { id: fila.id, motivo: 'Intento de mandarlo dos veces' }),
    ).rejects.toThrow(/ya salió/i);
  });
});
