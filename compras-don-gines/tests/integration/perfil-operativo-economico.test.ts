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
import {
  ADMIN_PERMISSIONS,
  PERMISSIONS,
  PERMISOS_SENSIBLES_DE_STOCK_ERP,
} from '@/lib/auth/permissions';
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

/**
 * Corre el SQL de la migración de tolerancias y resolución, sentencia por
 * sentencia, igual que la anterior.
 *
 * Las sentencias se parten por los punto y coma de fin de línea, así que la
 * función de PL/pgSQL —que tiene punto y coma adentro— se reconstruye aparte:
 * partirla la rompería. Como esa parte ya se probó en la migración anterior y
 * acá sólo agrega dos tablas al TRUNCATE, se la saltea y se corre el resto, que
 * es lo que importa para los permisos.
 */
async function correrLaMigracionDeTolerancias() {
  const sql = readFileSync(
    path.join(process.cwd(), 'prisma/migrations/20261215120000_tolerancias_y_resolucion/migration.sql'),
    'utf8',
  );
  const sinFuncion = sql.replace(
    /CREATE OR REPLACE FUNCTION stock_erp_reset_para_pruebas[\s\S]*?\$\$ LANGUAGE plpgsql;/,
    '',
  );
  const sentencias = sinFuncion
    .split(/;\s*\n/)
    .map((t) => t.trim())
    .filter((t) => t.length > 0 && !t.split('\n').every((l) => l.trim().startsWith('--')));
  for (const sentencia of sentencias) {
    /*
     * Las tablas y los tipos ya existen en la base de pruebas, porque las
     * migraciones corrieron de verdad antes de la suite: repetirlos da «already
     * exists». Lo que se prueba acá son los permisos, así que el DDL se saltea.
     *
     * El filtro mira la sentencia SIN sus comentarios: cada bloque que genera
     * Prisma arranca con `-- CreateEnum` o `-- CreateTable`, y un `^CREATE`
     * nunca habría encontrado nada.
     */
    const codigo = sentencia
      .split('\n')
      .filter((l) => !l.trim().startsWith('--'))
      .join('\n')
      .trim();
    if (/^(CREATE TYPE|CREATE TABLE|CREATE INDEX|CREATE UNIQUE INDEX|ALTER TABLE)/i.test(codigo)) {
      continue;
    }
    await prisma.$executeRawUnsafe(sentencia);
  }
}

describe('los permisos de tolerancias y resolución llegan al rol que ya existe', () => {
  /**
   * Mismo punto que con el perfil operativo, y por la misma razón: la semilla
   * hace `upsert` con `update: {}` y no amplía un rol existente. Sin esta
   * migración, en `compras.dongines.com.ar` el rol administrador seguiría sin
   * poder fijar una tolerancia ni resolver una diferencia, aunque el código
   * desplegado ya lo permita.
   */
  it('le agrega los dos al Administrador que ya estaba, y a nadie más', async () => {
    /* Un rol administrador como el de producción: sin los dos permisos nuevos. */
    const admin = await prisma.role.findUniqueOrThrow({ where: { code: 'ADMIN' } });
    await prisma.role.update({
      where: { code: 'ADMIN' },
      data: {
        permissions: admin.permissions.filter(
          (p) => p !== 'stockerp.tolerancia.configurar' && p !== 'stockerp.recuento.resolver',
        ),
      },
    });

    await correrLaMigracionDeTolerancias();

    const despues = await prisma.role.findUniqueOrThrow({ where: { code: 'ADMIN' } });
    expect(despues.permissions).toContain('stockerp.tolerancia.configurar');
    expect(despues.permissions).toContain('stockerp.recuento.resolver');
    /* Y NO le agrega el de ajuste, que es sensible y se otorga por nombre. */
    expect(despues.permissions).not.toContain('stockerp.ajuste');

    /* Los operativos siguen sin nada de esto: cuentan a ciegas y no deciden. */
    for (const code of ['OPERADOR', 'CAJERO']) {
      const rol = await prisma.role.findUnique({ where: { code } });
      if (!rol) continue;
      expect(rol.permissions, `${code} con tolerancias`).not.toContain(
        'stockerp.tolerancia.configurar',
      );
      expect(rol.permissions, `${code} resolviendo`).not.toContain('stockerp.recuento.resolver');
    }
  });

  it('repetirla no cambia nada', async () => {
    await correrLaMigracionDeTolerancias();
    const primera = await prisma.role.findUniqueOrThrow({ where: { code: 'ADMIN' } });
    await correrLaMigracionDeTolerancias();
    const segunda = await prisma.role.findUniqueOrThrow({ where: { code: 'ADMIN' } });
    expect([...segunda.permissions].sort()).toEqual([...primera.permissions].sort());
  });
});

