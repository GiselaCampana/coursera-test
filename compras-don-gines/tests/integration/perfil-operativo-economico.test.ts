import { describe, it, expect, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { prisma } from '@/lib/db';
import { limpiarBase, sembrarEscenario, type Escenario } from './ayudas';
import { getPurchaseReport } from '@/lib/services/reports';
import { getPriceBoard } from '@/lib/services/pricing';
import { getPriceExportRows } from '@/lib/services/price-exports';
import { listPayments, getPaymentCalendar, getProximosPagos } from '@/lib/services/payments';
import { revisionesDeCosto } from '@/lib/services/revisiones-de-precio';
import { ultimosPreciosAbonados } from '@/lib/services/precios-abonados';
import { ADMIN_PERMISSIONS, PERMISSIONS } from '@/lib/auth/permissions';
import { PERMISOS_ADMINISTRATIVOS } from '@/lib/auth/perfiles';

/**
 * **Lo económico, cerrado por todos los caminos.**
 *
 * La pantalla es el camino que se ve. Los otros tres son la dirección escrita a mano, la API que
 * la pantalla consume y la exportación a archivo. Un corte que sólo existe en la pantalla no es un
 * corte: el que vale es el que hace el servicio, porque los tres caminos terminan ahí.
 *
 * Todo lo de acá usa el rol OPERADOR real del escenario, con sus permisos reales.
 */

let escenario: Escenario;

beforeEach(async () => {
  await limpiarBase();
  escenario = await sembrarEscenario();
});

describe('el perfil operativo no llega a la información económica por ningún camino', () => {
  it('informes de compras: ni la pantalla ni la exportación', async () => {
    /* La exportación a CSV no es otra puerta: llama al mismo servicio. */
    await expect(getPurchaseReport(escenario.operadorDevoto, {}, 5000)).rejects.toThrow(
      /no puede ver los reportes/i,
    );
  });

  it('precios y marcajes: ni el tablero ni el PDF ni la planilla', async () => {
    await expect(getPriceBoard(escenario.operadorDevoto)).rejects.toThrow(/no puede consultar los precios/i);
    /* Las tres exportaciones (PDF de gestión, PDF de empleados, xlsx) salen de estas filas. */
    await expect(getPriceExportRows(escenario.operadorDevoto, {})).rejects.toThrow(
      /no puede consultar los precios/i,
    );
  });

  it('pagos: ni la lista, ni el calendario, ni los próximos vencimientos', async () => {
    await expect(listPayments(escenario.operadorDevoto)).rejects.toThrow();
    await expect(getPaymentCalendar(escenario.operadorDevoto, '2026-12')).rejects.toThrow();
    await expect(getProximosPagos(escenario.operadorDevoto)).rejects.toThrow();
  });

  it('los costos que los propietarios están revisando no le llegan vacíos por casualidad', async () => {
    /*
     * Estos dos contestan lista vacía en vez de romper, y está bien: no son una pantalla sino un
     * agregado que se pide de paso. Lo que importa es que para el operador la lista sea vacía
     * SIEMPRE, también cuando hay revisiones cargadas. Por eso se carga una antes de preguntar.
     */
    const producto = await prisma.product.findFirst();
    const comprobante = await prisma.document.create({
      data: {
        branchId: escenario.sucursales.devoto,
        supplierId: escenario.proveedorId,
        docType: 'FACTURA',
        letter: 'A',
        pointOfSale: '0001',
        number: '90001',
        fullNumber: 'A 0001-90001',
        issueDate: new Date('2026-12-01T03:00:00.000Z'),
        status: 'VALIDADO',
        total: '1000',
        netTotal: '826',
        ivaTotal: '174',
        createdById: escenario.admin.id,
      },
    });
    await prisma.priceReview.create({
      data: {
        documentId: comprobante.id,
        productId: producto!.id,
        unit: 'KG',
        previousUnitNetPrice: '9000',
        currentUnitNetPrice: '11132',
        increasePct: '0.2369',
        decision: 'PENDIENTE',
        requestedById: escenario.admin.id,
      },
    });

    expect((await revisionesDeCosto(escenario.operadorDevoto, {})).facturas).toEqual([]);
    expect(await ultimosPreciosAbonados(escenario.operadorDevoto, escenario.proveedorId)).toEqual([]);

    /* Y no es que esté vacío para todos: existe, y el administrador propietario sí lo ve. */
    const pendientes = await prisma.priceReview.count({ where: { decision: 'PENDIENTE' } });
    expect(pendientes).toBe(1);
  });
});

describe('los propietarios conservan todo lo administrativo', () => {
  it('el rol de administrador tiene cada permiso administrativo, uno por uno', () => {
    for (const permiso of PERMISOS_ADMINISTRATIVOS) {
      expect(ADMIN_PERMISSIONS, `al administrador le falta ${permiso}`).toContain(permiso);
    }
  });

  it('y además lo de Compras y lo de Stock ERP que ya tenía', () => {
    for (const permiso of [
      PERMISSIONS.COMPROBANTES_CARGAR,
      PERMISSIONS.COMPROBANTES_VER,
      PERMISSIONS.COMPROBANTES_VALIDAR,
      PERMISSIONS.COMPROBANTES_ANULAR,
      PERMISSIONS.STOCKERP_VER,
      PERMISSIONS.STOCKERP_AUDITORIA_VER,
      PERMISSIONS.STOCKERP_MOVIMIENTOS_VER,
      PERMISSIONS.STOCKERP_INTEGRIDAD_VER,
    ]) {
      expect(ADMIN_PERMISSIONS).toContain(permiso);
    }
  });
});

/**
 * Corre el SQL de la migración, sentencia por sentencia.
 *
 * `$executeRawUnsafe` admite UNA sola sentencia por llamada, así que el archivo se parte en los
 * puntos y coma de fin de línea. Se lee el archivo de verdad y no una copia: si alguien edita la
 * migración, lo que se prueba es lo que se va a correr en la base real.
 */
async function correrLaMigracion() {
  const sql = readFileSync(
    path.join(process.cwd(), 'prisma/migrations/20261214010000_perfil_operativo/migration.sql'),
    'utf8',
  );
  const sentencias = sql
    .split(/;\s*\n/)
    .map((t) => t.trim())
    .filter((t) => t.length > 0 && !t.split('\n').every((l) => l.trim().startsWith('--')));
  for (const sentencia of sentencias) {
    await prisma.$executeRawUnsafe(sentencia);
  }
}

describe('la migración alcanza a los usuarios que YA existen', () => {
  /**
   * El punto que pidió Gisela, y el que más fácil se pasa por alto: la semilla hace `upsert` con
   * `update: {}`, así que **no toca** un rol que ya existe. Una base andando seguiría dándole al
   * Operador `pagos.ver` y `reportes.ver` aunque el código ya no se los dé a los nuevos.
   *
   * Por eso lo que se prueba acá no es el código: es el SQL de la migración, corrido contra un rol
   * viejo de verdad, con usuarios colgando de él.
   */
  it('le saca lo económico al Operador que ya estaba y le deja lo operativo', async () => {
    await prisma.role.update({
      where: { code: 'OPERADOR' },
      data: {
        permissions: [
          'comprobantes.cargar',
          'comprobantes.ver',
          'comprobantes.validar',
          'pagos.ver',
          'precios.ver',
          'reportes.ver',
        ],
      },
    });
    await prisma.role.deleteMany({ where: { code: 'CAJERO' } });

    await correrLaMigracion();

    const operador = await prisma.role.findUnique({ where: { code: 'OPERADOR' } });
    expect([...operador!.permissions].sort()).toEqual(
      [
        'comprobantes.cargar',
        'comprobantes.validar',
        'comprobantes.ver',
        'stockerp.recepcion.confirmar',
        'stockerp.recepcion.preparar',
        'stockerp.recepcion.ver',
      ].sort(),
    );

    /* Los usuarios que ya lo tenían puesto siguen ahí, con el mismo rol. */
    const usuarios = await prisma.user.count({ where: { roleId: operador!.id } });
    expect(usuarios).toBe(2);

    /* Y el Cajero quedó creado. */
    const cajero = await prisma.role.findUnique({ where: { code: 'CAJERO' } });
    expect(cajero).not.toBeNull();
    expect(cajero!.scopeAllBranches).toBe(false);
  });

  it('no toca ningún otro rol, y repetirla no cambia nada', async () => {
    const antes = await prisma.role.findMany({ orderBy: { code: 'asc' } });
    await correrLaMigracion();
    const despues = await prisma.role.findMany({ orderBy: { code: 'asc' } });

    for (const rol of antes) {
      if (rol.code === 'OPERADOR') continue;
      const igual = despues.find((r) => r.id === rol.id);
      expect([...igual!.permissions].sort(), `cambió el rol ${rol.code}`).toEqual(
        [...rol.permissions].sort(),
      );
    }

    /* Y una segunda pasada deja todo exactamente igual. */
    await correrLaMigracion();
    const tercera = await prisma.role.findMany({ orderBy: { code: 'asc' } });
    expect(tercera.map((r) => [r.code, [...r.permissions].sort()])).toEqual(
      despues.map((r) => [r.code, [...r.permissions].sort()]),
    );
  });
});
