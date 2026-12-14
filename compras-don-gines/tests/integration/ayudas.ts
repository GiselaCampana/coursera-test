import { prisma } from '@/lib/db';
import { hashPassword } from '@/lib/auth/password';
import {
  ADMIN_PERMISSIONS,
  OPERADOR_PERMISSIONS,
  SUPERVISOR_PERMISSIONS,
} from '@/lib/auth/permissions';
import { normalizeText } from '@/lib/domain/matching';
import type { AuthUser } from '@/lib/auth/session';

const EPOCH = new Date(Date.UTC(2020, 0, 1));

/**
 * Vacía todas las tablas respetando las claves foráneas.
 *
 * El libro del Stock ERP es inmutable por disparador, y eso incluye TRUNCATE:
 * es la forma más rápida de perder un inventario. Pero el TRUNCATE de abajo va
 * en cascada sobre `products` y `branches`, así que **inevitablemente** alcanza
 * al libro por las claves foráneas.
 *
 * Se resuelve en una sola transacción y en este orden:
 *
 *  1. la función guardada vacía las tablas de stock y —lo que importa—
 *     **comprueba el nombre de la base antes de borrar nada**. Si esto no fuera
 *     una base de pruebas, todo aborta acá y los pasos siguientes no corren;
 *  2. recién entonces se baja el disparador de TRUNCATE, el mínimo tiempo
 *     posible;
 *  3. el TRUNCATE en cascada de siempre;
 *  4. el disparador vuelve.
 */
export async function limpiarBase() {
  await prisma.$transaction([
    prisma.$executeRawUnsafe(`SELECT stock_erp_reset_para_pruebas()`),
    prisma.$executeRawUnsafe(
      `ALTER TABLE "stock_ledger" DISABLE TRIGGER "stock_ledger_sin_truncate"`,
    ),
    prisma.$executeRawUnsafe(`
      TRUNCATE TABLE
        audit_logs, payment_events, payment_schedules, cost_history, purchase_movements,
        sale_price_history, pricing_rules, sales_movements,
        document_items, document_tax_lines, ocr_attempts, document_files, documents,
        product_aliases, products, product_families,
        supplier_tax_rules, supplier_payment_terms, supplier_aliases, suppliers,
        sessions, users, roles, branches
      RESTART IDENTITY CASCADE;
    `),
    prisma.$executeRawUnsafe(
      `ALTER TABLE "stock_ledger" ENABLE TRIGGER "stock_ledger_sin_truncate"`,
    ),
    /*
     * Repone el interruptor de Stock ERP, apagado.
     *
     * El TRUNCATE de arriba llega a `stock_module_setting` por CASCADE —tiene
     * una clave foránea a `users`— y se lleva la fila que creó la migración.
     * Sin reponerla, cada prueba empezaría con la tabla vacía, que no es el
     * estado de una base recién migrada, y las afirmaciones sobre la defensa
     * de la base no probarían nada: no hay fila que rechazar.
     */
    prisma.$executeRawUnsafe(`
      INSERT INTO "stock_module_setting" ("id","unica","realOpeningEnabled","createdAt","updatedAt")
      VALUES ('stock-module-setting', true, false, now(), now())
      ON CONFLICT ("unica") DO NOTHING
    `),
  ]);
}

/**
 * Construye el AuthUser que reciben los servicios.
 * Es la misma forma que arma la sesión real a partir de la cookie.
 */
export function comoUsuario(datos: {
  id: string;
  email: string;
  name: string;
  branchId: string | null;
  branchName?: string | null;
  roleId: string;
  roleCode: string;
  roleName: string;
  permissions: string[];
  scopeAllBranches: boolean;
}): AuthUser {
  return {
    ...datos,
    branchName: datos.branchName ?? null,
    mustChangePassword: false,
  };
}

