import { describe, it, expect, beforeAll } from 'vitest';
import { prisma } from '@/lib/db';
import { limpiarBase, sembrarEscenario, type Escenario } from '../integration/ayudas';
import {
  articuloLocal,
  dormir,
  esperarEnLaBandeja,
  enVentas,
  facturaDe,
  HAY_SERVIDOR,
  pedirAVentas,
} from './ayudas-envio';

/**
 * **El pase de un solo artículo.**
 *
 * Dos costos en la cola y uno solo habilitado: el que Gisela o Mathías
 * eligieron, por su identificador estable. Lo que se mide es que salga ése y
 * **nada más**, y que el otro quede **pendiente** —anotado, sin salir— en vez
 * de rechazado: nadie lo rechazó, todavía no le toca.
 *
 * La aplicación de Compras tiene que estar levantada con
 * `VENTAS_ARTICULO_HABILITADO` apuntando al artículo del pase. Sin esa
 * variable no sale nada, ni siquiera lo habilitado.
 */

const PLU_HABILITADO = 101; // Queso de máquina
const PLU_NO_HABILITADO = 103; // Mortadela

let escenario: Escenario;

describe.skipIf(!HAY_SERVIDOR)('pase de un solo artículo', () => {
  beforeAll(async () => {
    await limpiarBase();
    escenario = await sembrarEscenario();
  });

  it('sale el autorizado; el otro queda pendiente, no rechazado', async () => {
    const idHabilitado = enVentas(
      `SELECT id FROM productos WHERE plu = ${PLU_HABILITADO} LIMIT 1`,
    );
    const idNoHabilitado = enVentas(
      `SELECT id FROM productos WHERE plu = ${PLU_NO_HABILITADO} LIMIT 1`,
    );
    expect(idHabilitado).toMatch(/^[0-9a-f-]{36}$/i);
    expect(idHabilitado).not.toBe(idNoHabilitado);
    expect(
      process.env.VENTAS_ARTICULO_HABILITADO,
      'la aplicación tiene que estar levantada con el artículo del pase',
    ).toBe(idHabilitado);

    const elegido = await articuloLocal({
      codigo: '9101',
      nombre: 'QUESO DE MAQUINA',
      ventasArticuloId: idHabilitado,
      ventasPlu: PLU_HABILITADO,
    });
    const otro = await articuloLocal({
      codigo: '9103',
      nombre: 'MORTADELA',
      ventasArticuloId: idNoHabilitado,
      ventasPlu: PLU_NO_HABILITADO,
    });

    /* Una factura de cada uno, como si fueran dos compras del día. */
    const { anotada: anotadaElegido } = await facturaDe(escenario.admin, {
      productId: elegido.id,
      sucursalId: escenario.sucursales.devoto,
      proveedorId: escenario.proveedorId,
      precio: '9200',
    });
    const { anotada: anotadaOtro } = await facturaDe(escenario.admin, {
      productId: otro.id,
      sucursalId: escenario.sucursales.devoto,
      proveedorId: escenario.proveedorId,
      precio: '6000',
    });

    /* El autorizado sale solo. */
    const salida = await esperarEnLaBandeja(
      anotadaElegido.publicacionId,
      (f) => f.estado === 'ENVIADO',
      { que: 'mandar el costo del artículo habilitado' },
    );
    expect(salida.respuesta).toBe('APLICADA');

    /* Y se le dan varias pasadas más a la bandeja, para que no quede duda. */
    await dormir(12_000);

    const quedó = await prisma.ventasCostPublication.findUniqueOrThrow({
      where: { publicacionId: anotadaOtro.publicacionId },
    });
    expect(quedó.estado, 'pendiente: nadie lo rechazó').toBe('PENDIENTE');
    expect(quedó.intentos, 'ni siquiera se intentó').toBe(0);
    expect(quedó.respuesta).toBeNull();
    expect(quedó.ultimoError).toBeNull();
    expect(quedó.enviadoEn).toBeNull();

    /* Del otro lado: el costo del elegido, y ninguno del otro. */
    const fichaElegido = await pedirAVentas(`/api/v1/compras/costos/${PLU_HABILITADO}`);
    const costos = fichaElegido.cuerpo.costos as { version: number; costo: string }[];
    expect(costos, 'una sola versión').toHaveLength(1);
    expect(costos[0]!.costo, '9.200 + 21 %').toBe('11132.0000');

    const fichaOtro = await pedirAVentas(`/api/v1/compras/costos/${PLU_NO_HABILITADO}`);
    expect(
      (fichaOtro.cuerpo.costos as unknown[]).length,
      'el artículo no habilitado no recibió nada',
    ).toBe(0);
  });

  it('la ficha del artículo del pase muestra los dos costos, la unidad y la vigencia', async () => {
    const ficha = await pedirAVentas(`/api/v1/compras/costos/${PLU_HABILITADO}`);
    expect(ficha.cuerpo.unidad).toBe('KG');
    const costos = ficha.cuerpo.costos as {
      costo: string;
      costoMargen: string | null;
      vigenteDesde: string;
    }[];
    expect(costos[0]!.costo, 'comercial').toBe('11132.0000');
    expect(costos[0]!.costoMargen, 'para margen').toBe('9200.0000');
    expect(costos[0]!.vigenteDesde).toBe('2026-12-12T03:00:00.000Z');
  });
});
