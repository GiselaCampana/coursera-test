/**
 * Datos para las pruebas end to end.
 *
 * Deja la base en un estado conocido: los tres locales, un administrador, un
 * operador de Devoto, el proveedor Los Calvos y una factura ya confirmada con
 * su pago agendado, para poder ejercitar la confirmación del pago desde la
 * interfaz.
 */
import { PrismaClient } from '@prisma/client';
import { hashPassword } from '../../src/lib/auth/password';
import {
  ADMIN_PERMISSIONS,
  OPERADOR_PERMISSIONS,
  PERMISSIONS,
} from '../../src/lib/auth/permissions';
import { normalizeText } from '../../src/lib/domain/matching';
import { costItems } from '../../src/lib/domain/costing';
import { validateDocument } from '../../src/lib/domain/validation';
import { addDays, arToday } from '../../src/lib/datetime';
import { sembrarLaCompraDeEzra } from '../fixtures/compra-de-ezra';
import { exigirBaseDescartable, exigirBaseDeHomologacion } from '../../src/lib/base-de-pruebas';
import { identidadDeProveedor } from '../fixtures/identidades-de-prueba';

const EPOCH = new Date(Date.UTC(2020, 0, 1));

export const CREDENCIALES = {
  admin: { email: 'admin@e2e.local', password: 'PruebasDonGines1' },
  operador: { email: 'devoto@e2e.local', password: 'PruebasDonGines1' },
  /*
   * Quien puede aprobar unidades de existencia en Stock ERP.
   *
   * Es un usuario aparte del administrador a propósito, y no por comodidad de
   * las pruebas: `stockerp.unidades.configurar` NO viene en el rol
   * administrador de fábrica, así que en la vida real alguien tiene que
   * otorgarlo a una persona nombrada. El sembrado refleja eso.
   *
   * (Esta lista está duplicada en `ayudas.ts`. La duplicación es previa a esta
   * ronda y no la resuelvo acá, pero si se agrega un usuario hay que tocar las
   * dos: descubrirlo cuesta una corrida de Playwright.)
   */
  configurador: { email: 'stockerp@e2e.local', password: 'PruebasDonGines1' },
};

/**
 * **Los mismos datos, dos bases posibles, dos guardas distintas.**
 *
 * Este sembrado empieza con un TRUNCATE, y no lo corre sólo una persona mirando
 * contra qué base apunta: lo corre `npm run e2e:seed`, lo corre el preparador de
 * las end to end, lo corre CI y lo corre el arranque de la vista previa
 * hospedada, siempre con la variable de entorno que tenga cargada.
 *
 * Por eso hay DOS puntos de entrada y cada uno nombra su clase de base:
 *
 *  * `sembrar()` — para las pruebas. Exige una base **descartable**: «test» o
 *    «e2e». Rechaza la demo, que está desplegada;
 *  * `sembrarParaHomologacion()` — para la demo hospedada. Exige una base cuyo
 *    nombre contenga **«demo»**, y nada más.
 *
 * La lógica es la misma función; lo único que cambia es qué base se acepta. Una
 * variable de entorno que aflojara la guarda habría sido menos código y otra
 * palanca que alguien puede dar vuelta sin querer.
 *
 * HALLAZGO de la fase 8, y es una corrección de la fase 5: acá decía que «la
 * vista previa hospedada corre `npm run db:seed`, que es `prisma/seed.ts` y usa
 * upserts». **Es falso.** Eso lo corre PRODUCCIÓN, en su `buildCommand`. La
 * vista previa corre este archivo en su `startCommand`, y con la guarda
 * estrecha puesta en la fase 5 habría dejado de arrancar en cuanto la demo
 * avanzara: `migrate deploy` aplica las migraciones, el sembrado aborta y
 * `next start` no llega a correr. La afirmación equivocada es la que mantuvo el
 * choque invisible.
 */
export async function sembrar() {
  exigirBaseDescartable();
  await correrSembrado();
}

/** El sembrado de la demo hospedada. Sólo contra una base «demo». */
export async function sembrarParaHomologacion() {
  exigirBaseDeHomologacion();
  await correrSembrado();
}

async function correrSembrado() {
  // El cliente se construye acá adentro, no al importar el módulo: quien llama
  // necesita poder cargar antes las variables de entorno de las pruebas.
  const prisma = new PrismaClient();
  try {
    await sembrarCon(prisma);
  } finally {
    await prisma.$disconnect();
  }
}

