import { describe, it, expect } from 'vitest';
import { prisma } from '@/lib/db';
import { esperarEnLaBandeja, enVentas, HAY_SERVIDOR, pedirAVentas } from './ayudas-envio';

/**
 * **El envío automático, parte 3: Ventas volvió.**
 *
 * Se corre con el servidor de Ventas levantado otra vez, después de la parte 2.
 * Nadie vuelve a tocar la factura ni a pedir el envío: la bandeja reintenta
 * sola cuando le toca, y lo que importa es que **quede una sola versión** del
 * costo del otro lado.
 *
 * Esa es la razón de que el sobre se guarde entero y la clave sea determinista:
 * los intentos de la caída pueden haber llegado o no, y el receptor tiene que
 * poder reconocer el mismo evento.
 */

describe.skipIf(!HAY_SERVIDOR)('envío automático · Ventas recuperado', () => {
  it('la bandeja reintenta sola y queda una sola versión del costo', async () => {
    const fila = await prisma.ventasCostPublication.findFirstOrThrow({
      where: { product: { internalCode: '8102' } },
    });
    /*
     * Puede que ya haya salido: entre que Ventas vuelve y esta prueba corre, la
     * bandeja tiene sus pasadas. Lo que no cambia —y es lo que se mide— es que
     * viene con los intentos de la caída encima.
     */
    expect(fila.intentos, 'insistió durante la caída').toBeGreaterThanOrEqual(2);

    const salida = await esperarEnLaBandeja(
      fila.publicacionId,
      (f) => f.estado === 'ENVIADO',
      { que: 'salir cuando Ventas volvió', segundos: 120 },
    );
    expect(salida.respuesta, 'APLICADA, o YA_RECIBIDA si alguno había llegado').toMatch(
      /^(APLICADA|YA_RECIBIDA)$/,
    );
    /* Los de la caída más el que salió: nunca uno solo. */
    expect(salida.intentos, 'insistió y recién después salió').toBeGreaterThanOrEqual(3);
    expect(salida.enviadoEn).not.toBeNull();
    expect(salida.ultimoError, 'el último intento no falló').toBeNull();

    /* Del otro lado: una sola versión, aunque se haya intentado varias veces. */
    const ficha = await pedirAVentas('/api/v1/compras/costos/102');
    const costos = ficha.cuerpo.costos as { version: number; costo: string }[];
    expect(costos, 'una sola versión').toHaveLength(1);
    expect(costos[0]!.version).toBe(1);
    expect(costos[0]!.costo, '7.500 + 21 %').toBe('9075.0000');

    expect(
      Number(
        enVentas(
          `SELECT count(*) FROM costos_producto c JOIN productos p ON p.id = c.producto_id ` +
            `WHERE p.plu = 102`,
        ),
      ),
      'y en la base tampoco hay dos',
    ).toBe(1);

    /* La bandeja no deja nada colgado. */
    const pendientes = await prisma.ventasCostPublication.count({
      where: { estado: 'PENDIENTE' },
    });
    expect(pendientes).toBe(0);
  });
});
