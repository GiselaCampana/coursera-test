import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { prisma } from '@/lib/db';
import { limpiarBase, sembrarEscenario, comoUsuario, type Escenario } from './ayudas';
import {
  guardarPrograma,
  cambiarEstadoDelPrograma,
  programas,
  articulosRiesgosos,
  correrElRelojDeAuditorias,
  proximasOcurrencias,
} from '@/lib/services/stock-erp-auditoria-programas';
import {
  detectarIncumplimientos,
  incumplimientos,
  tableroGerencial,
  darPorVisto,
} from '@/lib/services/stock-erp-auditoria-gerencia';
import {
  verAuditoriaParaContar,
  misAuditorias,
  guardarConteo as guardarConteoCiego,
  enviarAuditoria,
  solicitarAuditoria,
} from '@/lib/services/stock-erp-auditoria';
import { fijarTolerancia } from '@/lib/services/stock-erp-tolerancias';
import {
  prepararApertura,
  verApertura,
  guardarConteo,
  marcarNoSeManeja,
  fijarCorte,
  confirmarApertura,
} from '@/lib/services/stock-erp-apertura';
import { aprobarUnidadDeExistencia } from '@/lib/services/stock-erp-unidades';
import { PERMISSIONS } from '@/lib/auth/permissions';
import { Decimal } from '@/lib/money';
import { arTodayISO, instanteDesdeHoraArgentina, ahora } from '@/lib/datetime';

/**
 * # Auditorías programadas: entrega D
 *
 * **La regla que todo esto protege: el que cuenta no puede adivinar cuándo le
 * va a tocar ni qué le van a pedir.** De ahí sale cada prueba del bloque 3.
 *
 * Y la otra, que vale para el archivo entero: **un programa no es otra forma de
 * contar, es otra forma de pedir**. Lo que llega del otro lado es una auditoría
 * igual a la que pide un propietario a mano, con el mismo recuento ciego, la
 * misma clasificación y la misma resolución. Si algo de eso se hubiera
 * duplicado, las pruebas de las entregas A, B y C no cubrirían el camino
 * automático.
 */

let escenario: Escenario;
let preparador: ReturnType<typeof comoUsuario>;
let propietaria: ReturnType<typeof comoUsuario>;

const CORTE = { fecha: '2026-09-23', hora: '20:30' };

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

const DE_APERTURA = [
  PERMISSIONS.STOCKERP_APERTURA_PREPARAR,
  PERMISSIONS.STOCKERP_ACTIVACION_HABILITAR,
  PERMISSIONS.STOCKERP_UNIDADES_CONFIGURAR,
  PERMISSIONS.STOCKERP_APERTURA_CONFIRMAR,
];
const DE_AUDITORIA = [
  PERMISSIONS.STOCKERP_RECUENTO_SOLICITAR,
  PERMISSIONS.STOCKERP_RECUENTO_RESOLVER,
  PERMISSIONS.STOCKERP_TOLERANCIA_CONFIGURAR,
  PERMISSIONS.STOCKERP_AUDITORIA_PROGRAMAR,
];