async function sembrarCon(prisma: PrismaClient) {
  /*
   * El libro del Stock ERP es inmutable por disparador, y eso incluye TRUNCATE:
   * es la forma más rápida de perder un inventario. El TRUNCATE de abajo va en
   * cascada sobre `products` y `branches`, así que lo alcanza por las claves
   * foráneas.
   *
   * Se resuelve en una sola transacción y en este orden: la función guardada
   * comprueba el nombre de la base **antes** de borrar nada —si no fuera una de
   * pruebas, aborta ahí y no se llega a bajar ningún disparador—, después baja
   * el de TRUNCATE el mínimo tiempo posible, y al final lo repone.
   */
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
  ]);

  const [rolAdmin, rolOperador, rolConfigurador] = await Promise.all([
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
    /*
     * El rol que SÍ puede configurar unidades de Stock ERP.
     *
     * Existe porque el permiso no viene en el administrador: para aprobar una
     * unidad de existencia hay que habérselo dado a alguien con nombre. Este
     * rol es esa concesión, hecha a mano, igual que en producción.
     */
    prisma.role.create({
      data: {
        code: 'STOCKERP_CONFIG',
        name: 'Configurador de Stock ERP',
        permissions: [
          ...ADMIN_PERMISSIONS,
          PERMISSIONS.STOCKERP_UNIDADES_CONFIGURAR,
          /* Fase 3: preparar, contar, decidir qué se maneja y confirmar. */
          PERMISSIONS.STOCKERP_APERTURA_PREPARAR,
          PERMISSIONS.STOCKERP_ACTIVACION_HABILITAR,
          PERMISSIONS.STOCKERP_APERTURA_CONFIRMAR,
          /*
           * Fase 4: confirmar recepciones.
           *
           * Sólo `recepcion.confirmar`, porque es el sensible y por eso no viene
           * en `ADMIN_PERMISSIONS`: acá se otorga a mano, que es exactamente lo
           * que habrá que hacer en producción el día que se habiliten.
           * `recepcion.preparar` no hace falta nombrarlo —no es sensible y ya
           * viene arriba—, y el administrador sigue SIN el de confirmar, que es
           * lo que permite comprobar que la puerta está cerrada.
           */
          PERMISSIONS.STOCKERP_RECEPCION_CONFIRMAR,
          /*
           * Encender y apagar las partes del módulo.
           *
           * Es sensible y tampoco viene en `ADMIN_PERMISSIONS`. Se otorga acá
           * para poder ejercitar en el navegador la pantalla de interruptores,
           * que es donde el módulo se pone en marcha. El administrador de
           * fábrica sigue sin él, y eso es lo que permite comprobar que a él
           * la pantalla le dice que no.
           */
          PERMISSIONS.STOCKERP_MODULO_CONFIGURAR,
          /*
           * Fase 6: despachar y recibir traslados.
           *
           * Los dos son sensibles y por eso tampoco vienen en
           * `ADMIN_PERMISSIONS`. Se otorgan acá a mano, igual que el de
           * recepciones, y el administrador de fábrica sigue sin ellos: eso es
           * lo que permite comprobar en el navegador que la puerta está cerrada.
           *
           * `traslado.preparar` no hace falta nombrarlo: no es sensible y ya
           * entra con los permisos del administrador.
           */
          PERMISSIONS.STOCKERP_TRASLADO_DESPACHAR,
          PERMISSIONS.STOCKERP_TRASLADO_RECIBIR,
          /*
           * Fase 7: mermar, ajustar y reversar.
           *
           * Los tres son sensibles y ninguno viene en `ADMIN_PERMISSIONS`: una
           * merma baja un inventario sin comprobante, un ajuste reinterpreta lo
           * contado y una reversión deja dos asientos que se cancelan. Se
           * otorgan acá a mano, con nombre, igual que habrá que hacerlo en
           * producción.
           *
           * `recuento.preparar` no hace falta nombrarlo: contar no escribe el
           * libro, no es sensible y ya entra con los permisos del
           * administrador. Eso es lo que permite comprobar en el navegador que
           * el administrador de fábrica puede contar la góndola y NO puede
           * confirmar el ajuste que surge de esa cuenta.
           */
          PERMISSIONS.STOCKERP_MERMA,
          PERMISSIONS.STOCKERP_AJUSTE,
          PERMISSIONS.STOCKERP_REVERSAR,
        ],
        scopeAllBranches: true,
      },
    }),
  ]);

  /*
   * La regla general de marcajes: el tercer nivel de la cadena.
   *
   * Se siembra con el mismo valor que crea la migración en producción, así que
   * el navegador ve el estado real: una regla general cargada, que rige sólo
   * donde el artículo y su familia no dicen nada.
   */
  await prisma.pricingRule.create({
    data: {
      name: 'Regla general',
      productId: null,
      marginBasis: 'SOBRE_COSTO',
      targetMarginPct: '0.45',
      cashDiscountPct: '0',
      roundingRule: 'NEAREST_100',
      validFrom: new Date('2020-01-01T00:00:00Z'),
      active: true,
    },
  });

  const [devoto] = await Promise.all([
    prisma.branch.create({ data: { code: 'DEVOTO', name: 'Devoto', stockKey: 'devoto' } }),
    prisma.branch.create({ data: { code: 'PUEYRREDON', name: 'Pueyrredón', stockKey: 'pueyrredon' } }),
    prisma.branch.create({ data: { code: 'SAN_MARTIN', name: 'San Martín', stockKey: 'san_martin' } }),
    /*
     * Dos sucursales sólo para las recepciones, una por proyecto de Playwright.
     *
     * HALLAZGO heredado de la fase 3: escritorio e iPhone corren contra la
     * MISMA base, uno después del otro, y una recepción es irreversible por
     * diseño. Sin una sucursal por proyecto, el segundo encontraría el
     * comprobante ya recibido y fallaría por interferencia, no por un defecto.
     *
     * Los nombres empiezan con «Recepciones» para que Devoto siga siendo la
     * primera opción de los selectores de sucursal, que es de donde la sacan
     * otras pruebas.
     */
    prisma.branch.create({
      data: { code: 'RECEP_IPHONE', name: 'Recepciones (teléfono)', stockKey: 'recep_iphone' },
    }),
    prisma.branch.create({
      data: { code: 'RECEP_ESCRITORIO', name: 'Recepciones (escritorio)', stockKey: 'recep_escritorio' },
    }),
    /*
     * Dos sucursales más, para los traslados de la fase 6.
     *
     * Hacen falta DOS porque un traslado necesita origen y destino, y no se
     * pueden reusar las de recepciones: recibir un traslado en una de ellas le
     * cambiaría el saldo al escenario de la fase 4, que afirma números exactos.
     * Ese error ya se cometió una vez con el sembrado retroactivo.
     *
     * Las comparten los dos proyectos de Playwright, y no hay interferencia
     * porque cada proyecto mueve SU artículo: los saldos son por artículo y
     * sucursal, así que el traslado del teléfono y el del escritorio no se
     * pisan.
     */
    prisma.branch.create({
      data: { code: 'TRASLADO_ORIGEN', name: 'Traslados (origen)', stockKey: 'traslado_origen' },
    }),
    prisma.branch.create({
      data: { code: 'TRASLADO_DESTINO', name: 'Traslados (destino)', stockKey: 'traslado_destino' },
    }),
    /*
     * Y las sucursales donde se practican las correcciones de la fase 7.
     *
     * Aparte de las de traslados a propósito: una merma y un recuento cambian el
     * saldo, y si compartieran sucursal y artículo con los traslados, una prueba
     * le movería el piso a la otra.
     *
     * Acá hay **una sucursal por proyecto** de Playwright, no una compartida con
     * un artículo para cada uno como en los traslados. La razón es una regla del
     * negocio: un recuento correctivo es de la SUCURSAL y sólo puede haber uno
     * abierto a la vez —dos contarían la misma góndola dos veces—. Con una
     * sucursal compartida, un recuento abierto en el teléfono le cerraría la
     * puerta al escritorio.
     */
    prisma.branch.create({
      data: {
        code: 'CORRECCIONES_A',
        name: 'Correcciones (teléfono)',
        stockKey: 'correcciones_a',
      },
    }),
    prisma.branch.create({
      data: {
        code: 'CORRECCIONES_B',
        name: 'Correcciones (escritorio)',
        stockKey: 'correcciones_b',
      },
    }),
  ]);

  const hash = await hashPassword(CREDENCIALES.admin.password);
  const admin = await prisma.user.create({
    data: {
      email: CREDENCIALES.admin.email,
      name: 'Ana Administradora',
      passwordHash: hash,
      roleId: rolAdmin.id,
    },
  });
  await prisma.user.create({
    data: {
      email: CREDENCIALES.configurador.email,
      name: 'Carla Configuradora',
      passwordHash: hash,
      roleId: rolConfigurador.id,
    },
  });
  await prisma.user.create({
    data: {
      email: CREDENCIALES.operador.email,
      name: 'Osvaldo Operador',
      passwordHash: hash,
      roleId: rolOperador.id,
      branchId: devoto.id,
    },
  });

  /*
   * Las identidades de los proveedores salen de `identidadDeProveedor`, que en
   * el servicio de homologación devuelve identidades inventadas. Allá los
   * eventos salen hacia Contabilidad y no puede viajar el CUIT de una empresa
   * real; acá y en el entorno de lectura no cambia nada.
   */
  const uno = identidadDeProveedor('uno');
  const dos = identidadDeProveedor('dos');

  const proveedor = await prisma.supplier.create({
    data: {
      tradeName: uno.tradeName,
      legalName: uno.legalName,
      cuit: uno.cuit,
      aliases: {
        create: { alias: uno.tradeName, normalized: normalizeText(uno.tradeName) },
      },
      paymentTerms: {
        create: { termType: 'SAME_DAY', days: 0, paymentMethod: 'TRANSFERENCIA', validFrom: EPOCH },
      },
      taxRules: {
        create: { ivaRate: '0.21', iibbRate: '0.015', otherPerceptions: [], validFrom: EPOCH },
      },
    },
  });

  // El segundo proveedor, para la prueba de aceptación con la foto real: se lo
  // da de alta con su CUIT, que es por donde lo reconoce la lectura. Con
  // identidades sintéticas la lectura deja de reconocerlo, que es exactamente
  // lo que se busca en homologación.
  const errecalde = await prisma.supplier.create({
    data: {
      tradeName: dos.tradeName,
      legalName: dos.legalName,
      cuit: dos.cuit,
      aliases: {
        create: {
          alias: dos.tradeName,
          normalized: normalizeText(dos.tradeName),
        },
      },
      paymentTerms: {
        create: { termType: 'DAYS', days: 30, paymentMethod: 'TRANSFERENCIA', validFrom: EPOCH },
      },
      taxRules: {
        // Las percepciones de este proveedor son montos por comprobante, no una
        // alícuota: se toman de lo impreso.
        create: { ivaRate: '0.21', iibbRate: '0', otherPerceptions: [], validFrom: EPOCH },
      },
    },
  });

  /*
   * Dos artículos de la factura de Errecalde, para la prueba de punta a punta.
   *
   * Sin ellos el circuito posterior a la validación no se puede probar: una
   * factura cuyos renglones no se asocian a ningún artículo no deja costos en
   * Precios ni kilos por producto en Compras, y la prueba pasaría por no tener
   * nada contra qué comparar.
   *
   * Van uno de cada tipo a propósito. El queso trae su alias, así que lo
   * reconoce la aplicación sola; el tomate no, y hay que elegirle el PLU a
   * mano en la revisión. Las dos formas de asociar tienen que terminar en lo
   * mismo del otro lado.
   */
  /*
   * Una familia con dos artículos: uno que hereda su marcaje y otro que tiene
   * el suyo. Es el escenario mínimo donde la herencia se puede ver funcionar y
   * fallar: si la familia pisara al que tiene marcaje propio, se notaría.
   */
  const quesos = await prisma.productFamily.create({
    data: { name: 'Quesos', normalized: 'quesos' },
  });

  await prisma.product.create({
    data: {
      familyId: quesos.id,
      internalCode: '2001',
      normalizedName: 'Queso Sardo bloque Melincué',
      category: 'Quesos',
      purchaseUnit: 'KG',
      saleMode: 'FETEABLE',
      avgPieceWeightKg: '4.000',
      defaultSupplierId: errecalde.id,
      targetMarginPct: '0.45',
      marginBasis: 'SOBRE_COSTO',
      cashDiscountPct: '0.10',
      roundingRule: 'NEAREST_100',
      aliases: {
        create: {
          supplierId: errecalde.id,
          // Con el código del proveedor: así se reconoce por identificación y
          // no por cómo haya salido la descripción del OCR, que es
          // precisamente para lo que sirve haber aprendido el código.
          supplierCode: 'ART-00758',
          alias: 'SARDO BLOQUE MELINCUE',
          normalized: normalizeText('SARDO BLOQUE MELINCUE'),
          origin: 'MANUAL',
        },
      },
    },
  });

  await prisma.product.create({
    data: {
      internalCode: '2002',
      normalizedName: 'Tomate en botella',
      category: 'Conservas',
      purchaseUnit: 'UNIT',
      saleMode: 'AL_CORTE',
      defaultSupplierId: errecalde.id,
      targetMarginPct: '0.35',
      marginBasis: 'SOBRE_COSTO',
      cashDiscountPct: '0.10',
      roundingRule: 'NEAREST_100',
    },
  });

  /*
   * El cremoso: PLU 1211, el único artículo cuya correspondencia con Errecalde
   * está confirmada por la usuaria (ART-00228 → 1211).
   *
   * Está acá porque es el artículo sobre el que se prueban los marcajes
   * específicos. Sin él, la pantalla de Productos no tiene nada que editar y la
   * prueba falla por falta de dato, no por un defecto de la aplicación.
   */
  const cremoso = await prisma.product.create({
    data: {
      familyId: quesos.id,
      internalCode: '1211',
      normalizedName: 'Cremoso Punta del Agua',
      category: 'Quesos',
      purchaseUnit: 'KG',
      saleMode: 'AL_CORTE',
      avgPieceWeightKg: '4.000',
      defaultSupplierId: errecalde.id,
      targetMarginPct: '0.45',
      marginBasis: 'SOBRE_COSTO',
      cashDiscountPct: '0.10',
      roundingRule: 'NEAREST_100',
      aliases: {
        create: {
          supplierId: errecalde.id,
          supplierCode: 'ART-00228',
          alias: 'CREMOSO PUNTA DEL AGUA',
          normalized: normalizeText('CREMOSO PUNTA DEL AGUA'),
          origin: 'MANUAL',
        },
      },
    },
  });

  /*
   * Un costo para el cremoso.
   *
   * La pantalla de Precios sólo deja configurar marcajes de los artículos que
   * tienen una compra: sin esto, el único artículo configurable sería un
   * feteable y no habría forma de probar en el navegador que un producto al
   * corte muestra sus cuatro campos —kilo, horma digital, horma efectivo y caja
   * efectivo— y ninguno de los feteables.
   *
   * 1000 el kilo, que con el 45 % propio del artículo da números redondos.
   */
  await prisma.costHistory.create({
    data: {
      productId: cremoso.id,
      supplierId: errecalde.id,
      branchId: devoto.id,
      date: new Date('2026-08-20T12:00:00Z'),
      unitNetPrice: '1000',
      unitCost: '1000',
    },
  });

  /*
   * Un artículo que se vende entero, para poder aprobarle precio por unidad.
   *
   * Se compra por unidad, no tiene peso con el cual pasarlo a kilos y se
   * identifica por código de barras: las tres cosas juntas son lo que hace que
   * `suggestPricesFor` lo reconozca como vendido entero. Sin uno así en el
   * escenario, la pantalla de Precios no tiene a quién mostrarle el precio por
   * unidad y la prueba pasaría sin haber ejercitado nada.
   */
  const maple = await prisma.product.create({
    data: {
      internalCode: '3001',
      normalizedName: 'Maple de huevos',
      category: 'Almacén',
      purchaseUnit: 'UNIT',
      purchaseUnitWeightKg: null,
      usesPlu: false,
      barcode: '7790001000019',
      saleMode: 'FETEABLE',
      targetMarginPct: '0.45',
      marginBasis: 'SOBRE_COSTO',
      cashDiscountPct: '0.10',
      roundingRule: 'NEAREST_100',
    },
  });

  // $1.500 el maple, que con el 45 % da $2.175 justos.
  await prisma.costHistory.create({
    data: {
      productId: maple.id,
      branchId: devoto.id,
      date: new Date('2026-08-20T12:00:00Z'),
      unitNetPrice: '1500',
      unitCost: '1500',
    },
  });

  const producto = await prisma.product.create({
    data: {
      internalCode: '1001',
      normalizedName: 'Longaniza corta',
      category: 'Embutidos',
      purchaseUnit: 'KG',
      saleMode: 'FETEABLE',
      avgPieceWeightKg: '0.350',
      defaultSupplierId: proveedor.id,
      targetMarginPct: '0.45',
      marginBasis: 'SOBRE_COSTO',
      cashDiscountPct: '0.10',
      roundingRule: 'NEAREST_100',
    },
  });

  /**
   * Crea un comprobante confirmado con su informe de control, su movimiento de
   * compra y su pago agendado. El informe se calcula con las mismas funciones
   * que usa la aplicación, así que el semáforo de la pantalla es el real.
   */
  async function crearComprobante(opciones: {
    numero: string;
    fecha: Date;
    kilos: string;
    precio: string;
  }) {
    const bruto = Number(opciones.kilos) * Number(opciones.precio);
    const printed = {
      grossSubtotal: bruto.toFixed(2),
      discountTotal: (bruto * 0.14).toFixed(2),
      netTotal: (bruto - Number((bruto * 0.14).toFixed(2))).toFixed(2),
      ivaTotal: ((bruto - Number((bruto * 0.14).toFixed(2))) * 0.21).toFixed(2),
      perceptionsTotal: ((bruto - Number((bruto * 0.14).toFixed(2))) * 0.015).toFixed(2),
      total: '0',
      lineCount: 1,
      netWeightKg: opciones.kilos,
    };
    printed.total = (
      Number(printed.netTotal) +
      Number(printed.ivaTotal) +
      Number(printed.perceptionsTotal)
    ).toFixed(2);

    const items = costItems(
      [
        {
          lineNumber: 1,
          supplierCode: '1001',
          description: 'LONGANIZA CORTA',
          quantity: opciones.kilos,
          unit: 'KG',
          unitNetPrice: opciones.precio,
          // El importe del renglón va impreso en el comprobante, como en
          // cualquier factura: es contra ese número que el control verifica la
          // cantidad. Sin él, el renglón no queda controlado y el semáforo no
          // puede ponerse en verde.
          grossSubtotal: bruto.toFixed(2),
          discountPct: '0.14',
          ivaRate: '0.21',
        },
      ],
      {
        netTotal: printed.netTotal,
        ivaTotal: printed.ivaTotal,
        perceptionsTotal: printed.perceptionsTotal,
      },
    );

    const informe = validateDocument({
      items,
      printed,
      supplierRules: { ivaRate: '0.21', iibbRate: '0.015' },
      attempts: 1,
    });

    const item = items[0];
    const documento = await prisma.document.create({
      data: {
        branchId: devoto.id,
        supplierId: proveedor.id,
        docType: 'FACTURA',
        letter: 'A',
        pointOfSale: '0010',
        number: opciones.numero,
        fullNumber: `0010-${opciones.numero}`,
        issueDate: opciones.fecha,
        grossSubtotal: printed.grossSubtotal,
        discountTotal: printed.discountTotal,
        netTotal: printed.netTotal,
        ivaTotal: printed.ivaTotal,
        perceptionsTotal: printed.perceptionsTotal,
        total: printed.total,
        printedLineCount: 1,
        printedNetWeightKg: opciones.kilos,
        status: 'VALIDADO',
        checkState: informe.state,
        checkReport: informe as unknown as object,
        dedupeKey: 'ACTIVE',
        appliedTermType: 'SAME_DAY',
        appliedTermDays: 0,
        appliedPaymentMethod: 'TRANSFERENCIA',
        appliedIvaRate: '0.21',
        appliedIibbRate: '0.015',
        appliedDueDate: opciones.fecha,
        createdById: admin.id,
        validatedById: admin.id,
        validatedAt: new Date(),
        items: {
          create: {
            lineNumber: 1,
            supplierCode: '1001',
            description: 'LONGANIZA CORTA',
            quantity: item.quantity.toString(),
            unit: 'KG',
            unitNetPrice: item.unitNetPrice.toString(),
            grossSubtotal: item.grossSubtotal.toString(),
            discountPct: item.discountPct.toString(),
            discountAmount: item.discountAmount.toString(),
            netAmount: item.netAmount.toString(),
            ivaRate: '0.21',
            ivaAmount: item.ivaAmount.toString(),
            perceptionAmount: item.perceptionAmount.toString(),
            totalCost: item.totalCost.toString(),
            unitCost: item.unitCost.toString(),
            productId: producto.id,
            matchMethod: 'ALIAS',
          },
        },
        taxLines: {
          create: [
            {
              kind: 'IVA',
              label: 'IVA 21 %',
              rate: '0.21',
              base: printed.netTotal,
              amount: printed.ivaTotal,
            },
            {
              kind: 'PERCEPCION',
              label: 'Percepción IIBB 1,5 %',
              rate: '0.015',
              base: printed.netTotal,
              amount: printed.perceptionsTotal,
            },
          ],
        },
        paymentSchedule: {
          create: {
            dueDate: opciones.fecha,
            plannedAmount: printed.total,
            plannedPaymentMethod: 'TRANSFERENCIA',
            paidAmount: '0',
            // El estado real lo recalcula la aplicación al consultar la agenda.
            status: 'AGENDADO',
          },
        },
      },
      include: { items: true },
    });

    await prisma.purchaseMovement.create({
      data: {
        documentId: documento.id,
        documentItemId: documento.items[0].id,
        productId: producto.id,
        supplierId: proveedor.id,
        branchId: devoto.id,
        date: opciones.fecha,
        description: 'LONGANIZA CORTA',
        quantity: item.quantity.toString(),
        unit: 'KG',
        unitNetPrice: item.unitNetPrice.toString(),
        discountAmount: item.discountAmount.toString(),
        netAmount: item.netAmount.toString(),
        ivaAmount: item.ivaAmount.toString(),
        perceptionAmount: item.perceptionAmount.toString(),
        totalCost: item.totalCost.toString(),
        unitCost: item.unitCost.toString(),
      },
    });

    await prisma.costHistory.create({
      data: {
        productId: producto.id,
        supplierId: proveedor.id,
        branchId: devoto.id,
        documentId: documento.id,
        date: opciones.fecha,
        unitNetPrice: item.unitNetPrice.toString(),
        unitCost: item.unitCost.toString(),
      },
    });

    return documento;
  }

  // Una factura vencida, para confirmarle el pago desde la pantalla de Pagos…
  await crearComprobante({
    numero: '00212356',
    fecha: new Date(Date.UTC(2026, 7, 14)),
    kilos: '16.10',
    precio: '16037',
  });

  // …y otra agendada para dentro de unos días, para que las pruebas que sólo
  // miran la agenda no dependan de si otra prueba ya confirmó la primera.
  await crearComprobante({
    numero: '00212400',
    fecha: addDays(arToday(), 4),
    kilos: '8.50',
    precio: '16037',
  });

  /*
   * Y un comprobante cuya LECTURA NO ALCANZÓ: en revisión y sin un solo renglón.
   *
   * Es el caso de las dos fotos de Los Calvos, que el OCR no recupera. Va
   * sembrado porque es la mitad del módulo que esta etapa vino a cerrar: sin un
   * comprobante así en la demo, la carga manual no se puede ni mirar ni probar.
   *
   * Sin renglones, sin proveedor y sin totales, que es exactamente lo que
   * queda cuando no se pudo leer nada. Lo único que tiene es su imagen, igual
   * que en la realidad.
   */
  const sinLeer = await prisma.document.create({
    data: {
      branchId: devoto.id,
      /*
       * El proveedor sí se identificó —el CUIT del membrete se leyó— y la tabla
       * no. Es el caso realista y además hace la fila inconfundible en el
       * listado: «Los Calvos» + «sin número» no lo produce ningún otro
       * comprobante sembrado ni ninguna otra prueba.
       */
      supplierId: proveedor.id,
      docType: 'FACTURA',
      pointOfSale: '',
      number: '',
      fullNumber: '',
      status: 'REQUIERE_REVISION',
      checkState: 'PENDIENTE',
      createdById: admin.id,
    },
  });
  await prisma.ocrAttempt.create({
    data: {
      documentId: sinLeer.id,
      attemptNumber: 1,
      stage: 'FULL',
      strategy: 'completo',
      provider: 'tesseract',
      model: 'spa',
      success: true,
      startedAt: new Date(),
      finishedAt: new Date(),
      durationMs: 9000,
      recognizedText:
        'LOS CALVOS S.A. ... texto ilegible, la tabla no se pudo recortar ... 0010-00212356',
      rawResponse: { paginas: [] },
    },
  });

  /*
   * La compra de Ezra, sin confirmar, para la vista previa.
   *
   * Va acá y no en la prueba porque la pantalla se mira en el navegador con
   * estos mismos datos: lo que prueba Playwright y lo que abre una persona
   * tienen que ser la misma compra, o una de las dos cosas no significa nada.
   *
   * Deja dos comprobantes —uno que se puede aplicar y otro frenado— porque lo
   * que hay que poder ver es la diferencia.
   */
  await sembrarLaCompraDeEzra(prisma, { sucursalId: devoto.id, autorId: admin.id });

  /*
   * Cuatro artículos con unidad de existencia aprobada, para Stock ERP.
   *
   * Sin esto, TODAS las líneas de una apertura nacen bloqueadas por falta de
   * unidad y no hay nada que contar: las pruebas del conteo no tendrían sobre
   * qué correr, y las capturas mostrarían un tablero de un solo color.
   *
   * Se aprueban cuatro y no todos a propósito. El tablero realista de una
   * apertura tiene las dos cosas —artículos listos para contar y artículos
   * todavía sin unidad— y esa mezcla es justamente lo que la pantalla tiene
   * que saber mostrar.
   *
   * El CUARTO existe por una razón concreta, y conviene dejarla escrita porque
   * ya costó dos pruebas en rojo: los ingresos retroactivos de la fase 5
   * necesitan un artículo PROPIO. Cuando se asentaban sobre el primero, le
   * movían el saldo de 10 a 12 y la vista previa de la fase 4 —que afirma 10 y
   * 12,5— pasaba a fallar. Un sembrado nuevo no debe correrle el piso al
   * escenario de otra fase; le agrega el suyo.
   *
   * Además es de unidad UNIT, mientras los tres primeros son KG: así el tablero
   * tiene dos unidades incompatibles de verdad y la regla de no sumarlas juntas
   * se ejercita sobre datos que la violarían si estuviera mal.
   *
   * La aprobación se escribe acá directamente, con `approvedById`, porque es
   * sembrado: el camino con permiso y doble confirmación lo ejercitan las
   * pruebas de la fase 2.
   */
  const paraContar = await prisma.product.findMany({
    where: { active: true },
    orderBy: { internalCode: 'asc' },
    take: 4,
  });
  for (const p of paraContar) {
    await prisma.productStockConfig.create({
      data: {
        productId: p.id,
        stockUnit: p.purchaseUnit === 'UNIT' ? 'UNIT' : 'KG',
        status: 'APROBADA',
        approvedById: admin.id,
        approvedAt: new Date('2026-09-22T12:00:00Z'),
        notes: 'Sembrado para las pruebas de apertura.',
      },
    });
  }

  await sembrarLasRecepciones(prisma, admin.id, proveedor.id);
  await sembrarLosTraslados(prisma, admin.id);
  await sembrarLasCorrecciones(prisma, admin.id);

  console.log('Datos de prueba listos.');
}