/** Corre el SQL de la migración de auditorías programadas, igual que las otras. */
async function correrLaMigracionDeProgramas() {
  const sql = readFileSync(
    path.join(
      process.cwd(),
      'prisma/migrations/20261216090000_auditorias_programadas/migration.sql',
    ),
    'utf8',
  );
  const sinFuncion = sql.replace(
    /CREATE OR REPLACE FUNCTION stock_erp_reset_para_pruebas[\s\S]*?\$\$ LANGUAGE plpgsql;/,
    '',
  );
  const sentencias = sinFuncion
    .split(/;\s*\n/)
    .map((x) => x.trim())
    .filter((x) => x.length > 0 && !x.split('\n').every((l) => l.trim().startsWith('--')));
  for (const sentencia of sentencias) {
    const codigo = sentencia
      .split('\n')
      .filter((l) => !l.trim().startsWith('--'))
      .join('\n')
      .trim();
    if (/^(CREATE TYPE|CREATE TABLE|CREATE INDEX|CREATE UNIQUE INDEX|ALTER TABLE)/i.test(codigo)) {
      continue;
    }
    await prisma.$executeRawUnsafe(sentencia);
  }
}

describe('el permiso de programar llega al rol que ya existe', () => {
  it('se lo agrega al Administrador, y a nadie más', async () => {
    const admin = await prisma.role.findUniqueOrThrow({ where: { code: 'ADMIN' } });
    await prisma.role.update({
      where: { code: 'ADMIN' },
      data: { permissions: admin.permissions.filter((p) => p !== 'stockerp.auditoria.programar') },
    });

    await correrLaMigracionDeProgramas();

    const despues = await prisma.role.findUniqueOrThrow({ where: { code: 'ADMIN' } });
    expect(despues.permissions).toContain('stockerp.auditoria.programar');

    /*
     * Operador y Cajero no: quien lea un programa sabe cuándo le va a tocar, y
     * una auditoría que se puede anticipar no es una auditoría.
     */
    for (const code of ['OPERADOR', 'CAJERO']) {
      const rol = await prisma.role.findUnique({ where: { code } });
      if (!rol) continue;
      expect(rol.permissions, `${code} programando`).not.toContain('stockerp.auditoria.programar');
    }
  });

  it('repetir esa migración no cambia nada', async () => {
    await correrLaMigracionDeProgramas();
    const primera = await prisma.role.findUniqueOrThrow({ where: { code: 'ADMIN' } });
    await correrLaMigracionDeProgramas();
    const segunda = await prisma.role.findUniqueOrThrow({ where: { code: 'ADMIN' } });
    expect([...segunda.permissions].sort()).toEqual([...primera.permissions].sort());
  });
});

/** Corre el SQL que le da Stock ERP al rol administrador que ya existe. */
async function correrLaMigracionDePropietarios() {
  const sql = readFileSync(
    path.join(
      process.cwd(),
      'prisma/migrations/20261216150000_permisos_de_stock_para_propietarios/migration.sql',
    ),
    'utf8',
  );
  const sentencias = sql
    .split(/;\s*\n/)
    .map((x) => x.trim())
    .filter((x) => x.length > 0 && !x.split('\n').every((l) => l.trim().startsWith('--')));
  for (const sentencia of sentencias) await prisma.$executeRawUnsafe(sentencia);
}