beforeEach(async () => {
  await limpiarBase();
  escenario = await sembrarEscenario();
  preparador = con(DE_APERTURA);
  propietaria = con([...DE_APERTURA, ...DE_AUDITORIA]);
  /*
   * El rol real del administrador también recibe el permiso de pedir: el reloj
   * busca un usuario con ese permiso para pedir en su nombre, y lo busca por lo
   * que dice la base, no por el objeto de sesión de la prueba.
   */
  await prisma.role.update({
    where: { id: escenario.admin.roleId },
    data: {
      permissions: {
        set: [
          ...new Set([
            ...escenario.admin.permissions,
            ...DE_APERTURA,
            ...DE_AUDITORIA,
            PERMISSIONS.STOCKERP_RECUENTO_CONTAR,
          ]),
        ],
      },
    },
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

/* ========================================================================== *
 * Escenario
 * ========================================================================== */

async function articulo(plu: string, rubro?: string) {
  const p = await prisma.product.create({
    data: {
      internalCode: plu,
      normalizedName: `ARTICULO FICTICIO ${plu}`,
      purchaseUnit: 'KG',
      saleMode: 'AL_CORTE',
      category: rubro ?? null,
      targetMarginPct: '0.45',
      marginBasis: 'SOBRE_COSTO',
      cashDiscountPct: '0',
      roundingRule: 'NEAREST_100',
    },
  });
  await aprobarUnidadDeExistencia(preparador, { productId: p.id, unidad: 'KG', confirmado: true });
  return p;
}

async function aperturaDe(branchId: string, contar: { productId: string; cantidad: string }[]) {
  const ap = await prepararApertura(preparador, { branchId, ficticia: true });
  const vista = await verApertura(preparador, ap.sessionId);
  const aContar = new Map(contar.map((c) => [c.productId, c.cantidad]));
  for (const l of vista.lineas) {
    const cantidad = aContar.get(l.productId);
    if (cantidad !== undefined) {
      await guardarConteo(preparador, { activationId: l.activationId, cantidad });
    } else if (l.estado !== 'NO_SE_MANEJA') {
      await marcarNoSeManeja(preparador, {
        activationId: l.activationId,
        motivo: 'Esta sucursal no trabaja este artículo.',
      });
    }
  }
  await fijarCorte(preparador, { sessionId: ap.sessionId, ...CORTE });
  const lista = await verApertura(preparador, ap.sessionId);
  await confirmarApertura(preparador, {
    sessionId: ap.sessionId,
    confirmado: true,
    esperado: {
      contados: lista.resumen.CONTADO,
      ceros: lista.resumen.CONTADO_CERO,
      noSeManeja: lista.resumen.NO_SE_MANEJA,
    },
  });
}

async function conCosto(productId: string, costo: string) {
  await prisma.costHistory.create({
    data: {
      productId,
      date: new Date('2026-12-01T12:00:00.000Z'),
      kind: 'COMPRA',
      unitNetPrice: costo,
      unitCost: costo,
    },
  });
}

/** Devoto con diez artículos, saldo 100 en cada uno. */
async function devotoConArticulos(cuantos = 10) {
  const arts = [];
  for (let i = 0; i < cuantos; i += 1) arts.push(await articulo(`P-${100 + i}`, 'LACTEOS'));
  await aperturaDe(
    escenario.sucursales.devoto,
    arts.map((a) => ({ productId: a.id, cantidad: '100' })),
  );
  return arts;
}

/** Adelanta la hora de todo lo planificado para que el reloj lo genere ya. */
async function adelantarLoPlanificado() {
  await prisma.stockAuditScheduleRun.updateMany({
    where: { status: 'PLANIFICADA' },
    data: { scheduledAt: new Date(ahora().getTime() - 60_000) },
  });
}

/**
 * Corre el reloj, adelanta lo que quedó planificado y lo vuelve a correr,
 * sumando los dos resultados.
 *
 * Existe porque una franja ancha puede sortear una hora que ya pasó, y
 * entonces la PRIMERA corrida genera; o una que todavía no llegó, y entonces
 * genera la segunda. Mirar sólo el resultado de la segunda hacía que la prueba
 * pasara o fallara según la hora a la que se corriera la suite, que es la peor
 * clase de prueba: la que un día falla sin que nadie haya tocado nada.
 */
async function correrHastaGenerar() {
  const uno = await correrElRelojDeAuditorias();
  await adelantarLoPlanificado();
  const dos = await correrElRelojDeAuditorias();
  return {
    dia: uno.dia,
    planificadas: uno.planificadas + dos.planificadas,
    generadas: uno.generadas + dos.generadas,
    omitidas: [...uno.omitidas, ...dos.omitidas],
  };
}

/* ========================================================================== *
 * 1. Configurar un programa
 * ========================================================================== */

describe('configurar un programa es de los propietarios', () => {
  it('1a. el operador no puede crear, listar ni apagar programas', async () => {
    await devotoConArticulos(3);
    const { id } = await guardarPrograma(propietaria, {
      nombre: 'Control de lácteos',
      branchId: escenario.sucursales.devoto,
      alcance: 'RUBRO',
      category: 'LACTEOS',
      seleccion: 'ALEATORIA',
      articulosPorAuditoria: 2,
      frecuencia: 'DIARIA',
    });

    await expect(
      guardarPrograma(escenario.operadorDevoto, {
        nombre: 'El mío',
        alcance: 'INVENTARIO_COMPLETO',
        seleccion: 'ALEATORIA',
        articulosPorAuditoria: 1,
        frecuencia: 'DIARIA',
      }),
    ).rejects.toThrow(/permiso/i);
    await expect(programas(escenario.operadorDevoto)).rejects.toThrow(/permiso/i);
    await expect(
      cambiarEstadoDelPrograma(escenario.operadorDevoto, id, false),
    ).rejects.toThrow(/permiso/i);
    await expect(proximasOcurrencias(escenario.operadorDevoto)).rejects.toThrow(/permiso/i);
    await expect(articulosRiesgosos(escenario.operadorDevoto)).rejects.toThrow(/permiso/i);
  });

  it('1b. una franja de menos de una hora se rechaza: sería previsible', async () => {
    await expect(
      guardarPrograma(propietaria, {
        nombre: 'A las nueve en punto',
        alcance: 'INVENTARIO_COMPLETO',
        seleccion: 'ALEATORIA',
        articulosPorAuditoria: 2,
        frecuencia: 'DIARIA',
        desde: '09:00',
        hasta: '09:30',
      }),
    ).rejects.toThrow(/al menos una hora/i);
  });

  it('1c. sin decir cuántos artículos, no se guarda', async () => {
    await expect(
      guardarPrograma(propietaria, {
        nombre: 'Sin cantidad',
        alcance: 'RUBRO',
        category: 'LACTEOS',
        seleccion: 'ALEATORIA',
        frecuencia: 'DIARIA',
      }),
    ).rejects.toThrow(/cuántos artículos/i);
  });

  it('1d. selección fija sin artículos elegidos, tampoco', async () => {
    await expect(
      guardarPrograma(propietaria, {
        nombre: 'Fija vacía',
        alcance: 'ARTICULOS',
        seleccion: 'FIJA',
        frecuencia: 'SEMANAL',
      }),
    ).rejects.toThrow(/elegir los artículos/i);
  });

  it('1f. un programa de todas las sucursales no se asigna a alguien de una sola', async () => {
    /*
     * Si se dejara, cada ocurrencia crearía una auditoría por local y todas
     * menos la suya se rechazarían por asignarle una sucursal a la que no
     * entra: el programa quedaría prendido fallando en silencio.
     */
    await expect(
      guardarPrograma(propietaria, {
        nombre: 'Todas, pero una persona',
        branchId: null,
        alcance: 'INVENTARIO_COMPLETO',
        seleccion: 'ALEATORIA',
        articulosPorAuditoria: 2,
        frecuencia: 'DIARIA',
        assignedToId: escenario.operadorDevoto.id,
      }),
    ).rejects.toThrow(/trabaja en una sola/i);
  });

  it('1g. ni a alguien de otra sucursal', async () => {
    await expect(
      guardarPrograma(propietaria, {
        nombre: 'Pueyrredón contado por Devoto',
        branchId: escenario.sucursales.pueyrredon,
        alcance: 'INVENTARIO_COMPLETO',
        seleccion: 'ALEATORIA',
        articulosPorAuditoria: 2,
        frecuencia: 'DIARIA',
        assignedToId: escenario.operadorDevoto.id,
      }),
    ).rejects.toThrow(/no trabaja en esa sucursal/i);
  });

  it('1e. guardar dos veces el mismo programa lo modifica y queda en la auditoría', async () => {
    const { id } = await guardarPrograma(propietaria, {
      nombre: 'Control diario',
      alcance: 'INVENTARIO_COMPLETO',
      seleccion: 'ALEATORIA',
      articulosPorAuditoria: 3,
      frecuencia: 'DIARIA',
    });
    await guardarPrograma(
      propietaria,
      {
        nombre: 'Control diario',
        alcance: 'INVENTARIO_COMPLETO',
        seleccion: 'ALEATORIA',
        articulosPorAuditoria: 8,
        frecuencia: 'DIARIA',
      },
      id,
    );

    expect(await prisma.stockAuditSchedule.count()).toBe(1);
    const lista = await programas(propietaria);
    expect(lista[0]!.articulosPorAuditoria).toBe(8);

    const entradas = await prisma.auditLog.count({
      where: { action: 'stockerp.programa_de_auditoria_configurado', entityId: id },
    });
    expect(entradas).toBe(2);
  });
});

/* ========================================================================== *
 * 2. El reloj
 * ========================================================================== */

describe('el reloj planifica y genera', () => {
  it('2a. planifica una ocurrencia por día y no la genera antes de hora', async () => {
    /*
     * El mediodía argentino de hoy, fijado: la franja de abajo (22:00 a medianoche) tiene que no
     * haber llegado todavía. Con el reloj de verdad, la prueba fallaba sola cuando la suite corría
     * entre las 22:00 y la medianoche de Buenos Aires.
     */
    const hoy = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'America/Argentina/Buenos_Aires',
    }).format(new Date());
    vi.stubEnv('APP_FAKE_TODAY', hoy);
    await devotoConArticulos(5);
    await guardarPrograma(propietaria, {
      nombre: 'Control diario de Devoto',
      branchId: escenario.sucursales.devoto,
      alcance: 'INVENTARIO_COMPLETO',
      seleccion: 'ALEATORIA',
      articulosPorAuditoria: 2,
      frecuencia: 'DIARIA',
      /* Una franja que todavía no llegó: de las 22:00 a medianoche. */
      desde: '22:00',
      hasta: '23:59',
    });

    const r = await correrElRelojDeAuditorias();
    expect(r.planificadas).toBe(1);
    expect(r.generadas).toBe(0);

    /* No hay ninguna auditoría todavía: la hora no llegó. */
    expect(await prisma.stockAuditRequest.count()).toBe(0);

    const runs = await prisma.stockAuditScheduleRun.findMany();
    expect(runs).toHaveLength(1);
    expect(runs[0]!.status).toBe('PLANIFICADA');
    expect(runs[0]!.forDate).toBe(arTodayISO());
  });

  it('2b. llamarlo cien veces no genera cien auditorías', async () => {
    await devotoConArticulos(5);
    await guardarPrograma(propietaria, {
      nombre: 'Control diario',
      branchId: escenario.sucursales.devoto,
      alcance: 'INVENTARIO_COMPLETO',
      seleccion: 'ALEATORIA',
      articulosPorAuditoria: 2,
      frecuencia: 'DIARIA',
      desde: '00:00',
      hasta: '23:59',
    });

    await correrElRelojDeAuditorias();
    await adelantarLoPlanificado();
    for (let i = 0; i < 5; i += 1) await correrElRelojDeAuditorias();

    expect(await prisma.stockAuditScheduleRun.count()).toBe(1);
    expect(await prisma.stockAuditRequest.count()).toBe(1);
  });

  it('2c. la hora sorteada no se mueve entre disparos', async () => {
    await devotoConArticulos(3);
    await guardarPrograma(propietaria, {
      nombre: 'Control diario',
      branchId: escenario.sucursales.devoto,
      alcance: 'INVENTARIO_COMPLETO',
      seleccion: 'ALEATORIA',
      articulosPorAuditoria: 2,
      frecuencia: 'DIARIA',
      desde: '22:00',
      hasta: '23:59',
    });

    await correrElRelojDeAuditorias();
    const primera = await prisma.stockAuditScheduleRun.findFirstOrThrow();
    await correrElRelojDeAuditorias();
    await correrElRelojDeAuditorias();
    const despues = await prisma.stockAuditScheduleRun.findFirstOrThrow();

    /*
     * Si la hora se sorteara en cada disparo, la tarea aparecería en el primer
     * disparo que tuviera suerte: siempre a la hora del primer disparo del día.
     */
    expect(despues.scheduledAt.toISOString()).toBe(primera.scheduledAt.toISOString());
  });

  it('2d. genera la auditoría, con su plazo, y le aparece al colaborador', async () => {
    const arts = await devotoConArticulos(6);
    await guardarPrograma(propietaria, {
      nombre: 'Control diario',
      branchId: escenario.sucursales.devoto,
      alcance: 'INVENTARIO_COMPLETO',
      seleccion: 'ALEATORIA',
      articulosPorAuditoria: 3,
      frecuencia: 'DIARIA',
      desde: '00:00',
      hasta: '23:59',
      plazoHoras: 8,
      assignedToId: escenario.operadorDevoto.id,
    });

    const r = await correrHastaGenerar();
    expect(r.generadas).toBe(1);

    const solicitud = await prisma.stockAuditRequest.findFirstOrThrow({
      include: { items: true },
    });
    expect(solicitud.items).toHaveLength(3);
    expect(solicitud.dueAt).not.toBeNull();
    expect(solicitud.assignedToId).toBe(escenario.operadorDevoto.id);
    expect(arts.map((a) => a.id)).toEqual(expect.arrayContaining(solicitud.items.map((i) => i.productId)));

    /* Y le aparece a quien la tiene que hacer, como cualquier otra. */
    const mias = await misAuditorias(escenario.operadorDevoto);
    expect(mias).toHaveLength(1);
    expect(mias[0]!.total).toBe(3);
  });

  it('2e. un programa apagado no genera nada', async () => {
    await devotoConArticulos(3);
    const { id } = await guardarPrograma(propietaria, {
      nombre: 'Control diario',
      branchId: escenario.sucursales.devoto,
      alcance: 'INVENTARIO_COMPLETO',
      seleccion: 'ALEATORIA',
      articulosPorAuditoria: 2,
      frecuencia: 'DIARIA',
      desde: '00:00',
      hasta: '23:59',
    });
    await cambiarEstadoDelPrograma(propietaria, id, false);

    const r = await correrElRelojDeAuditorias();
    expect(r.planificadas).toBe(0);
    expect(await prisma.stockAuditRequest.count()).toBe(0);
  });

  it('2f. sin artículos que contar, la ocurrencia se omite con su motivo', async () => {
    /* Sucursal sin apertura: no hay nada activo que contar. */
    await guardarPrograma(propietaria, {
      nombre: 'Control de una sucursal vacía',
      branchId: escenario.sucursales.pueyrredon,
      alcance: 'INVENTARIO_COMPLETO',
      seleccion: 'ALEATORIA',
      articulosPorAuditoria: 2,
      frecuencia: 'DIARIA',
      desde: '00:00',
      hasta: '23:59',
    });

    const r = await correrHastaGenerar();

    expect(r.generadas).toBe(0);
    expect(r.omitidas[0]!.motivo).toMatch(/no hay artículos/i);

    const run = await prisma.stockAuditScheduleRun.findFirstOrThrow();
    expect(run.status).toBe('OMITIDA');
    expect(run.skipReason).toMatch(/no hay artículos/i);
  });
});

/* ========================================================================== *
 * 3. El que cuenta no sabe nada del programa
 * ========================================================================== */

describe('desde el lado del colaborador, una programada es igual a una pedida a mano', () => {
  async function unaProgramada() {
    await devotoConArticulos(6);
    await guardarPrograma(propietaria, {
      nombre: 'Control sorpresa de lácteos',
      branchId: escenario.sucursales.devoto,
      alcance: 'INVENTARIO_COMPLETO',
      seleccion: 'ALEATORIA',
      articulosPorAuditoria: 3,
      /*
       * Diaria y no semanal: un semanal cae un día por semana y la prueba
       * fallaría o pasaría según el día en que se corra, que es la peor clase
       * de prueba. Que la frecuencia no se filtre se prueba igual: lo que se
       * mira es lo que recibe el colaborador.
       */
      frecuencia: 'DIARIA',
      desde: '00:00',
      hasta: '23:59',
      assignedToId: escenario.operadorDevoto.id,
      nota: 'Heladera chica.',
    });
    await correrHastaGenerar();
    const s = await prisma.stockAuditRequest.findFirstOrThrow();
    return s.id;
  }

  /**
   * Las palabras que serían una fuga de verdad.
   *
   * NO entra «programa» a secas: `programadaPara` es «cuándo hay que hacerla» y
   * existe desde la entrega A en toda auditoría, salga de donde salga. Saber a
   * qué hora le apareció la tarea no le dice nada del calendario, y además lo
   * necesita para hacerla. Lo que no puede ver es de qué programa salió, cada
   * cuánto corre y con qué criterio eligió.
   */
  const FUGAS = [
    /scheduleId|schedule|programId/i,
    /frecuencia|frequency|semanal|quincenal|mensual|diaria/i,
    /aleatori|selection|seleccion|riesgo|sorteo|franja|window/i,
  ];

  it('3a. su vista no nombra el programa, ni la frecuencia, ni el criterio', async () => {
    const requestId = await unaProgramada();

    const vista = await verAuditoriaParaContar(escenario.operadorDevoto, requestId);
    const texto = JSON.stringify(vista);

    /*
     * Lo que esta prueba impide: que alguien, para «dar contexto», le agregue a
     * la tarea de dónde salió. Saber que es un control semanal de lácteos es
     * saber cuándo va a ser el próximo.
     */
    for (const fuga of FUGAS) expect(texto, `nombra ${fuga}`).not.toMatch(fuga);
    /* Y, sobre todo, el nombre del programa, que es el que cuenta la historia. */
    expect(texto).not.toMatch(/sorpresa/i);
    expect(texto).not.toMatch(/esperad|diferencia|tolerancia/i);
    /* Y sí trae lo que necesita para contar. */
    expect(vista.articulos).toHaveLength(3);
    expect(vista.nota).toBe('Heladera chica.');
  });

  it('3b. tampoco por la lista de sus recuentos', async () => {
    await unaProgramada();
    const texto = JSON.stringify(await misAuditorias(escenario.operadorDevoto));
    for (const fuga of FUGAS) expect(texto, `nombra ${fuga}`).not.toMatch(fuga);
    expect(texto).not.toMatch(/sorpresa/i);
  });

  it('3c. y no llega a ninguna de las consultas de programación', async () => {
    await unaProgramada();
    await expect(proximasOcurrencias(escenario.operadorDevoto)).rejects.toThrow(/permiso/i);
    await expect(programas(escenario.operadorDevoto)).rejects.toThrow(/permiso/i);
    await expect(articulosRiesgosos(escenario.operadorDevoto)).rejects.toThrow(/permiso/i);
  });

  it('3d. el circuito sigue siendo el mismo: cuenta, envía y se alerta igual', async () => {
    const requestId = await unaProgramada();
    const vista = await verAuditoriaParaContar(escenario.operadorDevoto, requestId);

    for (const a of vista.articulos) {
      await fijarTolerancia(propietaria, {
        alcance: 'ARTICULO',
        productId: a.productId,
        porcentaje: '1',
      });
      await conCosto(a.productId, '1000');
      await guardarConteoCiego(escenario.operadorDevoto, {
        requestId,
        productId: a.productId,
        cantidad: '80',
      });
    }
    await enviarAuditoria(escenario.operadorDevoto, requestId);

    /*
     * Las alertas salen del mismo camino de la entrega C. Si la programación
     * hubiera duplicado el circuito, acá no habría ninguna.
     */
    const alertas = await prisma.stockAuditAlert.findMany({ where: { requestId } });
    expect(alertas).toHaveLength(3);
    expect(alertas.every((a) => a.classification === 'FALTANTE_FUERA_DE_TOLERANCIA')).toBe(true);
  });
});

/* ========================================================================== *
 * 4. Las sugerencias por riesgo
 * ========================================================================== */

describe('qué artículos conviene mirar', () => {
  it('4a. los que vienen dando diferencias salen primero', async () => {
    const arts = await devotoConArticulos(4);
    const [problematico, tranquilo] = arts;
    await conCosto(problematico!.id, '2000');
    await conCosto(tranquilo!.id, '2000');
    for (const a of arts) {
      await fijarTolerancia(propietaria, { alcance: 'ARTICULO', productId: a.id, porcentaje: '1' });
    }

    /* Tres auditorías donde el problemático da mal y el tranquilo da bien. */
    for (let i = 0; i < 3; i += 1) {
      const { id } = await solicitarAuditoria(propietaria, {
        branchId: escenario.sucursales.devoto,
        alcance: 'ARTICULOS',
        productIds: [problematico!.id, tranquilo!.id],
        programadaPara: ahora(),
      });
      await guardarConteoCiego(propietaria, {
        requestId: id,
        productId: problematico!.id,
        cantidad: '80',
      });
      await guardarConteoCiego(propietaria, {
        requestId: id,
        productId: tranquilo!.id,
        cantidad: '100',
      });
      await enviarAuditoria(propietaria, id);
    }

    const riesgosos = await articulosRiesgosos(propietaria, {
      branchId: escenario.sucursales.devoto,
    });
    expect(riesgosos[0]!.productId).toBe(problematico!.id);
    expect(riesgosos[0]!.diferencias).toBe(3);
    expect(riesgosos[0]!.perdidaAlCosto).not.toBeNull();

    /* Y el puntaje viene con la fila: un «auditá esto» sin por qué no se usa. */
    expect(Number(riesgosos[0]!.puntaje)).toBeGreaterThan(0);
  });

  it('4b. un sobrante no cancela un faltante', async () => {
    const arts = await devotoConArticulos(2);
    const [a] = arts;
    await conCosto(a!.id, '1000');
    await fijarTolerancia(propietaria, { alcance: 'ARTICULO', productId: a!.id, porcentaje: '1' });

    /* Primero falta 20, después sobra 20. */
    for (const cantidad of ['80', '120']) {
      const { id } = await solicitarAuditoria(propietaria, {
        branchId: escenario.sucursales.devoto,
        alcance: 'ARTICULOS',
        productIds: [a!.id],
        programadaPara: ahora(),
      });
      await guardarConteoCiego(propietaria, { requestId: id, productId: a!.id, cantidad });
      await enviarAuditoria(propietaria, id);
      /* El saldo no cambia porque nadie aprobó ningún ajuste. */
    }

    const riesgosos = await articulosRiesgosos(propietaria, {
      branchId: escenario.sucursales.devoto,
    });
    const fila = riesgosos.find((r) => r.productId === a!.id)!;
    expect(fila.diferencias).toBe(2);
    /*
     * Si el sobrante restara, la pérdida daría cero y el artículo parecería
     * tranquilo. Si sobra jamón y falta queso, no es que no pasó nada.
     */
    expect(Number(fila.perdidaAlCosto)).toBeGreaterThan(0);
  });

  it('4c. un programa POR_RIESGO manda a contar los más riesgosos', async () => {
    const arts = await devotoConArticulos(6);
    const problematicos = arts.slice(0, 2);
    for (const a of arts) {
      await conCosto(a.id, '1000');
      await fijarTolerancia(propietaria, { alcance: 'ARTICULO', productId: a.id, porcentaje: '1' });
    }
    for (let i = 0; i < 3; i += 1) {
      const { id } = await solicitarAuditoria(propietaria, {
        branchId: escenario.sucursales.devoto,
        alcance: 'ARTICULOS',
        productIds: problematicos.map((p) => p.id),
        programadaPara: ahora(),
      });
      for (const p of problematicos) {
        await guardarConteoCiego(propietaria, { requestId: id, productId: p.id, cantidad: '70' });
      }
      await enviarAuditoria(propietaria, id);
    }

    await guardarPrograma(propietaria, {
      nombre: 'Los que vienen fallando',
      branchId: escenario.sucursales.devoto,
      alcance: 'INVENTARIO_COMPLETO',
      seleccion: 'POR_RIESGO',
      articulosPorAuditoria: 2,
      frecuencia: 'DIARIA',
      desde: '00:00',
      hasta: '23:59',
    });
    await correrHastaGenerar();

    const ultima = await prisma.stockAuditRequest.findFirstOrThrow({
      orderBy: { createdAt: 'desc' },
      include: { items: true },
    });
    expect(ultima.items).toHaveLength(2);
    expect(ultima.items.map((i) => i.productId).sort()).toEqual(
      problematicos.map((p) => p.id).sort(),
    );
  });

  it('4d. sin historia, por riesgo completa al azar en vez de mandar una lista corta', async () => {
    await devotoConArticulos(6);
    await guardarPrograma(propietaria, {
      nombre: 'Por riesgo, recién arrancando',
      branchId: escenario.sucursales.devoto,
      alcance: 'INVENTARIO_COMPLETO',
      seleccion: 'POR_RIESGO',
      articulosPorAuditoria: 4,
      frecuencia: 'DIARIA',
      desde: '00:00',
      hasta: '23:59',
    });
    await correrHastaGenerar();

    const s = await prisma.stockAuditRequest.findFirstOrThrow({ include: { items: true } });
    /* Cuatro, no cero: una auditoría de dos artículos el primer mes no sirve. */
    expect(s.items).toHaveLength(4);
  });
});

/* ========================================================================== *
 * 5. Lo que no se cumplió
 * ========================================================================== */

describe('incumplimientos', () => {
  it('5a. una auditoría vencida sin enviar genera un incidente, y uno solo', async () => {
    const arts = await devotoConArticulos(2);
    await solicitarAuditoria(propietaria, {
      branchId: escenario.sucursales.devoto,
      alcance: 'ARTICULOS',
      productIds: [arts[0]!.id],
      programadaPara: new Date(ahora().getTime() - 86_400_000),
      venceEl: new Date(ahora().getTime() - 3_600_000),
    });

    const r1 = await detectarIncumplimientos();
    expect(r1.incumplidas).toBe(1);

    /* El detector corre cada hora: una vencida no puede dar veinticuatro avisos. */
    const r2 = await detectarIncumplimientos();
    expect(r2.incumplidas).toBe(0);
    expect(await prisma.stockAuditIncident.count()).toBe(1);

    const lista = await incumplimientos(propietaria);
    expect(lista[0]!.tipo).toBe('AUDITORIA_INCUMPLIDA');
    expect(lista[0]!.detalle).toMatch(/venció/i);
    expect(lista[0]!.visto).toBe(false);
  });

  it('5b. un recuento enviado tarde también', async () => {
    const arts = await devotoConArticulos(2);
    const { id } = await solicitarAuditoria(propietaria, {
      branchId: escenario.sucursales.devoto,
      alcance: 'ARTICULOS',
      productIds: [arts[0]!.id],
      programadaPara: new Date(ahora().getTime() - 86_400_000),
      venceEl: new Date(ahora().getTime() - 7_200_000),
    });
    await guardarConteoCiego(propietaria, {
      requestId: id,
      productId: arts[0]!.id,
      cantidad: '100',
    });
    await enviarAuditoria(propietaria, id);

    const r = await detectarIncumplimientos();
    expect(r.fueraDePlazo).toBe(1);
    /* Y no se cuenta además como incumplida: se envió, tarde, pero se envió. */
    expect(r.incumplidas).toBe(0);

    const lista = await incumplimientos(propietaria);
    expect(lista[0]!.detalle).toMatch(/después del plazo/i);
  });

  it('5c. un artículo con tres diferencias es recurrente, y avisa una vez', async () => {
    const arts = await devotoConArticulos(2);
    const a = arts[0]!;
    await conCosto(a.id, '1000');
    await fijarTolerancia(propietaria, { alcance: 'ARTICULO', productId: a.id, porcentaje: '1' });

    for (let i = 0; i < 3; i += 1) {
      const { id } = await solicitarAuditoria(propietaria, {
        branchId: escenario.sucursales.devoto,
        alcance: 'ARTICULOS',
        productIds: [a.id],
        programadaPara: ahora(),
      });
      await guardarConteoCiego(propietaria, { requestId: id, productId: a.id, cantidad: '80' });
      await enviarAuditoria(propietaria, id);
    }

    const r1 = await detectarIncumplimientos();
    expect(r1.recurrentes).toBe(1);
    const r2 = await detectarIncumplimientos();
    expect(r2.recurrentes).toBe(0);

    const lista = await incumplimientos(propietaria, { soloPendientes: true });
    const recurrente = lista.find((i) => i.tipo === 'DIFERENCIA_RECURRENTE')!;
    expect(recurrente.detalle).toMatch(/3 diferencias/);
    expect(recurrente.veces).toBe(3);
  });

  it('5d. darlo por visto lo saca de lo pendiente pero no lo borra', async () => {
    const arts = await devotoConArticulos(2);
    await solicitarAuditoria(propietaria, {
      branchId: escenario.sucursales.devoto,
      alcance: 'ARTICULOS',
      productIds: [arts[0]!.id],
      programadaPara: new Date(ahora().getTime() - 86_400_000),
      venceEl: new Date(ahora().getTime() - 3_600_000),
    });
    await detectarIncumplimientos();
    const [uno] = await incumplimientos(propietaria);

    await darPorVisto(propietaria, uno!.id);

    expect(await incumplimientos(propietaria, { soloPendientes: true })).toHaveLength(0);
    const todos = await incumplimientos(propietaria);
    expect(todos).toHaveLength(1);
    expect(todos[0]!.visto).toBe(true);
  });

  it('5e. el operador no ve ningún incumplimiento', async () => {
    await expect(incumplimientos(escenario.operadorDevoto)).rejects.toThrow(/permiso/i);
    await expect(darPorVisto(escenario.operadorDevoto, 'x')).rejects.toThrow(/permiso/i);
  });
});

/* ========================================================================== *
 * 6. El tablero gerencial
 * ========================================================================== */

describe('el tablero gerencial', () => {
  it('6a. cumplimiento, pérdidas y las peores sucursales y artículos', async () => {
    const arts = await devotoConArticulos(3);
    for (const a of arts) {
      await conCosto(a.id, '1000');
      await fijarTolerancia(propietaria, { alcance: 'ARTICULO', productId: a.id, porcentaje: '1' });
    }

    /* Una enviada en plazo, con una diferencia de 20 kg. */
    const { id: enPlazo } = await solicitarAuditoria(propietaria, {
      branchId: escenario.sucursales.devoto,
      alcance: 'ARTICULOS',
      productIds: [arts[0]!.id],
      programadaPara: ahora(),
      venceEl: new Date(ahora().getTime() + 86_400_000),
    });
    await guardarConteoCiego(propietaria, {
      requestId: enPlazo,
      productId: arts[0]!.id,
      cantidad: '80',
    });
    await enviarAuditoria(propietaria, enPlazo);

    /* Y una que venció sin enviarse. */
    await solicitarAuditoria(propietaria, {
      branchId: escenario.sucursales.devoto,
      alcance: 'ARTICULOS',
      productIds: [arts[1]!.id],
      programadaPara: new Date(ahora().getTime() - 86_400_000),
      venceEl: new Date(ahora().getTime() - 3_600_000),
    });

    const t = await tableroGerencial(propietaria);

    expect(t.total.pedidas).toBe(2);
    expect(t.total.enviadas).toBe(1);
    expect(t.total.incumplidas).toBe(1);
    /* Una de dos con plazo llegó a tiempo. */
    expect(t.total.cumplimientoPct).toBe('50');
    /* Veinte kilos a $1.000. */
    expect(t.total.perdidaAlCosto).toBe('20000');

    expect(t.porSucursal[0]!.sucursal).toBe('Devoto');
    expect(t.porSucursal[0]!.diferencias).toBe(1);
    expect(t.peoresArticulos[0]!.plu).toBe(arts[0]!.internalCode);
    expect(t.peoresArticulos[0]!.perdidaAlCosto).toBe('20000');
  });

  it('6b. los meses sin auditorías aparecen igual: un mes vacío es un dato', async () => {
    const t = await tableroGerencial(propietaria, { meses: 6 });
    expect(t.meses).toHaveLength(6);
    expect(t.meses.every((m) => m.pedidas === 0)).toBe(true);
    expect(t.total.cumplimientoPct).toBeNull();
  });

  it('6c. un sobrante no descuenta de las pérdidas', async () => {
    const arts = await devotoConArticulos(2);
    const a = arts[0]!;
    await conCosto(a.id, '1000');
    await fijarTolerancia(propietaria, { alcance: 'ARTICULO', productId: a.id, porcentaje: '1' });

    for (const cantidad of ['80', '130']) {
      const { id } = await solicitarAuditoria(propietaria, {
        branchId: escenario.sucursales.devoto,
        alcance: 'ARTICULOS',
        productIds: [a.id],
        programadaPara: ahora(),
      });
      await guardarConteoCiego(propietaria, { requestId: id, productId: a.id, cantidad });
      await enviarAuditoria(propietaria, id);
    }

    const t = await tableroGerencial(propietaria);
    /*
     * Falta 20 y sobra 30. Si se restaran, la pérdida daría «menos diez mil»,
     * que no significa nada. Lo que se perdió son veinte kilos.
     */
    expect(t.total.perdidaAlCosto).toBe('20000');
  });

  it('6d. el operador no llega al tablero', async () => {
    await expect(tableroGerencial(escenario.operadorDevoto)).rejects.toThrow(/permiso/i);
  });
});