/* ========================================================================== *
 * Stock ERP, fase 4: lo que hace falta para poder recibir en el navegador
 * ========================================================================== */

/**
 * Deja las dos sucursales de recepción inauguradas y con comprobantes que
 * cubren los cuatro casos que la pantalla tiene que saber separar.
 *
 * La apertura se escribe con los SERVICIOS de la fase 3, no a mano: así el
 * estado sembrado es exactamente el que produce el camino real —con su
 * operación, su libro y sus saldos— y no una imitación que algún disparador
 * aceptaría pero que no se parece a lo que ve un local.
 *
 * Todas las aperturas son ficticias. El interruptor de aperturas reales sigue
 * apagado, y el de recepciones reales también: lo que se prueba en el navegador
 * es la pantalla, no si se puede mover un inventario de verdad.
 */
async function sembrarLasRecepciones(prisma: PrismaClient, adminId: string, proveedorId: string) {
  /*
   * La apertura se escribe acá directamente, igual que las unidades aprobadas
   * unas líneas más arriba y por la misma razón: esto es SEMBRADO. El camino
   * con permisos, conteo y doble confirmación lo ejercitan las pruebas de la
   * fase 3, que es donde ese camino significa algo.
   *
   * (Además no habría alternativa: los servicios importan `server-only`, que
   * revienta fuera de Next. El sembrador corre con tsx.)
   *
   * Lo que sí se respeta al pie de la letra son las reglas de la base: el
   * movimiento lleva el `txId` de ESTA transacción porque el disparador del
   * saldo lo exige, la sesión queda completa porque el CHECK lo exige, y la
   * apertura es ficticia porque el interruptor de aperturas reales está
   * apagado y así se queda.
   */
  /*
   * 20:30 hora argentina del 5 de septiembre.
   *
   * Va ANTES del día que fija `APP_FAKE_TODAY` (2026-09-10) a propósito: la
   * pantalla propone «ahora» como fecha de recepción, y si el corte fuera
   * posterior TODA recepción caería en «ya estaba contada en la apertura» y el
   * caso normal no se podría ver nunca. Una sucursal se inaugura y después
   * recibe; el sembrado tiene que reflejar ese orden.
   */
  const CORTE = new Date('2026-09-05T23:30:00.000Z');

  /* Los que tienen unidad aprobada, que son los únicos que se pueden contar. */
  const contables = await prisma.product.findMany({
    where: { stockConfig: { status: 'APROBADA' } },
    orderBy: { internalCode: 'asc' },
  });
  if (contables.length < 4) {
    throw new Error(
      `El sembrado de recepciones necesita cuatro artículos con unidad aprobada y encontró ${contables.length}. ` +
        'Cada uno cumple un papel distinto y no son intercambiables: mirá los comentarios de abajo.',
    );
  }
  /*
   * Cada artículo tiene un papel, y se nombran para que se vea.
   *
   * Indexar `contables` en el lugar de uso ya hizo daño una vez: los ingresos
   * retroactivos apuntaban a `contables[0]` y le movieron el saldo al escenario
   * de la vista previa de la fase 4. Con nombres, pisar el artículo de otra fase
   * deja de ser un descuido invisible.
   */
  const [conSaldo, elSegundo, contadoEnCero, paraLasDosLineasDeTiempo] = contables;
  /* Uno sin unidad aprobada: es el que deja una recepción bloqueada. */
  const sinUnidad = await prisma.product.findFirstOrThrow({
    where: { active: true, stockConfig: null },
    orderBy: { internalCode: 'asc' },
  });

  for (const codigo of ['RECEP_IPHONE', 'RECEP_ESCRITORIO']) {
    const sucursal = await prisma.branch.findFirstOrThrow({ where: { code: codigo } });

    await prisma.$transaction(async (tx) => {
      const operacion = await tx.stockOperation.create({
        data: {
          operationKey: `apertura:${sucursal.id}`,
          kind: 'ACTIVACION',
          contentHash: `sembrado:${sucursal.code}`,
          branchId: sucursal.id,
          requestedById: adminId,
          movementCount: contables.length,
        },
      });

      const sesion = await tx.stockCountSession.create({
        data: {
          branchId: sucursal.id,
          name: `Apertura de ${sucursal.name}`,
          status: 'BORRADOR',
          cutoffAt: CORTE,
          catalogSnapshotAt: CORTE,
          ficticia: true,
          createdById: adminId,
        },
      });

      for (const p of contables) {
        const cfg = await tx.productStockConfig.findUniqueOrThrow({ where: { productId: p.id } });
        const unidad = cfg.stockUnit!;
        /*
         * Uno de los cuatro queda contado en cero: mezcla realista, y es el
         * único CERO_CONFIRMADO del tablero.
         *
         * Se elige por nombre y no por posición («el último») a propósito: con
         * la posición, agregar un artículo al final le cambiaba el papel sin
         * que nadie lo notara, y la prueba que exige un cero confirmado se
         * quedaba sin sujeto.
         */
        const cantidad = p.id === contadoEnCero.id ? '0' : '10';

        const activacion = await tx.productStockActivation.create({
          data: {
            productId: p.id,
            branchId: sucursal.id,
            state: 'LISTO_PARA_CONTAR',
            sessionId: sesion.id,
            countedQuantity: cantidad,
            countedUnit: unidad,
            countedById: adminId,
            countedAt: CORTE,
          },
        });

        const movId = `${operacion.id}-${p.id}`;
        await tx.$executeRaw`
          INSERT INTO "stock_ledger"
            ("id","txId","productId","pluHistorico","branchId","type","direction",
             "quantity","unit","effectiveAt","operationId","userId","idempotencyKey",
             "balanceAfterSeq","reason","createdAt")
          VALUES (${movId}, txid_current(), ${p.id}, ${p.internalCode}, ${sucursal.id},
                  'OPENING_BALANCE'::"StockMovementType", 'IN'::"StockDirection",
                  ${cantidad}::numeric, ${unidad}::"StockUnit", ${CORTE}, ${operacion.id},
                  ${adminId}, ${`apertura:${sucursal.id}:${p.id}`},
                  ${cantidad}::numeric, 'Apertura de existencias', now())`;

        await tx.stockBalance.create({
          data: {
            productId: p.id,
            branchId: sucursal.id,
            quantity: cantidad,
            unit: unidad,
            lastLedgerId: movId,
            lastOperationId: operacion.id,
            openingSource: 'APERTURA',
          },
        });

        await tx.productStockActivation.update({
          where: { id: activacion.id },
          data: {
            state: 'ACTIVO',
            cutoffAt: CORTE,
            openingLedgerId: movId,
            activatedById: adminId,
            activatedAt: CORTE,
          },
        });
      }

      /*
       * El resto del catálogo queda «no se maneja acá», con su motivo. No es
       * relleno: una sucursal que no trabaja un artículo es un estado real, y
       * sin él la apertura quedaría incompleta y el CHECK la rechazaría.
       */
      const resto = await tx.product.findMany({
        where: { active: true, id: { notIn: contables.map((c) => c.id) } },
        select: { id: true },
      });
      for (const p of resto) {
        await tx.productStockActivation.create({
          data: {
            productId: p.id,
            branchId: sucursal.id,
            state: 'NO_SE_MANEJA',
            sessionId: sesion.id,
            reason: 'Esta sucursal no trabaja este artículo.',
            activatedById: adminId,
            activatedAt: CORTE,
          },
        });
      }

      await tx.stockCountSession.update({
        where: { id: sesion.id },
        data: {
          status: 'CONFIRMADA',
          confirmedById: adminId,
          confirmedAt: CORTE,
          operationId: operacion.id,
          closedAt: CORTE,
        },
      });
    });

    const sufijo = codigo === 'RECEP_IPHONE' ? '1' : '2';
    const comprobante = async (
      numero: string,
      issueDate: string,
      renglones: {
        productId?: string | null;
        descripcion: string;
        cantidad: string;
        gasto?: 'EMBALAJE' | 'FLETE' | null;
        supplierCode?: string | null;
        unidad?: 'KG' | 'UNIT';
      }[],
    ) =>
      prisma.document.create({
        data: {
          branchId: sucursal.id,
          supplierId: proveedorId,
          docType: 'FACTURA',
          letter: 'A',
          pointOfSale: '0001',
          number: numero,
          fullNumber: `A 0001-${numero}`,
          issueDate: new Date(`${issueDate}T12:00:00.000Z`),
          status: 'VALIDADO',
          netTotal: '1000.00',
          ivaTotal: '210.00',
          total: '1210.00',
          createdById: adminId,
          validatedById: adminId,
          validatedAt: new Date('2026-09-09T12:00:00Z'),
          /*
           * Cargados en el pasado, y no con el reloj del sembrado.
           *
           * El tablero muestra las OCHO últimas facturas cargadas, ordenadas
           * por `createdAt`. Con la fecha de ahora, estos doce comprobantes de
           * recepción ocupaban las ocho y empujaban afuera a las facturas que
           * el resto de las pruebas espera ver: dos pruebas de pagos en rojo
           * por el sembrado, no por un defecto de la pantalla.
           *
           * Además es lo que corresponde: son comprobantes viejos, ya
           * validados, que esperan que alguien reciba su mercadería.
           */
          createdAt: new Date('2026-09-09T12:00:00Z'),
          items: {
            create: renglones.map((r, i) => ({
              lineNumber: i + 1,
              supplierCode: r.supplierCode ?? null,
              description: r.descripcion,
              quantity: r.cantidad,
              unit: r.unidad ?? 'KG',
              unitNetPrice: '100',
              grossSubtotal: '100',
              netAmount: '100',
              ivaRate: '0.21',
              ivaAmount: '21',
              totalCost: '121',
              unitCost: '121',
              productId: r.gasto ? null : (r.productId ?? null),
              expenseKind: r.gasto ?? null,
              matchMethod: 'MANUAL',
            })),
          },
        },
      });

    /* 1. El caso normal: mercadería y un gasto, posterior al corte. */
    await comprobante(`900${sufijo}1`, '2026-09-08', [
      { productId: conSaldo.id, descripcion: conSaldo.normalizedName, cantidad: '2.5' },
      { productId: elSegundo.id, descripcion: elSegundo.normalizedName, cantidad: '1.25' },
      { descripcion: 'FLETE DEL CAMIÓN', cantidad: '1', gasto: 'FLETE' },
    ]);

    /* 2. Bloqueada: el artículo no tiene unidad de existencia aprobada. */
    await comprobante(`900${sufijo}2`, '2026-09-08', [
      { productId: sinUnidad.id, descripcion: sinUnidad.normalizedName, cantidad: '3' },
    ]);

    /* 3. Anterior al corte: su mercadería ya está contada en la apertura. */
    await comprobante(`900${sufijo}3`, '2026-09-02', [
      { productId: conSaldo.id, descripcion: conSaldo.normalizedName, cantidad: '4' },
    ]);

    /* 4. Sólo gastos: no tiene mercadería con impacto. */
    await comprobante(`900${sufijo}4`, '2026-09-08', [
      { descripcion: 'BOLSA GRANDE', cantidad: '3.000', unidad: 'UNIT', gasto: 'EMBALAJE', supplierCode: '4249' },
    ]);

    /*
     * 5 y 6. Dos comprobantes más, para las dos respuestas que sólo aparecen
     * cuando alguien confirma dos veces: la idempotente y el conflicto.
     *
     * Hacen falta dos y no uno porque cada uno se recibe una sola vez: la
     * segunda confirmación llega desde una pestaña vieja, y esa pestaña tiene
     * que existir antes de la primera.
     */
    await comprobante(`900${sufijo}5`, '2026-09-08', [
      { productId: conSaldo.id, descripcion: conSaldo.normalizedName, cantidad: '1' },
    ]);
    await comprobante(`900${sufijo}6`, '2026-09-08', [
      { productId: conSaldo.id, descripcion: conSaldo.normalizedName, cantidad: '2' },
    ]);

    /*
     * 9. La compra general, para practicar el reparto entre sucursales.
     *
     * Tiene su propio comprobante y no reusa ninguno de los anteriores por una
     * razón concreta: todos ellos terminan recibidos o decididos durante la
     * corrida, y sobre un comprobante ya decidido el reparto no se puede tocar
     * —con razón: lo que entró ya está en el libro—. Con uno propio, el orden
     * de las pruebas deja de importar.
     *
     * Su mercadería NUNCA se recibe en la corrida: la prueba declara el reparto
     * y lo borra. Por eso puede usar el artículo con saldo sin moverle nada a
     * nadie.
     */
    await comprobante(`900${sufijo}9`, '2026-09-08', [
      { productId: conSaldo.id, descripcion: conSaldo.normalizedName, cantidad: '4' },
    ]);

    /*
     * 7 y 8. Dos ingresos ya asentados, el segundo RETROACTIVO.
     *
     * Hacen falta para poder mirar en el navegador la pantalla que explica las
     * dos líneas de tiempo: uno con fecha efectiva del 12 registrado primero, y
     * otro del 8 registrado después. El segundo entró al libro fuera de orden
     * cronológico, que es lo que pasa cuando alguien carga el lunes una
     * mercadería que llegó el viernes.
     *
     * Se escriben con SQL por lo mismo que la apertura: esto es sembrado, y los
     * servicios importan `server-only`. Las reglas de la base se respetan igual
     * —las dos fechas son posteriores al corte, el saldo se actualiza una vez y
     * apunta al último movimiento de la misma transacción—.
     *
     * Van sobre el CUARTO artículo, que existe para esto y para nada más. Los
     * tres primeros sostienen escenarios de otras fases: el primero es el de la
     * vista previa, que afirma un saldo de 10 y uno previsto de 12,5; el tercero
     * es el único contado en cero. Asentar acá encima de cualquiera de ellos es
     * romperles la prueba, y ya pasó.
     */
    const doc7 = await comprobante(`900${sufijo}7`, '2026-09-08', [
      {
        productId: paraLasDosLineasDeTiempo.id,
        descripcion: paraLasDosLineasDeTiempo.normalizedName,
        cantidad: '3',
        unidad: 'UNIT',
      },
    ]);
    const doc8 = await comprobante(`900${sufijo}8`, '2026-09-08', [
      {
        productId: paraLasDosLineasDeTiempo.id,
        descripcion: paraLasDosLineasDeTiempo.normalizedName,
        cantidad: '1',
        unidad: 'UNIT',
      },
    ]);
    await sembrarIngresoRetroactivo(prisma, {
      adminId,
      sucursalId: sucursal.id,
      producto: paraLasDosLineasDeTiempo,
      /* El que pasó después, registrado primero. */
      primero: { documento: doc7, efectiva: new Date('2026-09-12T15:00:00.000Z'), cantidad: '3' },
      /* El que pasó antes, registrado después: retroactivo. */
      segundo: { documento: doc8, efectiva: new Date('2026-09-08T15:00:00.000Z'), cantidad: '1' },
    });
  }

  /*
   * Unos asientos de auditoría de Stock ERP, para que la pantalla tenga qué
   * mostrar.
   *
   * El sembrado escribe la apertura con SQL y no por el servicio, así que no
   * deja auditoría. Estos asientos reproducen los que el camino real escribe,
   * con los mismos nombres de acción, para poder mirar la pantalla sin depender
   * de que otra prueba haya confirmado algo antes.
   */
  const sucursalDeAuditoria = await prisma.branch.findFirstOrThrow({
    where: { code: 'RECEP_IPHONE' },
  });
  await prisma.auditLog.createMany({
    data: [
      {
        userId: adminId,
        action: 'stockerp.configuracion_creada',
        entity: 'ProductStockConfig',
        entityId: conSaldo.id,
        after: { stockUnit: 'KG', status: 'APROBADA', plu: conSaldo.internalCode },
        reason: 'Primera aprobación de la unidad de existencia.',
      },
      {
        userId: adminId,
        action: 'stockerp.apertura_confirmada',
        entity: 'StockCountSession',
        entityId: `sembrado-${sucursalDeAuditoria.id}`,
        after: {
          sucursal: sucursalDeAuditoria.name,
          /* Lo que dejó la apertura de arriba: tres con saldo y uno en cero. */
          contados: contables.length - 1,
          ceros: 1,
          ficticia: true,
        },
        reason: 'Apertura de homologación.',
      },
      {
        userId: adminId,
        action: 'stockerp.intento_rechazado',
        entity: 'StockReceipt',
        entityId: 'sembrado',
        after: { permisoQueFaltaba: 'stockerp.recepcion.confirmar', detalle: 'confirmar recepción' },
      },
      {
        userId: adminId,
        action: 'stockerp.bloqueado_por_interruptor',
        entity: 'StockReceipt',
        entityId: 'sembrado',
        after: { motivo: 'El interruptor de recepciones reales está apagado.' },
      },
    ],
  });
}