describe('el rol administrador que ya existe puede abrir Stock ERP', () => {
  /**
   * El agujero que esta migración tapa, encontrado ensayando contra una base
   * con la forma de la de producción ANTES de desplegar:
   *
   * `compras.dongines.com.ar` corre una versión anterior a Stock ERP y su rol
   * ADMIN se creó sólo con los permisos de Compras. La semilla hace upsert con
   * `update: {}` y no amplía un rol existente, así que por más que
   * `ADMIN_PERMISSIONS` incluya hoy todo lo no sensible del módulo, el rol de
   * producción no lo iba a recibir nunca.
   *
   * Cada entrega fue agregando su migración de permisos para lo suyo, y eso
   * tapó el hueco de a pedacitos sin que se notara el grande: al desplegar,
   * los propietarios iban a poder pedir una auditoría y no iban a poder ABRIR
   * el módulo.
   */
  it('recibe los diez de lectura y preparación', async () => {
    const admin = await prisma.role.findUniqueOrThrow({ where: { code: 'ADMIN' } });
    /* Un rol como el de producción: Compras y nada de Stock ERP. */
    await prisma.role.update({
      where: { code: 'ADMIN' },
      data: { permissions: admin.permissions.filter((p) => !p.startsWith('stockerp.')) },
    });

    await correrLaMigracionDePropietarios();

    const despues = await prisma.role.findUniqueOrThrow({ where: { code: 'ADMIN' } });
    for (const permiso of [
      'stockerp.ver',
      'stockerp.auditoria.ver',
      'stockerp.movimientos.ver',
      'stockerp.integridad.ver',
      'stockerp.apertura.preparar',
      'stockerp.recepcion.ver',
      'stockerp.recepcion.preparar',
      'stockerp.traslado.preparar',
      'stockerp.recuento.preparar',
      'stockerp.recuento.contar',
    ]) {
      expect(despues.permissions, `falta ${permiso}`).toContain(permiso);
    }
  });

  it('y NINGUNO de los sensibles: esos se otorgan por nombre', async () => {
    const admin = await prisma.role.findUniqueOrThrow({ where: { code: 'ADMIN' } });
    await prisma.role.update({
      where: { code: 'ADMIN' },
      data: { permissions: admin.permissions.filter((p) => !p.startsWith('stockerp.')) },
    });

    await correrLaMigracionDePropietarios();

    const despues = await prisma.role.findUniqueOrThrow({ where: { code: 'ADMIN' } });
    /*
     * La regla que Gisela aprobó: una capacidad que reinterpreta existencias
     * sin un papel detrás se otorga a una persona por su nombre, no se hereda
     * por ser administrador. Esta migración no la puede aflojar.
     */
    for (const permiso of PERMISOS_SENSIBLES_DE_STOCK_ERP) {
      expect(despues.permissions, `otorgó el sensible ${permiso}`).not.toContain(permiso);
    }
  });

  it('no le da nada a Operador ni a Cajero, y repetirla no cambia nada', async () => {
    await correrLaMigracionDePropietarios();
    const primera = await prisma.role.findMany({ orderBy: { code: 'asc' } });
    await correrLaMigracionDePropietarios();
    const segunda = await prisma.role.findMany({ orderBy: { code: 'asc' } });

    expect(segunda.map((r) => [r.code, [...r.permissions].sort()])).toEqual(
      primera.map((r) => [r.code, [...r.permissions].sort()]),
    );

    for (const code of ['OPERADOR', 'CAJERO']) {
      const rol = primera.find((r) => r.code === code);
      if (!rol) continue;
      expect(rol.permissions, `${code} con stockerp.ver`).not.toContain('stockerp.ver');
      expect(rol.permissions, `${code} con movimientos`).not.toContain('stockerp.movimientos.ver');
    }
  });
});

/** Corre el SQL que le da al administrador los dos primeros sensibles. */
async function correrLaMigracionDeUnidadesYActivacion() {
  const sql = readFileSync(
    path.join(
      process.cwd(),
      'prisma/migrations/20261218040000_permisos_de_unidades_y_activacion/migration.sql',
    ),
    'utf8',
  );
  const sentencias = sql
    .split(/;\s*\n/)
    .map((x) => x.trim())
    .filter((x) => x.length > 0 && !x.split('\n').every((l) => l.trim().startsWith('--')));
  for (const sentencia of sentencias) await prisma.$executeRawUnsafe(sentencia);
}

/**
 * **Los dos primeros sensibles, otorgados por decisión de Gisela.**
 *
 * Es una excepción deliberada y conviene que se lea como tal. La regla dice
 * que una capacidad que reinterpreta existencias se otorga a una persona por
 * una decisión con autor y fecha; no dice que tenga que otorgarse desde una
 * pantalla. Esta migración ES esa decisión, tomada el 18/12/2026 sobre dos
 * permisos que **no escriben el libro**: aprobar la unidad de un artículo y
 * decidir qué maneja cada sucursal.
 *
 * Lo que esta prueba vigila es el límite: que la excepción no se derrame. Los
 * otros nueve siguen afuera, y el que los agregue acá va a tener que explicar
 * por qué rompió esta prueba.
 */
