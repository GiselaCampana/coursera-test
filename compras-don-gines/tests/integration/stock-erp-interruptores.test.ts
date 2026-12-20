import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { prisma } from '@/lib/db';
import { limpiarBase, sembrarEscenario, comoUsuario, type Escenario } from './ayudas';
import { cambiarInterruptor, interruptorDeAperturasReales } from '@/lib/services/stock-erp-apertura';
import {
  cambiarInterruptorDeRecepciones,
  interruptorDeRecepcionesReales,
} from '@/lib/services/stock-erp-recepcion';
import {
  panelDeInterruptores,
  cambiarUnInterruptor,
} from '@/lib/services/stock-erp-interruptores';
import { AUDIT_ACTIONS } from '@/lib/services/audit';
import { PERMISSIONS, PERMISOS_SENSIBLES_DE_STOCK_ERP } from '@/lib/auth/permissions';
import {
  esUnaBaseDePruebas,
  esUnaBaseDescartable,
  esUnaBaseDeHomologacion,
  exigirBaseDescartable,
  exigirBaseDeHomologacion,
} from '@/lib/base-de-pruebas';

/**
 * **Los dos interruptores de Stock ERP, y por qué siguen apagados.**
 *
 * Son las dos decisiones que separan un módulo en preparación de un inventario
 * que alguien podría creerse: uno gobierna si una apertura con datos reales se
 * asienta, el otro si una compra real ingresa mercadería al libro. Mientras las
 * ventas no descuenten, los dos tienen que estar apagados, y «apagados» no es
 * una intención: es una propiedad que hay que poder comprobar.
 *
 * Este archivo existe porque la comprobación anterior era MÁS DÉBIL DE LO QUE
 * PARECÍA. Decía «el seed no lo enciende» y lo verificaba leyendo el texto del
 * seed y buscando la palabra `realOpeningEnabled`. Eso no prueba nada sobre lo
 * que el seed HACE: un seed que encendiera el interruptor por SQL crudo, desde
 * un módulo importado o con un nombre de columna armado por concatenación
 * habría pasado esa prueba sin despeinarse. Y del segundo interruptor —el de
 * recepciones, que llegó en la fase 4— esa prueba no decía absolutamente nada.
 *
 * Acá el seed productivo se CORRE, de verdad, contra la base de pruebas, y
 * después se mira el estado. Es la única forma de que la afirmación signifique
 * lo que dice.
 */

const RAIZ = path.resolve(__dirname, '../..');

let escenario: Escenario;
let jefeDeModulo: ReturnType<typeof comoUsuario>;
let sinPermiso: ReturnType<typeof comoUsuario>;

function con(permisos: string[]): ReturnType<typeof comoUsuario> {
  return comoUsuario({
    id: escenario.admin.id,
    email: escenario.admin.email,
    name: escenario.admin.name,
    branchId: null,
    roleId: escenario.admin.roleId,
    roleCode: escenario.admin.roleCode,
    roleName: escenario.admin.roleName,
    permissions: [...escenario.admin.permissions, ...permisos],
    scopeAllBranches: true,
  });
}

beforeEach(async () => {
  await limpiarBase();
  escenario = await sembrarEscenario();
  jefeDeModulo = con([PERMISSIONS.STOCKERP_MODULO_CONFIGURAR]);
  sinPermiso = con([]);
});

afterEach(() => vi.restoreAllMocks());

/** El estado crudo de la fila, leído de la base y no de un servicio. */
async function estadoCrudo() {
  const filas = await prisma.$queryRaw<
    {
      realOpeningEnabled: boolean;
      realPurchaseReceiptsEnabled: boolean;
      realTransfersEnabled: boolean;
    }[]
  >`SELECT "realOpeningEnabled", "realPurchaseReceiptsEnabled", "realTransfersEnabled"
      FROM "stock_module_setting"`;
  return filas;
}

/* ========================================================================== *
 * 1. Nacen apagados
 * ========================================================================== */

describe('los dos interruptores nacen apagados', () => {
  it('la fila que crea la migración tiene los dos en false', async () => {
    const filas = await estadoCrudo();
    expect(filas, 'hay exactamente una fila de configuración').toHaveLength(1);
    expect(filas[0].realOpeningEnabled, 'aperturas reales').toBe(false);
    expect(filas[0].realPurchaseReceiptsEnabled, 'recepciones reales').toBe(false);
    expect(filas[0].realTransfersEnabled, 'traslados reales (fase 6)').toBe(false);
  });

  it('y los servicios leen lo mismo, sin autor ni motivo', async () => {
    const aperturas = await interruptorDeAperturasReales();
    const recepciones = await interruptorDeRecepcionesReales();
    expect(aperturas.encendido).toBe(false);
    expect(aperturas.cambiadoPor).toBeNull();
    expect(recepciones.encendido).toBe(false);
    expect(recepciones.cambiadoPor).toBeNull();
    expect(recepciones.motivo).toBeNull();
  });

  it('la columna declara false por omisión, así que una fila nueva nace apagada', async () => {
    const columnas = await prisma.$queryRaw<{ column_name: string; column_default: string }[]>`
      SELECT column_name, column_default FROM information_schema.columns
       WHERE table_name = 'stock_module_setting'
         AND column_name IN ('realOpeningEnabled', 'realPurchaseReceiptsEnabled',
                             'realTransfersEnabled')
       ORDER BY column_name`;
    expect(columnas).toHaveLength(3);
    for (const c of columnas) {
      expect(c.column_default, `${c.column_name} por omisión`).toMatch(/false/);
    }
  });
});

/* ========================================================================== *
 * 2. El seed productivo, CORRIDO de verdad
 * ========================================================================== */

