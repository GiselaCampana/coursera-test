import { describe, it, expect, beforeAll } from 'vitest';
import { prisma } from '@/lib/db';
import { limpiarBase, sembrarEscenario, type Escenario } from '../integration/ayudas';
import {
  confirmarVinculo,
  pedirMaestroAVentas,
  vistaPreviaDeVinculos,
  type ArticuloDeVentas,
} from '@/lib/services/ventas/maestro';
import {
  articuloLocal,
  esperarEnLaBandeja,
  enVentas,
  facturaDe,
  HAY_SERVIDOR,
  pedirAVentas,
} from './ayudas-envio';

/**
 * **El envío automático, parte 1: a quién le llega el costo.**
 *
 * Las dos aplicaciones levantadas de verdad, y una diferencia con la
 * homologación anterior: **esta prueba no manda nada**. Confirma la factura y
 * mira. El que arma el pedido, lo firma y lo manda es el proceso de la
 * aplicación de Compras —la tarea de la bandeja, cada pocos segundos—, con la
 * misma función que corre todos los días.
 *
 * Lo que se mide:
 *
 *  1. Con el PLU reasignado, el costo sigue al **identificador estable**: llega
 *     al artículo que se compró y no al que hoy tiene ese número.
 *  2. Un identificador que Ventas no reconoce deja el envío **en revisión**, no
 *     en la cola y no en otro artículo.
 *  3. La ficha de propietarios muestra **los dos costos** y la fecha correcta
 *     en hora argentina.
 *
 * Hace falta la aplicación de Compras corriendo contra esta misma base, con
 * `VENTAS_CONTRATO_VERIFICADO=1`. Sin eso, la bandeja no sale sola y estas
 * pruebas se agotan esperando, que es lo que tienen que hacer.
 */

const PLU_QUESO = 101;
const PLU_JAMON = 1211;
const PLU_NUEVO_DEL_QUESO = 9101;
/** Un identificador con la forma del contrato, de un artículo que no existe. */
const ID_FANTASMA = '00000000-1111-4222-8333-444444444444';

let escenario: Escenario;
let maestro: ArticuloDeVentas[];
let queso: ArticuloDeVentas;