/* ========================================================================== *
 * Stock ERP, fase 6: lo que hace falta para trasladar en el navegador
 * ========================================================================== */

/**
 * Dos sucursales inauguradas y dos artículos con saldo, uno por proyecto.
 *
 * Va DESPUÉS de las recepciones a propósito: `sembrarLasRecepciones` arma su
 * escenario con «todos los artículos que tienen unidad aprobada», y si estos dos
 * existieran antes, se meterían en las aperturas de la fase 4 y le cambiarían los
 * números a sus pruebas. Creándolos después, esa lista ya se calculó.
 *
 * Un artículo por proyecto de Playwright, las dos sucursales compartidas: los
 * saldos son por artículo y sucursal, así que el traslado del teléfono y el del
 * escritorio no se pisan aunque vayan de la misma sucursal a la misma sucursal.
 */
async function sembrarLosTraslados(prisma: PrismaClient, adminId: string) {
  /* Antes que el corte de las recepciones, y antes del día fijado por APP_FAKE_TODAY. */
  const CORTE = new Date('2026-09-04T23:30:00.000Z');

  const origen = await prisma.branch.findFirstOrThrow({ where: { code: 'TRASLADO_ORIGEN' } });
  const destino = await prisma.branch.findFirstOrThrow({ where: { code: 'TRASLADO_DESTINO' } });

  /* Un artículo por proyecto, con su unidad aprobada. */
  const articulos = [];
  for (const [plu, nombre] of [
    ['5001', 'Muzzarella en barra'],
    ['5002', 'Ricota horneada'],
  ] as const) {
    const p = await prisma.product.create({
      data: {
        internalCode: plu,
        normalizedName: nombre,
        category: 'Quesos',
        purchaseUnit: 'KG',
        saleMode: 'AL_CORTE',
        avgPieceWeightKg: '3.000',
        targetMarginPct: '0.45',
        marginBasis: 'SOBRE_COSTO',
        cashDiscountPct: '0.10',
        roundingRule: 'NEAREST_100',
      },
    });
    await prisma.productStockConfig.create({
      data: {
        productId: p.id,
        stockUnit: 'KG',
        status: 'APROBADA',
        approvedById: adminId,
        approvedAt: new Date('2026-09-03T12:00:00Z'),
        notes: 'Sembrado para las pruebas de traslados.',
      },
    });
    articulos.push(p);
  }

  /*
   * Las dos aperturas, escritas con SQL por lo mismo que las de la fase 4: esto
   * es sembrado y los servicios importan `server-only`. El origen cuenta 20 de
   * cada artículo; el destino los cuenta en CERO, que es distinto de no tenerlos.
   */
  for (const sucursal of [origen, destino]) {
    const cantidad = sucursal.id === origen.id ? '20' : '0';

    await prisma.$transaction(async (tx) => {
      const operacion = await tx.stockOperation.create({
        data: {
          operationKey: `apertura:${sucursal.id}`,
          kind: 'ACTIVACION',
          contentHash: `sembrado:${sucursal.code}`,
          branchId: sucursal.id,
          requestedById: adminId,
          movementCount: articulos.length,
        },
      });
      const sesion = await tx.stockCountSession.create({
        data: {
          branchId: sucursal.id,
          name: `Apertura de ${sucursal.name}`,
          status: 'BORRADOR',
          cutoffAt: CORTE,
          catalogSnapshotAt: CORTE,
          ficticia: true,
          createdById: adminId,
        },
      });

      for (const p of articulos) {
        const activacion = await tx.productStockActivation.create({
          data: {
            productId: p.id,
            branchId: sucursal.id,
            state: 'LISTO_PARA_CONTAR',
            sessionId: sesion.id,
            countedQuantity: cantidad,
            countedUnit: 'KG',
            countedById: adminId,
            countedAt: CORTE,
          },
        });

        const movId = `${operacion.id}-${p.id}`;
        await tx.$executeRaw`
          INSERT INTO "stock_ledger"
            ("id","txId","productId","pluHistorico","branchId","type","direction",
             "quantity","unit","effectiveAt","operationId","userId","idempotencyKey",
             "balanceAfterSeq","reason","createdAt")
          VALUES (${movId}, txid_current(), ${p.id}, ${p.internalCode}, ${sucursal.id},
                  'OPENING_BALANCE'::"StockMovementType", 'IN'::"StockDirection",
                  ${cantidad}::numeric, 'KG'::"StockUnit", ${CORTE}, ${operacion.id},
                  ${adminId}, ${`apertura:${sucursal.id}:${p.id}`},
                  ${cantidad}::numeric, 'Apertura de existencias', now())`;

        await tx.stockBalance.create({
          data: {
            productId: p.id,
            branchId: sucursal.id,
            quantity: cantidad,
            unit: 'KG',
            lastLedgerId: movId,
            lastOperationId: operacion.id,
            openingSource: 'APERTURA',
          },
        });

        await tx.productStockActivation.update({
          where: { id: activacion.id },
          data: {
            state: 'ACTIVO',
            cutoffAt: CORTE,
            openingLedgerId: movId,
            activatedById: adminId,
            activatedAt: CORTE,
          },
        });
      }

      /* El resto del catálogo, «no se maneja acá»: la apertura va completa. */
      const resto = await tx.product.findMany({
        where: { active: true, id: { notIn: articulos.map((a) => a.id) } },
        select: { id: true },
      });
      for (const p of resto) {
        await tx.productStockActivation.create({
          data: {
            productId: p.id,
            branchId: sucursal.id,
            state: 'NO_SE_MANEJA',
            sessionId: sesion.id,
            reason: 'Esta sucursal sólo participa de los traslados de prueba.',
            activatedById: adminId,
            activatedAt: CORTE,
          },
        });
      }

      await tx.stockCountSession.update({
        where: { id: sesion.id },
        data: {
          status: 'CONFIRMADA',
          confirmedById: adminId,
          confirmedAt: CORTE,
          operationId: operacion.id,
        },
      });
    });
  }
}