describe('los dos primeros permisos sensibles llegan al administrador que ya existe', () => {
  /** Un rol como el de producción antes de la migración. */
  async function adminSinEsosDos() {
    const admin = await prisma.role.findUniqueOrThrow({ where: { code: 'ADMIN' } });
    await prisma.role.update({
      where: { code: 'ADMIN' },
      data: {
        permissions: admin.permissions.filter(
          (p) => p !== 'stockerp.unidades.configurar' && p !== 'stockerp.activacion.habilitar',
        ),
      },
    });
  }

  it('le da exactamente los dos: aprobar unidades y activar artículos', async () => {
    await adminSinEsosDos();
    await correrLaMigracionDeUnidadesYActivacion();

    const despues = await prisma.role.findUniqueOrThrow({ where: { code: 'ADMIN' } });
    expect(despues.permissions).toContain('stockerp.unidades.configurar');
    expect(despues.permissions).toContain('stockerp.activacion.habilitar');
  });

  it('y NINGUNO de los otros nueve sensibles', async () => {
    await adminSinEsosDos();
    /* Y sin ninguno de los nueve, para que el «después» signifique algo. */
    const admin = await prisma.role.findUniqueOrThrow({ where: { code: 'ADMIN' } });
    await prisma.role.update({
      where: { code: 'ADMIN' },
      data: {
        permissions: admin.permissions.filter(
          (p) => !PERMISOS_SENSIBLES_DE_STOCK_ERP.includes(p as never),
        ),
      },
    });

    await correrLaMigracionDeUnidadesYActivacion();

    const despues = await prisma.role.findUniqueOrThrow({ where: { code: 'ADMIN' } });
    const otrosNueve = PERMISOS_SENSIBLES_DE_STOCK_ERP.filter(
      (p) => p !== 'stockerp.unidades.configurar' && p !== 'stockerp.activacion.habilitar',
    );
    expect(otrosNueve).toHaveLength(9);
    for (const permiso of otrosNueve) {
      expect(despues.permissions, `otorgó el sensible ${permiso}`).not.toContain(permiso);
    }
  });

  it('no toca a Operador ni a Cajero, y repetirla no cambia nada', async () => {
    await correrLaMigracionDeUnidadesYActivacion();
    const primera = await prisma.role.findMany({ orderBy: { code: 'asc' } });
    await correrLaMigracionDeUnidadesYActivacion();
    const segunda = await prisma.role.findMany({ orderBy: { code: 'asc' } });

    expect(segunda.map((r) => [r.code, [...r.permissions].sort()])).toEqual(
      primera.map((r) => [r.code, [...r.permissions].sort()]),
    );

    for (const code of ['OPERADOR', 'CAJERO']) {
      const rol = primera.find((r) => r.code === code);
      if (!rol) continue;
      expect(rol.permissions, `${code} aprueba unidades`).not.toContain(
        'stockerp.unidades.configurar',
      );
      expect(rol.permissions, `${code} activa artículos`).not.toContain(
        'stockerp.activacion.habilitar',
      );
    }
  });

  it('el código sigue diciendo que los once son sensibles', () => {
    /*
     * La excepción es de la FILA de producción, no de la regla: un rol nuevo
     * creado desde Configuración → Roles sigue naciendo sin ninguno de los
     * once, y la semilla también.
     */
    expect(PERMISOS_SENSIBLES_DE_STOCK_ERP).toContain(PERMISSIONS.STOCKERP_UNIDADES_CONFIGURAR);
    expect(PERMISOS_SENSIBLES_DE_STOCK_ERP).toContain(PERMISSIONS.STOCKERP_ACTIVACION_HABILITAR);
    expect(ADMIN_PERMISSIONS).not.toContain(PERMISSIONS.STOCKERP_UNIDADES_CONFIGURAR);
    expect(ADMIN_PERMISSIONS).not.toContain(PERMISSIONS.STOCKERP_ACTIVACION_HABILITAR);
  });
});