describe.skipIf(!HAY_SERVIDOR)('envío automático · destino del costo', () => {
  beforeAll(async () => {
    await limpiarBase();
    escenario = await sembrarEscenario();
    /* Los números como los dejó la semilla, en tres pasos: el PLU es único. */
    enVentas(
      `UPDATE productos SET plu = 99101 WHERE descripcion LIKE 'Queso de máquina%'; ` +
        `UPDATE productos SET plu = ${PLU_JAMON} WHERE descripcion LIKE 'Jamón cocido feteado%'; ` +
        `UPDATE productos SET plu = ${PLU_QUESO} WHERE descripcion LIKE 'Queso de máquina%';`,
    );
    maestro = await pedirMaestroAVentas();
    queso = maestro.find((a) => a.plu === PLU_QUESO)!;
    expect(queso, 'el maestro tiene que traer el queso').toBeDefined();
  });

  it('1. el costo sigue al identificador aunque el PLU se haya reasignado', async () => {
    const local = await articuloLocal({
      codigo: String(PLU_QUESO),
      nombre: 'QUESO DE MAQUINA',
      ventasArticuloId: queso.id,
      ventasPlu: queso.plu,
    });
    /* El vínculo es un acto de una persona, y se confirma como siempre. */
    const vista = await vistaPreviaDeVinculos({ maestro });
    expect(vista.filas.find((f) => f.productId === local.id)?.estado).toBe('VINCULADO');

    /* En Ventas mueven los números: el 101 pasa a ser del jamón. */
    enVentas(
      `UPDATE productos SET plu = ${PLU_NUEVO_DEL_QUESO} WHERE id = '${queso.id}'; ` +
        `UPDATE productos SET plu = ${PLU_QUESO} WHERE descripcion LIKE 'Jamón cocido feteado%';`,
    );

    const { anotada } = await facturaDe(escenario.admin, {
      productId: local.id,
      sucursalId: escenario.sucursales.devoto,
      proveedorId: escenario.proveedorId,
    });
    expect(anotada.estado, 'confirmar anota; no manda').toBe('PENDIENTE');
    expect(anotada.intentos).toBe(0);

    /* Y acá no se manda nada: se espera a que la aplicación lo haga. */
    const salida = await esperarEnLaBandeja(
      anotada.publicacionId,
      (f) => f.estado === 'ENVIADO',
      { que: 'mandar el costo' },
    );
    expect(salida.respuesta).toBe('APLICADA');
    expect(salida.intentos).toBeGreaterThanOrEqual(1);
    expect(salida.enviadoEn).not.toBeNull();

    /* En Ventas: el costo quedó en el queso, con su PLU nuevo. */
    const ficha = await pedirAVentas(`/api/v1/compras/costos/${PLU_NUEVO_DEL_QUESO}`);
    expect(ficha.cuerpo.articuloId).toBe(queso.id);
    const costos = ficha.cuerpo.costos as { costo: string; costoMargen: string | null }[];
    expect(costos).toHaveLength(1);
    expect(costos[0]!.costo).toBe('11132.0000');

    /* Y el que hoy tiene el PLU viejo no recibió nada. */
    const delJamon = await pedirAVentas(`/api/v1/compras/costos/${PLU_QUESO}`);
    expect((delJamon.cuerpo.costos as unknown[]).length, 'ningún costo ajeno').toBe(0);
  });

  it('2. un identificador que Ventas no reconoce deja el envío en revisión', async () => {
    const huerfano = await articuloLocal({
      codigo: '7777',
      nombre: 'ARTICULO SIN MAESTRO',
      ventasArticuloId: ID_FANTASMA,
      ventasPlu: PLU_QUESO,
    });
    const articulosAntes = Number(enVentas('SELECT count(*) FROM productos'));

    const { anotada } = await facturaDe(escenario.admin, {
      productId: huerfano.id,
      sucursalId: escenario.sucursales.devoto,
      proveedorId: escenario.proveedorId,
      precio: '8000',
    });

    const final = await esperarEnLaBandeja(
      anotada.publicacionId,
      (f) => f.estado === 'REVISION',
      { que: 'dejarlo en revisión' },
    );
    expect(final.respuesta).toBe('EN_REVISION');
    expect(final.ultimoError).toBe('ARTICULO_INEXISTENTE');
    expect(final.proximoIntentoEn, 'no vuelve a la cola').toBeNull();
    expect(final.enviadoEn).toBeNull();

    /* No se dio de alta nada, y el costo no cayó en el artículo del PLU. */
    expect(Number(enVentas('SELECT count(*) FROM productos'))).toBe(articulosAntes);
    const delJamon = await pedirAVentas(`/api/v1/compras/costos/${PLU_QUESO}`);
    expect((delJamon.cuerpo.costos as unknown[]).length).toBe(0);
  });

  it('3. la ficha muestra los dos costos y la vigencia en hora argentina', async () => {
    const ficha = await pedirAVentas(`/api/v1/compras/costos/${PLU_NUEVO_DEL_QUESO}`);
    const costos = ficha.cuerpo.costos as {
      costo: string;
      costoMargen: string | null;
      vigenteDesde: string;
      version: number;
    }[];
    expect(costos[0]!.costo, 'comercial: neto + IVA + percepciones').toBe('11132.0000');
    expect(costos[0]!.costoMargen, 'para margen: el neto').toBe('9200.0000');
    expect(costos[0]!.vigenteDesde, 'la medianoche argentina del 12/12').toBe(
      '2026-12-12T03:00:00.000Z',
    );
    expect(
      new Date(costos[0]!.vigenteDesde).toLocaleDateString('es-AR', {
        timeZone: 'America/Argentina/Buenos_Aires',
        day: '2-digit',
        month: '2-digit',
        year: 'numeric',
      }),
      'lo que lee un propietario',
    ).toBe('12/12/2026');

    /* Y en la lista que muestra la pantalla. */
    const lista = await pedirAVentas('/api/v1/compras/costos');
    const fila = (
      lista.cuerpo.articulos as { plu: number; costo: string; costoMargen: string | null }[]
    ).find((a) => a.plu === PLU_NUEVO_DEL_QUESO);
    expect(fila?.costo).toBe('11132.0000');
    expect(fila?.costoMargen).toBe('9200.0000');
  });

  it('4. la bandeja guarda el registro de cada envío', async () => {
    const filas = await prisma.ventasCostPublication.findMany({ orderBy: { createdAt: 'asc' } });
    expect(filas).toHaveLength(2);
    const [enviada, enRevision] = filas;
    expect(enviada!.estado).toBe('ENVIADO');
    expect(enviada!.lastTriedAt, 'cuándo se intentó').not.toBeNull();
    expect(enviada!.ventasArticuloId, 'a qué artículo de Ventas fue').toBe(queso.id);
    expect(enRevision!.estado).toBe('REVISION');
    expect(enRevision!.ultimoError).toBe('ARTICULO_INEXISTENTE');
  });
});