/* ========================================================================== *
 * Stock ERP, fase 7: lo que hace falta para corregir en el navegador
 * ========================================================================== */

/**
 * Las dos sucursales donde se practican mermas, recuentos y reversiones.
 *
 * Una sucursal y un artículo por proyecto de Playwright. En los traslados
 * alcanzaba con repartir el artículo, porque los saldos son por artículo y
 * sucursal; acá no, porque un recuento correctivo es de la SUCURSAL y sólo puede
 * haber uno abierto a la vez.
 *
 * La apertura se marca `ficticia`, que es la verdad —son cantidades inventadas—
 * y es lo que permite corregir sin encender el interruptor de correcciones
 * reales: el disparador de la base sólo acepta una corrección sobre una apertura
 * ficticia si la base se llama como una base de pruebas. En producción, donde la
 * apertura no es ficticia, el mismo disparador exige el interruptor.
 */
async function sembrarLasCorrecciones(prisma: PrismaClient, adminId: string) {
  /* Antes del corte de las recepciones y antes del día fijado por APP_FAKE_TODAY. */
  const CORTE = new Date('2026-09-04T23:30:00.000Z');

  const reparto = [
    { sucursal: 'CORRECCIONES_A', plu: '6001', nombre: 'Jamón cocido en barra' },
    { sucursal: 'CORRECCIONES_B', plu: '6002', nombre: 'Queso de máquina' },
  ] as const;

  /* Los dos artículos primero: cada apertura necesita saber que el otro existe
   * para declararlo «no se maneja acá», que es la verdad. */
  const articulos = new Map<string, { id: string; internalCode: string }>();
  for (const { plu, nombre } of reparto) {
    const p = await prisma.product.create({
      data: {
        internalCode: plu,
        normalizedName: nombre,
        category: 'Fiambres',
        purchaseUnit: 'KG',
        saleMode: 'AL_CORTE',
        avgPieceWeightKg: '3.500',
        targetMarginPct: '0.45',
        marginBasis: 'SOBRE_COSTO',
        cashDiscountPct: '0.10',
        roundingRule: 'NEAREST_100',
      },
    });
    await prisma.productStockConfig.create({
      data: {
        productId: p.id,
        stockUnit: 'KG',
        status: 'APROBADA',
        approvedById: adminId,
        approvedAt: new Date('2026-09-03T12:00:00Z'),
        notes: 'Sembrado para las pruebas de correcciones.',
      },
    });
    articulos.set(plu, { id: p.id, internalCode: p.internalCode });
  }

  /*
   * Una apertura por sucursal, escrita con SQL por lo mismo que las anteriores:
   * esto es sembrado y los servicios importan `server-only`. Veinte kilos del
   * artículo propio, que alcanzan para mermar, recontar y revertir sin quedar en
   * cero.
   */
  for (const { sucursal: codigo, plu } of reparto) {
    const sucursal = await prisma.branch.findFirstOrThrow({ where: { code: codigo } });
    const propio = articulos.get(plu)!;

    await prisma.$transaction(async (tx) => {
      const operacion = await tx.stockOperation.create({
        data: {
          operationKey: `apertura:${sucursal.id}`,
          kind: 'ACTIVACION',
          contentHash: `sembrado:${sucursal.code}`,
          branchId: sucursal.id,
          requestedById: adminId,
          movementCount: 1,
        },
      });
      const sesion = await tx.stockCountSession.create({
        data: {
          branchId: sucursal.id,
          name: `Apertura de ${sucursal.name}`,
          status: 'BORRADOR',
          cutoffAt: CORTE,
          catalogSnapshotAt: CORTE,
          ficticia: true,
          createdById: adminId,
        },
      });

      const activacion = await tx.productStockActivation.create({
        data: {
          productId: propio.id,
          branchId: sucursal.id,
          state: 'LISTO_PARA_CONTAR',
          sessionId: sesion.id,
          countedQuantity: '20',
          countedUnit: 'KG',
          countedById: adminId,
          countedAt: CORTE,
        },
      });

      const movId = `${operacion.id}-${propio.id}`;
      await tx.$executeRaw`
        INSERT INTO "stock_ledger"
          ("id","txId","productId","pluHistorico","branchId","type","direction",
           "quantity","unit","effectiveAt","operationId","userId","idempotencyKey",
           "balanceAfterSeq","reason","createdAt")
        VALUES (${movId}, txid_current(), ${propio.id}, ${propio.internalCode},
                ${sucursal.id}, 'OPENING_BALANCE'::"StockMovementType",
                'IN'::"StockDirection", 20::numeric, 'KG'::"StockUnit", ${CORTE},
                ${operacion.id}, ${adminId}, ${`apertura:${sucursal.id}:${propio.id}`},
                20::numeric, 'Apertura de existencias', now())`;

      await tx.stockBalance.create({
        data: {
          productId: propio.id,
          branchId: sucursal.id,
          quantity: '20',
          unit: 'KG',
          lastLedgerId: movId,
          lastOperationId: operacion.id,
          openingSource: 'APERTURA',
        },
      });

      await tx.productStockActivation.update({
        where: { id: activacion.id },
        data: {
          state: 'ACTIVO',
          cutoffAt: CORTE,
          openingLedgerId: movId,
          activatedById: adminId,
          activatedAt: CORTE,
        },
      });

      /* El resto del catálogo, «no se maneja acá»: la apertura va completa. */
      const resto = await tx.product.findMany({
        where: { active: true, id: { not: propio.id } },
        select: { id: true },
      });
      for (const otro of resto) {
        await tx.productStockActivation.create({
          data: {
            productId: otro.id,
            branchId: sucursal.id,
            state: 'NO_SE_MANEJA',
            sessionId: sesion.id,
            reason: 'Esta sucursal sólo participa de las correcciones de prueba.',
            activatedById: adminId,
            activatedAt: CORTE,
          },
        });
      }

      await tx.stockCountSession.update({
        where: { id: sesion.id },
        data: {
          status: 'CONFIRMADA',
          confirmedById: adminId,
          confirmedAt: CORTE,
          operationId: operacion.id,
        },
      });
    });
  }
}