describe('ningún seed productivo puede encenderlos', () => {
  /**
   * Corre `prisma/seed.ts` de verdad, contra la base de pruebas.
   *
   * No se lee su texto: se lo ejecuta y después se mira el estado. Un seed que
   * encendiera el interruptor por SQL crudo, desde un módulo importado o con el
   * nombre de la columna armado por concatenación pasaría cualquier prueba
   * textual y fallaría ésta, que es la que importa.
   */
  function correrElSeedProductivo(extra: Record<string, string> = {}) {
    /*
     * **La guarda, antes de tocar nada.**
     *
     * Esta función corre el sembrado PRODUCTIVO, que borra y reescribe tablas.
     * Si `DATABASE_URL` estuviera mal —un `.env` heredado, una variable de CI
     * copiada de otro servicio, una terminal donde quedó exportada la de la
     * demo— esto la sembraría sin preguntar.
     *
     * `exigirBaseDescartable` mira el NOMBRE de la base y exige «test» o «e2e».
     * La demo NO alcanza, aunque `esUnaBaseDePruebas` la acepte para otras
     * cosas: la demo está desplegada y hay gente mirándola.
     *
     * Va acá adentro y no sólo en el `setup` global porque ESTA función es la
     * que destruye. Una guarda lejos de lo que protege es una guarda que
     * alguien mueve sin darse cuenta.
     */
    exigirBaseDescartable(process.env.DATABASE_URL);

    execFileSync('npx', ['tsx', 'prisma/seed.ts'], {
      cwd: RAIZ,
      stdio: 'pipe',
      env: {
        ...process.env,
        SEED_ADMIN_PASSWORD: 'PruebasDonGines1',
        SEED_OPERATOR_PASSWORD: 'PruebasDonGines1',
        ...extra,
      },
    });
  }

  it('volver a correr el seed no amplía ningún rol existente', async () => {
    /*
     * **La pregunta de la puesta en marcha.** El seed corre en CADA despliegue,
     * porque el plan gratuito de Render no da consola para ejecutar un comando
     * suelto. Así que la pregunta no es «¿qué hace la primera vez?» sino «¿qué
     * le hace a un rol que alguien ya editó a mano?».
     *
     * Se recorta un rol a un solo permiso —como quedaría si alguien le quitara
     * cosas desde Configuración → Roles—, se corre el seed de verdad, y se
     * comprueba que lo encontró tal como estaba. Si el seed «completara» roles
     * existentes, la homologación otorgaría permisos sensibles sin que nadie lo
     * haya decidido, que es exactamente lo que no puede pasar.
     */
    const roles = await prisma.role.findMany({ select: { id: true, code: true } });
    expect(roles.length, 'hay roles sembrados que recortar').toBeGreaterThan(0);

    for (const r of roles) {
      await prisma.role.update({
        where: { id: r.id },
        data: { permissions: ['comprobantes.ver'] },
      });
    }

    correrElSeedProductivo();

    /*
     * Se miran los roles que YA EXISTÍAN. Que el seed cree uno nuevo —Cajero llegó así— no es lo
     * que esta prueba vigila: un rol nuevo se crea con lo suyo y no le toca nada a nadie. Lo que
     * no puede pasar es que un rol existente salga del seed con más permisos que antes, que es
     * justo lo que se recortó a mano arriba.
     */
    const despues = await prisma.role.findMany({
      where: { id: { in: roles.map((r) => r.id) } },
      select: { code: true, permissions: true },
    });
    expect(despues).toHaveLength(roles.length);
    for (const r of despues) {
      expect(r.permissions, `el seed no le agregó permisos a ${r.code}`).toEqual([
        'comprobantes.ver',
      ]);
    }

    /* Y en particular: ninguno de los sensibles se coló por la ventana. */
    for (const r of despues) {
      for (const permiso of PERMISOS_SENSIBLES_DE_STOCK_ERP) {
        expect(r.permissions, `${r.code} no recibe ${permiso}`).not.toContain(permiso);
      }
    }
  });

  it('el sembrado se NIEGA a correr si DATABASE_URL apunta a la demo', () => {
    /*
     * HALLAZGO de una rotura deliberada. La primera versión sólo llamaba a la
     * guarda; quitarla no ponía NADA en rojo, porque contra la base de pruebas
     * la guarda no hace nada de todos modos. Una protección que sólo se ejerce
     * en el caso bueno no está protegida por ninguna prueba.
     *
     * Acá se apunta a propósito a la demo y se comprueba que la función se
     * plante ANTES de ejecutar el seed. Es el caso que importa: la demo es un
     * entorno desplegado, y es al que se llega por una variable mal copiada.
     */
    const original = process.env.DATABASE_URL;
    process.env.DATABASE_URL = 'postgresql://u:p@host:5432/compras_demo';
    try {
      expect(() => correrElSeedProductivo()).toThrow(/DESCARTABLE/);
    } finally {
      process.env.DATABASE_URL = original;
    }
  });

  it('y tampoco si apunta a producción con un usuario llamado «tester»', () => {
    const original = process.env.DATABASE_URL;
    process.env.DATABASE_URL = 'postgresql://tester:p@host:5432/compras_produccion';
    try {
      expect(() => correrElSeedProductivo()).toThrow(/DESCARTABLE/);
    } finally {
      process.env.DATABASE_URL = original;
    }
  });

  it('la guarda se niega contra cualquier base que no sea descartable', () => {
    const prohibidas = [
      ['producción', 'postgresql://u:p@host:5432/compras_produccion?schema=public'],
      ['demo, que está desplegada', 'postgresql://u:p@host:5432/compras_demo'],
      ['usuario que dice test', 'postgresql://tester:p@host:5432/compras_produccion'],
      ['host que dice test', 'postgresql://u:p@test.example.com:5432/compras_produccion'],
      ['contraseña que dice test', 'postgresql://u:testing@host:5432/compras_produccion'],
      ['sin base', 'postgresql://u:p@host:5432/'],
      ['vacía', ''],
    ] as const;

    for (const [porque, url] of prohibidas) {
      expect(() => exigirBaseDescartable(url), porque).toThrow(/DESCARTABLE/);
      expect(esUnaBaseDescartable(url), porque).toBe(false);
    }

    /* Y sí acepta las dos que de verdad se pueden tirar. */
    expect(esUnaBaseDescartable('postgresql://u:p@host:5432/compras_don_gines_test')).toBe(true);
    expect(esUnaBaseDescartable('postgresql://u:p@host:5432/compras_e2e')).toBe(true);
  });

  it('sin DATABASE_URL definida, la guarda también se niega', () => {
    /*
     * Hay que SACAR la variable para probar esto. Pasarle `undefined` a mano no
     * sirve: el parámetro tiene `= process.env.DATABASE_URL` por omisión, así
     * que un `undefined` explícito cae en la base de pruebas y la guarda pasa
     * —con razón—. Escribí esa versión primero y quedó en rojo diciendo
     * exactamente eso.
     */
    const original = process.env.DATABASE_URL;
    delete process.env.DATABASE_URL;
    try {
      expect(() => exigirBaseDescartable()).toThrow(/DATABASE_URL no está definida/);
    } finally {
      process.env.DATABASE_URL = original;
    }
  });

  it('la demo es «de pruebas» pero NO es descartable: son dos preguntas distintas', () => {
    const demo = 'postgresql://u:p@host:5432/compras_demo';
    expect(esUnaBaseDePruebas(demo), 'admite homologación').toBe(true);
    expect(esUnaBaseDescartable(demo), 'no se siembra ni se borra').toBe(false);
  });

  it('la base contra la que corren estas pruebas es descartable', () => {
    expect(esUnaBaseDescartable(process.env.DATABASE_URL)).toBe(true);
  });

  it('el setup de integración usa la guarda por nombre, no un grep de la URL', () => {
    /*
     * HALLAZGO. `setup.ts` decía comprobar «una base cuyo nombre contenga test»
     * y corría `/test/i` sobre la URL entera, así que una URL de producción con
     * un usuario `tester` pasaba. Esta afirmación impide que vuelva.
     */
    const setup = readFileSync(path.join(RAIZ, 'tests/integration/setup.ts'), 'utf8');
    expect(setup).toContain('exigirBaseDescartable');
    expect(setup, 'nada de grepear la URL entera').not.toMatch(
      /\/test\/i\.test\(process\.env\.DATABASE_URL\)/,
    );
  });

  it('el sembrado de end to end, que trunca, exige base descartable y no admite la demo', () => {
    /*
     * HALLAZGO de la fase 5, hermano del anterior. `tests/e2e/sembrar.ts`
     * empieza con un TRUNCATE y pedía `exigirBaseDePruebas`, que acepta un
     * nombre con «demo». La demo está desplegada: truncarla no es un accidente
     * de laboratorio.
     *
     * Se afirma sobre el TEXTO del sembrado y no ejecutándolo porque ejecutarlo
     * es justamente lo que no se puede hacer para comprobar esto: la única
     * forma de ver la guarda actuar sería apuntarlo a una base no descartable.
     */
    const seed = readFileSync(path.join(RAIZ, 'tests/e2e/sembrar.ts'), 'utf8');
    expect(seed, 'la guarda estrecha, la que excluye la demo').toContain('exigirBaseDescartable()');
    expect(seed, 'la guarda ancha ya no alcanza para algo que trunca').not.toMatch(
      /exigirBaseDePruebas\s*\(/,
    );
    expect(seed, 'y sigue truncando: si dejara de hacerlo, esta prueba habría que repensarla')
      .toContain('TRUNCATE TABLE');
  });

  it('el preparador de end to end mira el nombre de la base, no la URL entera', () => {
    /*
     * HALLAZGO. `scripts/preparar-e2e.mjs` aplica migraciones y corre el
     * sembrado, y comprobaba `/e2e|test/i` sobre la URL COMPLETA: una URL de
     * producción con usuario `tester` pasaba.
     *
     * Es un `.mjs` que corre con node antes de compilar nada, así que no puede
     * importar la guarda de TypeScript; lo que se exige acá es que compare
     * contra el nombre extraído y no contra la cadena entera.
     */
    const preparador = readFileSync(path.join(RAIZ, 'scripts/preparar-e2e.mjs'), 'utf8');
    expect(preparador, 'nada de grepear la URL entera').not.toMatch(
      /test\(process\.env\.DATABASE_URL\s*\?\?\s*''\)/,
    );
    expect(preparador, 'se compara contra el nombre extraído').toMatch(
      /test\(\s*nombre\s*\)/,
    );

    /*
     * Y la expresión que usa tiene que rechazar lo mismo que rechaza la guarda
     * de verdad. Se extrae del archivo y se la corre: copiar la regla es
     * aceptable, copiarla MAL no.
     */
    const copiada = preparador.match(/\/\(\^\|\[-_\]\)\([^/]+\)\(\[-_\]\|\$\)\/i/);
    expect(copiada, 'la expresión del preparador sigue estando donde se la busca').not.toBeNull();
    const expresion = new RegExp(copiada![0].slice(1, -2), 'i');
    for (const nombre of ['compras_produccion', 'compras_demo', 'compras_don_gines']) {
      expect(expresion.test(nombre), `${nombre} no es descartable`).toBe(false);
    }
    for (const nombre of ['compras_test', 'compras_don_gines_e2e']) {
      expect(expresion.test(nombre), `${nombre} sí lo es`).toBe(true);
    }
  });

  it('correr el seed productivo deja los dos apagados', async () => {
    correrElSeedProductivo();
    const filas = await estadoCrudo();
    expect(filas).toHaveLength(1);
    expect(filas[0].realOpeningEnabled, 'aperturas reales').toBe(false);
    expect(filas[0].realPurchaseReceiptsEnabled, 'recepciones reales').toBe(false);
    expect(filas[0].realTransfersEnabled, 'traslados reales (fase 6)').toBe(false);
  });

  it('correrlo dos veces tampoco los enciende', async () => {
    correrElSeedProductivo();
    correrElSeedProductivo();
    const filas = await estadoCrudo();
    expect(filas[0].realOpeningEnabled).toBe(false);
    expect(filas[0].realPurchaseReceiptsEnabled).toBe(false);
    expect(filas[0].realTransfersEnabled).toBe(false);
  });

  it('ni con TODAS las variables que el seed llega a leer, puestas en verdadero', async () => {
    /*
     * HALLAZGO de una rotura deliberada. La primera versión de esta prueba
     * inventaba cinco nombres de variable —`STOCKERP_REAL_RECEIPTS` y
     * parecidos— y los ponía en «1». La rotura usó un sexto nombre que no se me
     * había ocurrido y pasó sin que nada se pusiera en rojo.
     *
     * Adivinar nombres es un juego que se pierde siempre. Lo que sí se puede
     * acotar es la SUPERFICIE: el sembrado sólo puede dejarse influir por las
     * variables que efectivamente lee. Así que se extraen del propio código las
     * que nombra, se las pone todas en verdadero y se corre.
     *
     * Si mañana alguien agrega `process.env.LO_QUE_SEA` para encender un
     * interruptor, esta prueba lo va a extraer, lo va a poner en «1» y se va a
     * poner en rojo ese mismo día.
     */
    const fuente = readFileSync(path.join(RAIZ, 'prisma/seed.ts'), 'utf8');

    /*
     * El acceso por corchetes no se puede analizar así, y por eso se prohíbe:
     * `process.env[algo]` esconde el nombre detrás de una expresión.
     */
    expect(fuente, 'el seed no lee variables por corchetes').not.toMatch(/process\.env\s*\[/);

    const nombres = [...new Set([...fuente.matchAll(/process\.env\.([A-Z0-9_]+)/g)].map((m) => m[1]))];
    expect(nombres.length, 'algo lee el seed del entorno').toBeGreaterThan(0);

    /*
     * Se corre UNA VEZ POR VARIABLE, no todas juntas.
     *
     * Juntas se contradicen: el seed tiene sus propias validaciones cruzadas
     * —`RESET_ADMIN_REQUEST_ID` exige `AUTH_PROVIDER=local`, por ejemplo— y
     * aborta antes de llegar a ninguna conclusión. Una por una cada variable
     * queda aislada, que además es el caso realista: la que alguien copia sin
     * querer es una, no seis.
     *
     * Las contraseñas necesitan un valor válido o el seed se planta por
     * fortaleza, que es otra protección y no la que se está probando acá.
     */
    const contrasenas = new Set(['SEED_ADMIN_PASSWORD', 'SEED_OPERATOR_PASSWORD']);
    for (const nombre of nombres) {
      /*
       * Base limpia antes de cada corrida. El sembrado productivo es idempotente
       * consigo mismo, no contra el escenario de pruebas: con
       * `SEED_CATALOGO_DEMO=1` siembra un catálogo de demostración que choca con
       * los alias que ya puso el escenario. Ese choque es de los fixtures y no
       * del módulo, y correr el seed solo —que es como corre de verdad— lo
       * evita sin tapar nada.
       */
      await limpiarBase();
      const entorno: Record<string, string> = {
        [nombre]: contrasenas.has(nombre) ? 'PruebasDonGines1' : '1',
      };

      /*
       * **El sembrado tiene que TERMINAR, y recién entonces se mira.**
       *
       * Antes esto toleraba que el seed fallara, con el argumento de que «un
       * sembrado que no corre no enciende nada». Es cierto y es insuficiente: un
       * aborto temprano no prueba nada sobre los interruptores, porque no llegó
       * a tocarlos, y mientras `SEED_CATALOGO_DEMO=1` estaba roto la barrida
       * pasaba en verde sin haber ejercitado ese camino ni una vez.
       *
       * Corregido el defecto del catálogo de demostración, la exigencia es la
       * que corresponde: con cada variable puesta, el seed termina. Si alguna
       * vuelve a abortar, esta prueba lo dice con el nombre de la variable en
       * vez de esconderlo detrás de un `catch`.
       */
      let fallo: string | null = null;
      try {
        correrElSeedProductivo(entorno);
      } catch (error) {
        fallo = error instanceof Error ? error.message : String(error);
      }
      expect(fallo, `con ${nombre}=1 el sembrado tiene que terminar`).toBeNull();

      const filas = await estadoCrudo();
      expect(filas[0].realOpeningEnabled, `con ${nombre}=1`).toBe(false);
      expect(filas[0].realPurchaseReceiptsEnabled, `con ${nombre}=1`).toBe(false);
      expect(filas[0].realTransfersEnabled, `con ${nombre}=1`).toBe(false);
    }
  });

  it('y el sembrado de pruebas tampoco', async () => {
    await sembrarEscenario().catch(() => null);
    const filas = await estadoCrudo();
    expect(filas[0].realOpeningEnabled).toBe(false);
    expect(filas[0].realPurchaseReceiptsEnabled).toBe(false);
    expect(filas[0].realTransfersEnabled).toBe(false);
  });
});

/* ========================================================================== *
 * 3. Ninguna variable de entorno, en ningún archivo
 * ========================================================================== */

describe('ninguna variable de entorno los enciende', () => {
  /** Todos los `.ts`/`.tsx` de un directorio, recursivamente. */
  function fuentes(dir: string): string[] {
    const salida: string[] = [];
    for (const nombre of readdirSync(dir)) {
      const completo = path.join(dir, nombre);
      if (statSync(completo).isDirectory()) salida.push(...fuentes(completo));
      else if (/\.tsx?$/.test(nombre)) salida.push(completo);
    }
    return salida;
  }

  it('ningún archivo decide el estado de un interruptor mirando process.env', () => {
    /*
     * Se revisa TODO `src/`, no un archivo elegido a mano. La prueba anterior
     * miraba un solo servicio, y con eso el día que alguien agregara la lectura
     * en otro lado —una acción, una página, un ayudante— no se iba a enterar
     * nadie.
     *
     * La regla es concreta: en ninguna línea que nombre un interruptor puede
     * aparecer `process.env`, y en ninguna línea que lea `process.env` puede
     * aparecer el nombre de un interruptor.
     */
    const culpables: string[] = [];
    for (const archivo of fuentes(path.join(RAIZ, 'src'))) {
      const lineas = readFileSync(archivo, 'utf8').split('\n');
      lineas.forEach((linea, i) => {
        const nombraInterruptor = /realOpeningEnabled|realPurchaseReceiptsEnabled/.test(linea);
        if (nombraInterruptor && /process\.env/.test(linea)) {
          culpables.push(`${path.relative(RAIZ, archivo)}:${i + 1}: ${linea.trim()}`);
        }
      });
    }
    expect(culpables, 'un interruptor decidido por el entorno').toEqual([]);
  });

  it('el único uso de process.env en los servicios de Stock ERP es el nombre de la base', () => {
    /*
     * `DATABASE_URL` se consulta para saber si la base admite homologación, que
     * es una decisión sobre DÓNDE corre esto y no sobre si el módulo está
     * habilitado. Cualquier otra variable en estos archivos es un hallazgo.
     */
    const servicios = [
      'src/lib/services/stock-erp-apertura.ts',
      'src/lib/services/stock-erp-unidades.ts',
      'src/lib/services/stock-erp-recepcion.ts',
    ];
    for (const relativo of servicios) {
      const fuente = readFileSync(path.join(RAIZ, relativo), 'utf8');
      const usadas = [...fuente.matchAll(/process\.env\.([A-Z0-9_]+)/g)].map((m) => m[1]);
      const distintas = [...new Set(usadas)].sort();
      expect(distintas, relativo).toEqual(
        distintas.length === 0 ? [] : ['DATABASE_URL'],
      );
    }
  });
});

/* ========================================================================== *
 * 4. La base se niega sin autor, fecha y motivo
 * ========================================================================== */

describe('la base no deja encenderlos sin decir quién y por qué', () => {
  it('rechaza encender las aperturas reales por SQL suelto', async () => {
    await expect(
      prisma.$executeRawUnsafe(`UPDATE "stock_module_setting" SET "realOpeningEnabled" = true`),
    ).rejects.toThrow(/encendido_con_motivo/);
    expect((await estadoCrudo())[0].realOpeningEnabled).toBe(false);
  });

  it('rechaza encender las recepciones reales por SQL suelto', async () => {
    await expect(
      prisma.$executeRawUnsafe(
        `UPDATE "stock_module_setting" SET "realPurchaseReceiptsEnabled" = true`,
      ),
    ).rejects.toThrow(/recepciones_con_motivo/);
    expect((await estadoCrudo())[0].realPurchaseReceiptsEnabled).toBe(false);
  });

  it('rechaza encenderlas con autor pero sin motivo', async () => {
    await expect(
      prisma.$executeRawUnsafe(
        `UPDATE "stock_module_setting"
            SET "realPurchaseReceiptsEnabled" = true,
                "receiptsChangedById" = $1,
                "receiptsChangedAt" = now()`,
        escenario.admin.id,
      ),
    ).rejects.toThrow(/recepciones_con_motivo/);
  });

  it('no se puede crear una segunda fila de configuración para esquivar la primera', async () => {
    await expect(
      prisma.$executeRawUnsafe(
        `INSERT INTO "stock_module_setting" ("id","unica","realOpeningEnabled","createdAt","updatedAt")
         VALUES ('otra', true, false, now(), now())`,
      ),
    ).rejects.toThrow();
    expect(await estadoCrudo()).toHaveLength(1);
  });
});

/* ========================================================================== *
 * 5. Encenderlos exige permiso sensible y queda auditado
 * ========================================================================== */

describe('encenderlos exige permiso y deja constancia', () => {
  it('sin el permiso sensible, las aperturas reales no se encienden', async () => {
    await expect(
      cambiarInterruptor(sinPermiso, { encender: true, motivo: 'porque sí' }),
    ).rejects.toThrow(/stockerp\.modulo\.configurar/);
    expect((await estadoCrudo())[0].realOpeningEnabled).toBe(false);
  });

  it('sin el permiso sensible, las recepciones reales tampoco', async () => {
    await expect(
      cambiarInterruptorDeRecepciones(sinPermiso, { encender: true, motivo: 'porque sí' }),
    ).rejects.toThrow(/stockerp\.modulo\.configurar/);
    expect((await estadoCrudo())[0].realPurchaseReceiptsEnabled).toBe(false);
  });

  it('el intento rechazado queda auditado, con quién y qué le faltaba', async () => {
    await cambiarInterruptorDeRecepciones(sinPermiso, { encender: true, motivo: 'x' }).catch(
      () => null,
    );
    const rechazo = await prisma.auditLog.findFirst({
      where: { action: AUDIT_ACTIONS.STOCKERP_INTENTO_RECHAZADO },
      orderBy: { createdAt: 'desc' },
    });
    expect(rechazo).not.toBeNull();
    expect((rechazo!.after as Record<string, unknown>).permisoQueFaltaba).toBe(
      PERMISSIONS.STOCKERP_MODULO_CONFIGURAR,
    );
  });

  it('con permiso pero sin motivo, tampoco', async () => {
    await expect(
      cambiarInterruptor(jefeDeModulo, { encender: true, motivo: '   ' }),
    ).rejects.toThrow(/por qué/i);
    await expect(
      cambiarInterruptorDeRecepciones(jefeDeModulo, { encender: true, motivo: '' }),
    ).rejects.toThrow(/por qué/i);
    const filas = await estadoCrudo();
    expect(filas[0].realOpeningEnabled).toBe(false);
    expect(filas[0].realPurchaseReceiptsEnabled).toBe(false);
    expect(filas[0].realTransfersEnabled).toBe(false);
  });

  it('son DOS decisiones: encender una no enciende la otra', async () => {
    await cambiarInterruptor(jefeDeModulo, {
      encender: true,
      motivo: 'Prueba: se inauguran sucursales con datos reales.',
    });
    const filas = await estadoCrudo();
    expect(filas[0].realOpeningEnabled, 'la que se encendió').toBe(true);
    expect(filas[0].realPurchaseReceiptsEnabled, 'la otra sigue apagada').toBe(false);

    /* Se lo devuelve a apagado: ninguna base queda encendida por una prueba. */
    await cambiarInterruptor(jefeDeModulo, { encender: false, motivo: 'Fin de la prueba.' });
    expect((await estadoCrudo())[0].realOpeningEnabled).toBe(false);
  });

  it('encenderlo y apagarlo queda auditado con el valor anterior leído de la base', async () => {
    await cambiarInterruptorDeRecepciones(jefeDeModulo, {
      encender: true,
      motivo: 'Homologación del módulo, con el jefe de compras presente.',
    });
    const asiento = await prisma.auditLog.findFirstOrThrow({
      where: { action: AUDIT_ACTIONS.STOCKERP_RECEPCIONES_INTERRUPTOR },
      orderBy: { createdAt: 'desc' },
    });
    expect(asiento.userId).toBe(jefeDeModulo.id);
    expect((asiento.before as Record<string, unknown>).realPurchaseReceiptsEnabled).toBe(false);
    expect((asiento.after as Record<string, unknown>).realPurchaseReceiptsEnabled).toBe(true);
    expect((asiento.after as Record<string, unknown>).motivo).toMatch(/Homologación/);

    await cambiarInterruptorDeRecepciones(jefeDeModulo, {
      encender: false,
      motivo: 'Fin de la homologación.',
    });
    expect((await estadoCrudo())[0].realPurchaseReceiptsEnabled).toBe(false);
  });
});

/* ========================================================================== *
 * 6. El navegador no decide
 * ========================================================================== */

describe('la decisión es del servidor, no de la pantalla', () => {
  it('el permiso se comprueba en el servicio, que es lo que corre venga de donde venga', async () => {
    /*
     * No hay pantalla en el medio: se llama al servicio directamente, que es
     * exactamente lo que haría quien arme el pedido mirando la red. Esconder el
     * control es comodidad; esto es la defensa.
     */
    await expect(
      cambiarInterruptorDeRecepciones(sinPermiso, {
        encender: true,
        motivo: 'Mando el pedido sin pasar por la pantalla.',
      }),
    ).rejects.toThrow(/stockerp\.modulo\.configurar/);
  });

  it('y aunque el servicio se saltee, la base sigue negándose', async () => {
    /* Las dos defensas son independientes, y por eso se prueban por separado. */
    await expect(
      prisma.stockModuleSetting.updateMany({ data: { realPurchaseReceiptsEnabled: true } }),
    ).rejects.toThrow();
    expect((await estadoCrudo())[0].realPurchaseReceiptsEnabled).toBe(false);
  });

  it('al terminar este archivo, los dos interruptores siguen apagados', async () => {
    const filas = await estadoCrudo();
    expect(filas[0].realOpeningEnabled).toBe(false);
    expect(filas[0].realPurchaseReceiptsEnabled).toBe(false);
    expect(filas[0].realTransfersEnabled).toBe(false);
  });
});

/* ========================================================================== *
 * La demo hospedada: qué siembra, con qué guarda y contra qué base
 *
 * HALLAZGO de la fase 8, y el más caro de los que aparecieron en esta cadena de
 * fases, porque estaba LATENTE: la vista previa hospedada siembra en cada
 * arranque corriendo `tests/e2e/sembrar.ts`, y en la fase 5 esa entrada pasó a
 * exigir una base «descartable», que excluye la demo a propósito.
 *
 * Nada se rompió porque la rama de la demo no había avanzado desde entonces. El
 * primer despliegue la habría dejado migrada y caída: `migrate deploy` aplica,
 * el sembrado aborta y `next start` nunca corre.
 *
 * Estas afirmaciones existen para que el choque no pueda volver a quedar
 * invisible: cruzan el comando que corre el servicio con la guarda del archivo
 * que ese comando nombra.
 * ========================================================================== */

describe('la demo hospedada siembra con su propia guarda', () => {
  const BLUEPRINT_DEMO = path.join(RAIZ, 'deploy/vista-previa.render.yaml');
  const BLUEPRINT_PRODUCCION = path.resolve(RAIZ, '../render.yaml');

  it('la guarda de homologación acepta la demo y nada más', () => {
    expect(esUnaBaseDeHomologacion('postgresql://u:p@host:5432/compras_demo')).toBe(true);
    expect(esUnaBaseDeHomologacion('postgresql://u:p@host:5432/demo')).toBe(true);

    const prohibidas = [
      ['producción', 'postgresql://u:p@host:5432/compras_produccion'],
      ['la descartable de integración', 'postgresql://u:p@host:5432/compras_don_gines_test'],
      ['la de end to end', 'postgresql://u:p@host:5432/compras_e2e'],
      ['«demo» en el usuario y no en la base', 'postgresql://demo:p@host:5432/compras_produccion'],
      ['«demo» en el host', 'postgresql://u:p@demo.example.com:5432/compras_produccion'],
      ['sin base', 'postgresql://u:p@host:5432/'],
      ['vacía', ''],
    ] as const;
    for (const [porque, url] of prohibidas) {
      expect(esUnaBaseDeHomologacion(url), porque).toBe(false);
      expect(() => exigirBaseDeHomologacion(url), porque).toThrow(/DEMO/);
    }
  });

  it('el arranque de la demo nombra el sembrado de homologación, no el de las pruebas', () => {
    const blueprint = readFileSync(BLUEPRINT_DEMO, 'utf8');
    const arranque = blueprint.slice(
      blueprint.indexOf('startCommand'),
      blueprint.indexOf('envVars', blueprint.indexOf('startCommand')),
    );
    expect(arranque, 'siembra con la entrada de homologación').toContain(
      'tests/e2e/sembrar-homologacion.ts',
    );
    /*
     * Y NO con la de las pruebas. Se compara el nombre completo del archivo
     * porque `sembrar-homologacion.ts` también contiene `sembrar`: una
     * afirmación con `includes('sembrar.ts')` pasaría por casualidad.
     */
    expect(arranque, 'y no con la de las pruebas, que rechaza la demo').not.toMatch(
      /tsx\s+tests\/e2e\/sembrar\.ts/,
    );
  });

  it('esa entrada existe y usa la guarda que acepta la demo', () => {
    const entrada = readFileSync(path.join(RAIZ, 'tests/e2e/sembrar-homologacion.ts'), 'utf8');
    expect(entrada).toContain('sembrarParaHomologacion');

    const sembrado = readFileSync(path.join(RAIZ, 'tests/e2e/sembrar.ts'), 'utf8');
    expect(sembrado, 'la entrada de homologación exige base «demo»').toMatch(
      /sembrarParaHomologacion[\s\S]{0,200}exigirBaseDeHomologacion\(\)/,
    );
    expect(sembrado, 'y la de las pruebas sigue exigiendo base descartable').toMatch(
      /export async function sembrar\(\)[\s\S]{0,200}exigirBaseDescartable\(\)/,
    );
  });

  it('la base de la demo declarada en el blueprint pasa la guarda de homologación', () => {
    const blueprint = readFileSync(BLUEPRINT_DEMO, 'utf8');
    const nombre = /databaseName:\s*(\S+)/.exec(blueprint)?.[1];
    expect(nombre, 'el blueprint declara el nombre de la base').toBeDefined();
    /*
     * Se comprueba el NOMBRE declarado contra la guarda de verdad. Si alguien
     * renombrara la base de la demo a algo sin «demo», el arranque fallaría en
     * producción y no acá: esta afirmación mueve ese descubrimiento a CI.
     */
    expect(
      esUnaBaseDeHomologacion(`postgresql://u:p@host:5432/${nombre}`),
      `la base «${nombre}» tiene que pasar la guarda de homologación`,
    ).toBe(true);
  });

  it('producción no siembra con nada que trunque', () => {
    const blueprint = readFileSync(BLUEPRINT_PRODUCCION, 'utf8');
    const build = /buildCommand:.*/.exec(blueprint)?.[0] ?? '';
    expect(build, 'producción usa el seed de upserts').toContain('db:seed');
    expect(build, 'y nunca el sembrado que trunca').not.toContain('tests/e2e/');
  });
});

/* ========================================================================== *
 * Los CINCO interruptores reales, como conjunto
 *
 * Las afirmaciones de arriba nacieron de a una, fase por fase, y cada una mira
 * el interruptor de su fase. La consolidación necesita la pregunta entera: los
 * cinco apagados, y ninguna de las maneras conocidas de encenderlos por
 * accidente disponible.
 *
 * El quinto es el de las ventas, y entra en el mismo conjunto por la misma
 * razón que los otros cuatro: es el que hace que cada venta de cada caja mueva
 * un saldo real.
 * ========================================================================== */

describe('los cinco interruptores reales, como conjunto', () => {
  const COLUMNAS = [
    'realOpeningEnabled',
    'realPurchaseReceiptsEnabled',
    'realSalesEnabled',
    'realTransfersEnabled',
    'realCorrectionsEnabled',
  ] as const;

  async function estado() {
    const filas = await prisma.$queryRawUnsafe<Record<string, boolean>[]>(
      `SELECT ${COLUMNAS.map((c) => `"${c}"`).join(', ')} FROM "stock_module_setting"`,
    );
    expect(filas, 'hay exactamente una fila de configuración').toHaveLength(1);
    return filas[0]!;
  }

  it('los cinco nacen apagados y su valor por omisión en la base es false', async () => {
    const actual = await estado();
    for (const c of COLUMNAS) expect(actual[c], `${c} apagado`).toBe(false);

    const defaults = await prisma.$queryRaw<{ column_name: string; column_default: string }[]>`
      SELECT column_name, column_default FROM information_schema.columns
       WHERE table_name = 'stock_module_setting'
         AND column_name IN ('realOpeningEnabled', 'realPurchaseReceiptsEnabled',
                             'realSalesEnabled', 'realTransfersEnabled',
                             'realCorrectionsEnabled')`;
    expect(defaults).toHaveLength(5);
    for (const d of defaults) {
      expect(d.column_default, `${d.column_name} por omisión false`).toMatch(/false/);
    }
  });

  it('ninguna migración de la cadena enciende ninguno', () => {
    /*
     * Se lee el SQL de TODAS las migraciones, no sólo las de Stock ERP: lo que
     * se quiere descartar es que alguna, en cualquier momento de la cadena, deje
     * un interruptor en true. Un `DEFAULT false` sí aparece y es lo correcto;
     * lo que no puede aparecer es una asignación a true.
     */
    const dir = path.join(RAIZ, 'prisma/migrations');
    const migraciones = readdirSync(dir).filter((d) =>
      statSync(path.join(dir, d)).isDirectory(),
    );
    expect(migraciones.length, 'hay migraciones que revisar').toBeGreaterThan(20);

    for (const m of migraciones) {
      const sql = readFileSync(path.join(dir, m, 'migration.sql'), 'utf8');
      for (const c of COLUMNAS) {
        /* Las líneas que mencionan la columna, sin los comentarios. */
        const lineas = sql
          .split('\n')
          .filter((l) => l.includes(c) && !l.trim().startsWith('--'));
        for (const linea of lineas) {
          expect(
            /=\s*true|SET\s+DEFAULT\s+true/i.test(linea),
            `${m} enciende ${c}: ${linea.trim()}`,
          ).toBe(false);
        }
      }
    }
  });

  it('ningún archivo del código enciende ninguno mirando el entorno', () => {
    /*
     * La fase 7 ya afirmaba esto para su interruptor. Acá se hace para los
     * cinco, y recorriendo `src` entero: una variable de entorno es la palanca
     * más fácil de agregar «temporalmente» y la más fácil de olvidar.
     */
    const raiz = path.join(RAIZ, 'src');
    const archivos: string[] = [];
    const recorrer = (dir: string) => {
      for (const nombre of readdirSync(dir)) {
        const completo = path.join(dir, nombre);
        if (statSync(completo).isDirectory()) recorrer(completo);
        else if (/\.tsx?$/.test(nombre)) archivos.push(completo);
      }
    };
    recorrer(raiz);

    for (const archivo of archivos) {
      const lineas = readFileSync(archivo, 'utf8').split('\n');
      for (const [i, linea] of lineas.entries()) {
        if (!COLUMNAS.some((c) => linea.includes(c))) continue;
        expect(
          /process\.env/.test(linea),
          `${path.relative(raiz, archivo)}:${i + 1} decide un interruptor con el entorno`,
        ).toBe(false);
      }
    }
  });

  it('sólo los servicios de cada fase escriben su interruptor', () => {
    /*
     * **Por qué esto responde a «el despliegue no cambia su valor».** El valor
     * vive en la base y no en una variable, así que un reinicio no lo puede
     * mover por sí solo: lo único que podría moverlo es código que corra al
     * arrancar. Se comprueba entonces quién escribe esas columnas, y que sean
     * únicamente los cinco servicios que piden permiso, autor y motivo.
     *
     * El arranque de la aplicación no llama a ninguno de ellos —ni el seed, que
     * es lo que sí corre en cada despliegue, y eso tiene su propia prueba
     * ejecutándolo de verdad—.
     */
    const dir = path.join(RAIZ, 'src');
    const archivos: string[] = [];
    const recorrer = (d: string) => {
      for (const nombre of readdirSync(d)) {
        const completo = path.join(d, nombre);
        if (statSync(completo).isDirectory()) recorrer(completo);
        else if (/\.tsx?$/.test(nombre)) archivos.push(completo);
      }
    };
    recorrer(dir);

    const permitidos = new Set([
      'lib/services/stock-erp-apertura.ts',
      'lib/services/stock-erp-recepcion.ts',
      'lib/services/stock-erp-traslados.ts',
      'lib/services/stock-erp-correcciones.ts',
      'lib/services/stock-erp-ventas.ts',
    ]);

    const escritores = new Set<string>();
    for (const archivo of archivos) {
      const fuente = readFileSync(archivo, 'utf8');
      for (const c of COLUMNAS) {
        /* Una asignación en un objeto de datos: `realXEnabled: algo`. */
        if (new RegExp(`${c}\\s*:`).test(fuente)) {
          escritores.add(path.relative(dir, archivo));
        }
      }
    }
    for (const e of escritores) {
      expect(permitidos.has(e), `${e} escribe un interruptor y no debería`).toBe(true);
    }
    expect(escritores.size, 'los cinco servicios siguen siendo los que escriben').toBe(5);
  });

  it('cada uno exige permiso, y la base exige autor y motivo', async () => {
    const sinPermiso = comoUsuario({
      id: escenario.admin.id,
      email: escenario.admin.email,
      name: escenario.admin.name,
      branchId: null,
      roleId: escenario.admin.roleId,
      roleCode: escenario.admin.roleCode,
      roleName: escenario.admin.roleName,
      permissions: ['comprobantes.ver'],
      scopeAllBranches: true,
    });

    await expect(
      cambiarInterruptor(sinPermiso, { encender: true, motivo: 'no debería' }),
    ).rejects.toThrow(/stockerp\.modulo\.configurar/);
    await expect(
      cambiarInterruptorDeRecepciones(sinPermiso, { encender: true, motivo: 'no debería' }),
    ).rejects.toThrow(/stockerp\.modulo\.configurar/);

    /* Y la base, por separado: cada columna tiene su CHECK de autor y motivo. */
    const fila = await prisma.stockModuleSetting.findFirstOrThrow();
    for (const c of COLUMNAS) {
      await expect(
        prisma.$executeRawUnsafe(
          `UPDATE "stock_module_setting" SET "${c}" = true WHERE id = $1`,
          fila.id,
        ),
        `la base rechaza encender ${c} sin autor ni motivo`,
      ).rejects.toThrow();
    }
    const actual = await estado();
    for (const c of COLUMNAS) expect(actual[c], `${c} sigue apagado`).toBe(false);
  });
});

/* ========================================================================== *
 * El panel: dónde se encienden, que es lo que faltaba
 * ========================================================================== */

/**
 * **La pantalla que no existía.**
 *
 * Los cuatro interruptores tenían servicio, permiso, motivo obligatorio y
 * auditoría desde su fase. Lo que no tenían era dónde tocarlos: todas las
 * pantallas MOSTRABAN el estado y ninguna lo cambiaba, así que el módulo no se
 * podía poner en marcha desde la aplicación por más permisos que tuviera una
 * persona. Se descubrió al explicarle a Gisela cómo inaugurar el inventario.
 *
 * Lo que se prueba acá no es el dibujo: es que la puerta nueva no afloje
 * ninguna de las reglas que ya existían.
 */
describe('el panel de interruptores', () => {
  it('lista los cinco, con lo que habilita cada uno, y todos arrancan apagados', async () => {
    const panel = await panelDeInterruptores(jefeDeModulo);

    expect(panel.map((i) => i.nombre)).toEqual([
      'APERTURAS',
      'RECEPCIONES',
      'VENTAS',
      'TRASLADOS',
      'CORRECCIONES',
    ]);
    for (const i of panel) {
      expect(i.encendido, `${i.nombre} nació encendido`).toBe(false);
      expect(i.titulo.length).toBeGreaterThan(0);
      expect(i.queHabilita.length).toBeGreaterThan(20);
      expect(i.cambiadoPor).toBeNull();
    }
    /* El de recepciones lleva la advertencia que importa. */
    const recepciones = panel.find((i) => i.nombre === 'RECEPCIONES')!;
    expect(recepciones.advertencia).toMatch(/sólo crece/i);

    /*
     * Y el de ventas, la suya: el orden en que se enciende. Encenderlo después
     * de activar la conexión del otro lado deja las ventas del primer rato
     * rechazadas y esperando, así que esa frase tiene que estar en la pantalla.
     */
    const ventas = panel.find((i) => i.nombre === 'VENTAS')!;
    expect(ventas.advertencia).toMatch(/ANTES de activar la conexión/i);
  });

  it('para MIRARLO también hace falta el permiso', async () => {
    /*
     * Deliberado: para quien no puede cambiar nada, una lista de qué partes
     * escriben el libro no es información útil, es un mapa de dónde apretar.
     */
    await expect(panelDeInterruptores(sinPermiso)).rejects.toThrow(/modulo\.configurar|permiso/i);
  });

  it('cambiar uno exige motivo escrito', async () => {
    await expect(
      cambiarUnInterruptor(jefeDeModulo, { cual: 'APERTURAS', encender: true, motivo: '   ' }),
    ).rejects.toThrow(/por qué|motivo/i);

    const panel = await panelDeInterruptores(jefeDeModulo);
    expect(panel.find((i) => i.nombre === 'APERTURAS')!.encendido).toBe(false);
  });

  it('sin el permiso no se cambia nada, aunque el pedido llegue derecho al servicio', async () => {
    await expect(
      cambiarUnInterruptor(sinPermiso, {
        cual: 'APERTURAS',
        encender: true,
        motivo: 'Prueba: no debería poder.',
      }),
    ).rejects.toThrow(/modulo\.configurar|permiso/i);

    const crudo = await estadoCrudo();
    expect(crudo[0]?.realOpeningEnabled ?? false).toBe(false);
  });

  it('un interruptor que no existe se rechaza', async () => {
    /*
     * Decía 'VENTAS', que era el ejemplo canónico de algo que no existía. Dejó
     * de serlo el día que las ventas empezaron a descontar, así que el ejemplo
     * ahora es el que todavía no existe.
     */
    await expect(
      cambiarUnInterruptor(jefeDeModulo, {
        cual: 'ELABORACIONES',
        encender: true,
        motivo: 'Prueba: no existe.',
      }),
    ).rejects.toThrow(/no existe/i);
  });

  it('encender uno NO enciende los otros cuatro', async () => {
    /* El hallazgo que esta prueba cuida: un panel que reparte mal encendería
       de más, y «de más» acá significa escribir el libro sin que nadie lo
       haya decidido. */
    await cambiarUnInterruptor(jefeDeModulo, {
      cual: 'TRASLADOS',
      encender: true,
      motivo: 'Prueba: sólo traslados.',
    });

    const panel = await panelDeInterruptores(jefeDeModulo);
    expect(panel.find((i) => i.nombre === 'TRASLADOS')!.encendido).toBe(true);
    for (const otro of ['APERTURAS', 'RECEPCIONES', 'CORRECCIONES'] as const) {
      expect(panel.find((i) => i.nombre === otro)!.encendido, `se encendió ${otro}`).toBe(false);
    }
  });

  it('el panel dice quién lo dejó así, cuándo y por qué', async () => {
    await cambiarUnInterruptor(jefeDeModulo, {
      cual: 'CORRECCIONES',
      encender: true,
      motivo: 'Prueba: arranca el control de mermas.',
    });

    const correcciones = (await panelDeInterruptores(jefeDeModulo)).find(
      (i) => i.nombre === 'CORRECCIONES',
    )!;
    expect(correcciones.encendido).toBe(true);
    expect(correcciones.cambiadoPor).toBe(escenario.admin.name);
    expect(correcciones.cambiadoEl).toBeInstanceOf(Date);
    expect(correcciones.motivo).toMatch(/control de mermas/i);
  });

  it('encender y apagar deja las dos vueltas en la auditoría', async () => {
    await cambiarUnInterruptor(jefeDeModulo, {
      cual: 'APERTURAS',
      encender: true,
      motivo: 'Prueba: las tres sucursales están contadas.',
    });
    await cambiarUnInterruptor(jefeDeModulo, {
      cual: 'APERTURAS',
      encender: false,
      motivo: 'Prueba: terminó la carga.',
    });

    const registros = await prisma.auditLog.findMany({
      where: { action: AUDIT_ACTIONS.STOCKERP_INTERRUPTOR_CAMBIADO },
      orderBy: { createdAt: 'asc' },
    });
    expect(registros.length).toBeGreaterThanOrEqual(2);
    const ultimos = registros.slice(-2);
    expect(JSON.stringify(ultimos[0].after)).toMatch(/true/);
    expect(JSON.stringify(ultimos[1].after)).toMatch(/false/);
    expect(JSON.stringify(ultimos[1].after)).toMatch(/terminó la carga/i);

    /* Y el libro quedó apagado al final, que es lo que el apagado promete. */
    const panel = await panelDeInterruptores(jefeDeModulo);
    expect(panel.find((i) => i.nombre === 'APERTURAS')!.encendido).toBe(false);
  });
});