export interface Escenario {
  admin: AuthUser;
  operadorDevoto: AuthUser;
  operadorPueyrredon: AuthUser;
  supervisor: AuthUser;
  /** Sintético de pruebas: mira lo económico, pero sólo de su sucursal. No existe en producción. */
  economicoDevoto: AuthUser;
  economicoPueyrredon: AuthUser;
  sucursales: { devoto: string; pueyrredon: string; sanMartin: string };
  proveedorId: string;
  /**
   * Distribución Errecalde, el segundo proveedor.
   *
   * Hace falta porque las pruebas que corren sobre la foto real de Errecalde
   * llegan hasta el guardado, y un comprobante no se puede validar sin
   * proveedor. Sin él, esas pruebas fallaban por una razón que no era la que
   * estaban probando.
   */
  proveedorErrecaldeId: string;
  productos: Record<string, string>;
}

/**
 * Escenario base: los tres locales de Don Ginés, un administrador, dos
 * operadores, un supervisor y el proveedor Los Calvos con sus condiciones.
 */
export async function sembrarEscenario(): Promise<Escenario> {
  const [rolAdmin, rolOperador, rolSupervisor, rolEconomico] = await Promise.all([
    prisma.role.create({
      data: {
        code: 'ADMIN',
        name: 'Administrador',
        permissions: ADMIN_PERMISSIONS,
        scopeAllBranches: true,
        isSystem: true,
      },
    }),
    prisma.role.create({
      data: {
        code: 'OPERADOR',
        name: 'Operador de sucursal',
        permissions: OPERADOR_PERMISSIONS,
        scopeAllBranches: false,
        isSystem: true,
      },
    }),
    prisma.role.create({
      data: {
        code: 'SUPERVISOR',
        name: 'Supervisor',
        permissions: SUPERVISOR_PERMISSIONS,
        scopeAllBranches: true,
      },
    }),
    /*
     * Rol SINTÉTICO de pruebas: mira lo económico, pero sólo de SU sucursal.
     *
     * No existe en la semilla ni en ninguna base real, y el nombre lo dice para que nadie lo
     * confunda con un rol de la operación. Ningún empleado tiene esto: Operador y Cajero no ven
     * nada económico.
     *
     * Existe para poder seguir probando el alcance por sucursal de los informes y de la agenda
     * de pagos. Antes esa prueba usaba al operador, que tenía `informes.ver` y `pagos.ver`; desde
     * que el perfil operativo no los tiene, probar el alcance con él ya no prueba nada —no ve el
     * informe por falta de permiso, no por la sucursal—. El invariante sigue importando, así que
     * se prueba con alguien que sí lo pueda abrir.
     */
    prisma.role.create({
      data: {
        code: 'PRUEBAS_ECONOMICO_SUCURSAL',
        name: 'Sintético de pruebas: económico, una sucursal',
        permissions: SUPERVISOR_PERMISSIONS,
        scopeAllBranches: false,
      },
    }),
  ]);

  const [devoto, pueyrredon, sanMartin] = await Promise.all([
    prisma.branch.create({ data: { code: 'DEVOTO', name: 'Devoto', stockKey: 'devoto' } }),
    prisma.branch.create({ data: { code: 'PUEYRREDON', name: 'Pueyrredón', stockKey: 'pueyrredon' } }),
    prisma.branch.create({ data: { code: 'SAN_MARTIN', name: 'San Martín', stockKey: 'san_martin' } }),
  ]);

  const hash = await hashPassword('PruebasDonGines1');

  /* El orden sigue al del arreglo de abajo, no al del objeto que se devuelve. */
  const [admin, opDevoto, opPueyrredon, economicoDev, economicoPue, supervisor] = await Promise.all([
    prisma.user.create({
      data: { email: 'admin@test.local', name: 'Admin', passwordHash: hash, roleId: rolAdmin.id },
    }),
    prisma.user.create({
      data: {
        email: 'devoto@test.local',
        name: 'Operador Devoto',
        passwordHash: hash,
        roleId: rolOperador.id,
        branchId: devoto.id,
      },
    }),
    prisma.user.create({
      data: {
        email: 'pueyrredon@test.local',
        name: 'Operador Pueyrredón',
        passwordHash: hash,
        roleId: rolOperador.id,
        branchId: pueyrredon.id,
      },
    }),
    prisma.user.create({
      data: {
        email: 'economico.devoto@test.local',
        name: 'Prueba Económico Devoto',
        passwordHash: hash,
        roleId: rolEconomico.id,
        branchId: devoto.id,
      },
    }),
    prisma.user.create({
      data: {
        email: 'economico.pueyrredon@test.local',
        name: 'Prueba Económico Pueyrredón',
        passwordHash: hash,
        roleId: rolEconomico.id,
        branchId: pueyrredon.id,
      },
    }),
    prisma.user.create({
      data: {
        email: 'supervisor@test.local',
        name: 'Supervisor',
        passwordHash: hash,
        roleId: rolSupervisor.id,
      },
    }),
  ]);

  /*
   * La regla general: el tercer nivel de la cadena de marcajes.
   *
   * Se siembra porque en producción existe —la crea la migración— y porque sin
   * ella las pruebas correrían contra un estado que no es el real: los
   * artículos sin marcaje propio caerían en el último recurso del código en vez
   * de en la fila que de verdad los rige.
   */
  await prisma.pricingRule.create({
    data: {
      name: 'Regla general',
      productId: null,
      marginBasis: 'SOBRE_COSTO',
      targetMarginPct: '0.45',
      cashDiscountPct: '0',
      roundingRule: 'NEAREST_100',
      validFrom: EPOCH,
      active: true,
    },
  });

  const proveedor = await prisma.supplier.create({
    data: {
      tradeName: 'Los Calvos',
      legalName: 'Los Calvos S.A.',
      cuit: '30-61234567-9',
      aliases: {
        create: ['Los Calvos', 'LOS CALVOS S.A.'].map((alias) => ({
          alias,
          normalized: normalizeText(alias),
        })),
      },
      paymentTerms: {
        create: {
          termType: 'SAME_DAY',
          days: 0,
          paymentMethod: 'TRANSFERENCIA',
          validFrom: EPOCH,
        },
      },
      taxRules: {
        create: { ivaRate: '0.21', iibbRate: '0.015', otherPerceptions: [], validFrom: EPOCH },
      },
    },
  });

  const errecalde = await prisma.supplier.create({
    data: {
      tradeName: 'Distribución Errecalde',
      legalName: 'Distribución Errecalde S.A.',
      cuit: '30-71780890-4',
      aliases: {
        create: ['Distribución Errecalde', 'DISTRIBUCION ERRECALDE S.A.'].map((alias) => ({
          alias,
          normalized: normalizeText(alias),
        })),
      },
      paymentTerms: {
        create: {
          termType: 'SAME_DAY',
          days: 0,
          paymentMethod: 'TRANSFERENCIA',
          validFrom: EPOCH,
        },
      },
      // Errecalde discrimina las percepciones en el comprobante, así que acá no
      // se configura una tasa: el control las contrasta contra lo impreso.
      taxRules: {
        create: { ivaRate: '0.21', iibbRate: '0', otherPerceptions: [], validFrom: EPOCH },
      },
    },
  });

  const definiciones = [
    ['1001', 'Longaniza corta', 'LONGANIZA CORTA'],
    ['1002', 'Salame Crespón', 'SALAME CRESPON'],
    ['1003', 'Salame Milán', 'SALAME MILAN'],
    ['1004', 'Bondiola al papel', 'BONDIOLA AL PAPEL'],
    ['1005', 'Jamón crudo Parma', 'JAMON CRUDO PARMA'],
    ['1006', 'Jamón cocido', 'JAMON COCIDO'],
    ['1007', 'Jamón cocido Mont-Blanc', 'JAMON COCIDO MONT-BLANC'],
    ['1008', 'Fiambre de pechuga de pollo ahumado y horneado', 'FIAMBRE DE PECHUGA DE POLLO AHUMADO Y HORNEADO'],
    ['1009', 'Fiambre cocido de pata Zur-Linde', 'FIAMBRE COCIDO DE PATA ZUR-LINDE'],
    /*
     * Los dos quesos de la factura de Errecalde.
     *
     * Están en el catálogo con el nombre que usa el negocio y con el alias que
     * imprime el proveedor, que es como se los reconoce. Sin ellos la prueba de
     * regresión del reporte por producto no tendría contra qué asociar y pasaría
     * por la razón equivocada.
     */
    ['2001', 'Queso Sardo bloque Melincué', 'SARDO BLOQUE MELINCUE'],
    ['2002', 'Queso Sardo Don Alfonso', 'SARDO DON ALFONSO'],
    /*
     * El caso de la vinculación código de proveedor ↔ PLU interno.
     *
     * En Don Ginés es el PLU 1211; Errecalde lo factura como ART-00228. Se
     * siembra **sin** el código a propósito: el punto de las pruebas es que la
     * aplicación lo aprenda al confirmar la primera factura y lo use sola en la
     * segunda.
     */
    ['1211', 'Cremoso Punta del Agua', 'CREMOSO PUNTA DEL AGUA'],
  ];

  /** Los quesos del catálogo sembrado: los dos sardos y el cremoso. */
  const esQueso = (codigo: string) => codigo.startsWith('2') || codigo === '1211';

  const productos: Record<string, string> = {};
  for (const [codigo, nombre, alias] of definiciones) {
    // Los códigos 2xxx son los quesos de Errecalde; el resto, de Los Calvos. El
    // alias tiene que colgar del proveedor que lo imprime: un alias de otro
    // proveedor no reconoce nada.
    const deQuien = codigo.startsWith('2') || codigo === '1211' ? errecalde.id : proveedor.id;
    const producto = await prisma.product.create({
      data: {
        internalCode: codigo,
        normalizedName: nombre,
        /*
         * La clasificación real de cada artículo, no una sola para todos.
         *
         * Estaban todos como «Fiambres», incluidos los tres quesos. Con eso, el
         * informe del catálogo público mostraba «Cremoso Punta del Agua →
         * Fiambres» y parecía que el endpoint estaba reclasificando algo. No lo
         * estaba: transmite la categoría guardada tal cual, y lo que estaba mal
         * era el dato sembrado. Un fixture que miente hace perder una tarde
         * buscando un defecto que no existe.
         */
        category: esQueso(codigo) ? 'Quesos' : 'Fiambres',
        purchaseUnit: 'KG',
        saleMode: 'FETEABLE',
        avgPieceWeightKg: '3.000',
        defaultSupplierId: deQuien,
        targetMarginPct: '0.45',
        marginBasis: 'SOBRE_COSTO',
        cashDiscountPct: '0.10',
        roundingRule: 'NEAREST_100',
        aliases: {
          create: {
            supplierId: deQuien,
            // El cremoso arranca sin código: la aplicación lo tiene que aprender.
            supplierCode: codigo === '1211' ? null : codigo,
            alias,
            normalized: normalizeText(alias),
            origin: 'MANUAL',
          },
        },
      },
    });
    productos[codigo] = producto.id;
  }

  const usuario = (
    u: { id: string; email: string; name: string; branchId: string | null; roleId: string },
    rol: { code: string; name: string; permissions: string[]; scopeAllBranches: boolean },
  ) =>
    comoUsuario({
      id: u.id,
      email: u.email,
      name: u.name,
      branchId: u.branchId,
      roleId: u.roleId,
      roleCode: rol.code,
      roleName: rol.name,
      permissions: rol.permissions,
      scopeAllBranches: rol.scopeAllBranches,
    });

  return {
    admin: usuario(admin, rolAdmin),
    operadorDevoto: usuario(opDevoto, rolOperador),
    operadorPueyrredon: usuario(opPueyrredon, rolOperador),
    supervisor: usuario(supervisor, rolSupervisor),
    economicoDevoto: usuario(economicoDev, rolEconomico),
    economicoPueyrredon: usuario(economicoPue, rolEconomico),
    sucursales: { devoto: devoto.id, pueyrredon: pueyrredon.id, sanMartin: sanMartin.id },
    proveedorId: proveedor.id,
    proveedorErrecaldeId: errecalde.id,
    productos,
  };
}