/**
 * Dos ingresos de compra ya asentados, el segundo con fecha efectiva anterior.
 *
 * Es la única forma de tener un movimiento retroactivo para mirar en el
 * navegador: el camino real lo produciría recibiendo dos comprobantes en orden
 * inverso, y eso ya lo cubren las pruebas de integración de la fase 4.
 */
async function sembrarIngresoRetroactivo(
  prisma: PrismaClient,
  datos: {
    adminId: string;
    sucursalId: string;
    producto: { id: string; internalCode: string };
    primero: { documento: { id: string }; efectiva: Date; cantidad: string };
    segundo: { documento: { id: string }; efectiva: Date; cantidad: string };
  },
) {
  const { adminId, sucursalId, producto } = datos;
  const cfg = await prisma.productStockConfig.findUniqueOrThrow({
    where: { productId: producto.id },
  });
  const unidad = cfg.stockUnit!;

  await prisma.$transaction(async (tx) => {
    const saldoPrevio = await tx.stockBalance.findUniqueOrThrow({
      where: { productId_branchId: { productId: producto.id, branchId: sucursalId } },
    });
    let acumulado = saldoPrevio.quantity;

    let ultimoId = saldoPrevio.lastLedgerId;
    let ultimaOperacion = saldoPrevio.lastOperationId;

    for (const [orden, paso] of [datos.primero, datos.segundo].entries()) {
      const operacion = await tx.stockOperation.create({
        data: {
          operationKey: `recepcion:${paso.documento.id}`,
          kind: 'RECEPCION_COMPRA',
          contentHash: `sembrado:${paso.documento.id}`,
          documentId: paso.documento.id,
          branchId: sucursalId,
          requestedById: adminId,
          receivedAt: paso.efectiva,
          movementCount: 1,
        },
      });
      const renglon = await tx.documentItem.findFirstOrThrow({
        where: { documentId: paso.documento.id },
        select: { id: true },
      });

      /* El acumulado sigue el orden de REGISTRACIÓN, que es el de este bucle. */
      acumulado = acumulado.plus(paso.cantidad);
      const movId = `${operacion.id}-${renglon.id}`;

      await tx.$executeRaw`
        INSERT INTO "stock_ledger"
          ("id","txId","productId","pluHistorico","branchId","type","direction",
           "quantity","unit","effectiveAt","operationId","userId","idempotencyKey",
           "balanceAfterSeq","documentId","documentItemId","invoicedQuantity",
           "invoicedUnit","conversionFactorUsed","reason","createdAt")
        VALUES (${movId}, txid_current(), ${producto.id}, ${producto.internalCode},
                ${sucursalId}, 'PURCHASE_IN'::"StockMovementType", 'IN'::"StockDirection",
                ${paso.cantidad}::numeric, ${unidad}::"StockUnit", ${paso.efectiva},
                ${operacion.id}, ${adminId}, ${`recepcion:${paso.documento.id}:${renglon.id}`},
                ${acumulado.toString()}::numeric, ${paso.documento.id}, ${renglon.id},
                ${paso.cantidad}::numeric, ${unidad}::"StockUnit", 1::numeric,
                'Recepción de compra', now() + (${orden} || ' milliseconds')::interval)`;

      await tx.stockReceipt.create({
        data: {
          documentId: paso.documento.id,
          branchId: sucursalId,
          receivedAt: paso.efectiva,
          resolution: 'APLICADA',
          operationId: operacion.id,
          decidedById: adminId,
        },
      });

      ultimoId = movId;
      ultimaOperacion = operacion.id;
    }

    await tx.stockBalance.update({
      where: { id: saldoPrevio.id },
      data: {
        quantity: acumulado.toString(),
        lastLedgerId: ultimoId,
        lastOperationId: ultimaOperacion,
        version: { increment: 1 },
      },
    });
  });
}

/*
 * Al invocarlo como script (`npm run e2e:seed`) se ejecuta directamente.
 *
 * Se compara el NOMBRE DEL ARCHIVO, no si la ruta «contiene sembrar». Con
 * `includes('sembrar')` esto se disparaba también al importar este módulo desde
 * `sembrar-homologacion.ts`, y entonces la demo corría la guarda descartable
 * —que la rechaza— antes de llegar a la suya.
 */
const archivo = (process.argv[1] ?? '').split('/').pop() ?? '';
if (archivo === 'sembrar.ts' || archivo === 'sembrar.js') {
  sembrar().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}