/** Corre el SQL de la tanda 2: encender el módulo y confirmar aperturas. */
async function correrLaMigracionDeLaTanda2() {
  const sql = readFileSync(
    path.join(
      process.cwd(),
      'prisma/migrations/20261219060000_permisos_para_inaugurar_el_inventario/migration.sql',
    ),
    'utf8',
  );
  const sentencias = sql
    .split(/;\s*\n/)
    .map((x) => x.trim())
    .filter((x) => x.length > 0 && !x.split('\n').every((l) => l.trim().startsWith('--')));
  for (const sentencia of sentencias) await prisma.$executeRawUnsafe(sentencia);
}

/**
 * **La tanda 2: los dos que hacen falta para inaugurar el inventario.**
 *
 * Van juntos porque separados no sirven: confirmar una apertura real exige el
 * interruptor encendido, y encender el interruptor sin poder confirmar deja el
 * módulo abierto sin que nadie lo use.
 *
 * Lo que esta prueba vigila es que la excepción siga siendo una excepción
 * contada: cuatro de los once otorgados, siete afuera.
 */
describe('los permisos para inaugurar el inventario llegan al administrador que ya existe', () => {
  async function adminSinLosDeLaTanda2() {
    const admin = await prisma.role.findUniqueOrThrow({ where: { code: 'ADMIN' } });
    await prisma.role.update({
      where: { code: 'ADMIN' },
      data: {
        permissions: admin.permissions.filter(
          (p) => p !== 'stockerp.modulo.configurar' && p !== 'stockerp.apertura.confirmar',
        ),
      },
    });
  }

  it('le da encender el módulo y confirmar la apertura', async () => {
    await adminSinLosDeLaTanda2();
    await correrLaMigracionDeLaTanda2();

    const despues = await prisma.role.findUniqueOrThrow({ where: { code: 'ADMIN' } });
    expect(despues.permissions).toContain('stockerp.modulo.configurar');
    expect(despues.permissions).toContain('stockerp.apertura.confirmar');
  });

  it('y ninguno de los siete que siguen afuera', async () => {
    const admin = await prisma.role.findUniqueOrThrow({ where: { code: 'ADMIN' } });
    await prisma.role.update({
      where: { code: 'ADMIN' },
      data: {
        permissions: admin.permissions.filter(
          (p) => !PERMISOS_SENSIBLES_DE_STOCK_ERP.includes(p as never),
        ),
      },
    });

    await correrLaMigracionDeLaTanda2();

    const despues = await prisma.role.findUniqueOrThrow({ where: { code: 'ADMIN' } });
    /*
     * Los otorgados por migración son cuatro: los dos de la tanda 1 —aprobar
     * unidades y activar artículos— y los dos de ésta. Los siete restantes
     * escriben el libro y se otorgan cuando Gisela lo decida, uno por uno.
     */
    const otorgados = [
      'stockerp.unidades.configurar',
      'stockerp.activacion.habilitar',
      'stockerp.modulo.configurar',
      'stockerp.apertura.confirmar',
    ];
    const afuera = PERMISOS_SENSIBLES_DE_STOCK_ERP.filter((p) => !otorgados.includes(p));
    expect(afuera).toHaveLength(7);
    for (const permiso of afuera) {
      expect(despues.permissions, `otorgó el sensible ${permiso}`).not.toContain(permiso);
    }
  });

  it('no toca a Operador ni a Cajero, y repetirla no cambia nada', async () => {
    await correrLaMigracionDeLaTanda2();
    const primera = await prisma.role.findMany({ orderBy: { code: 'asc' } });
    await correrLaMigracionDeLaTanda2();
    const segunda = await prisma.role.findMany({ orderBy: { code: 'asc' } });

    expect(segunda.map((r) => [r.code, [...r.permissions].sort()])).toEqual(
      primera.map((r) => [r.code, [...r.permissions].sort()]),
    );

    for (const code of ['OPERADOR', 'CAJERO']) {
      const rol = primera.find((r) => r.code === code);
      if (!rol) continue;
      expect(rol.permissions, `${code} enciende el módulo`).not.toContain(
        'stockerp.modulo.configurar',
      );
      expect(rol.permissions, `${code} confirma aperturas`).not.toContain(
        'stockerp.apertura.confirmar',
      );
    }
  });
});
