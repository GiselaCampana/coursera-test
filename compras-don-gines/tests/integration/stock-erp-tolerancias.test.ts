import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { prisma } from '@/lib/db';
import { limpiarBase, sembrarEscenario, comoUsuario, type Escenario } from './ayudas';
import {
  solicitarAuditoria,
  verAuditoriaParaContar,
  guardarConteo as guardarConteoCiego,
  enviarAuditoria,
} from '@/lib/services/stock-erp-auditoria';
import {
  fijarTolerancia,
  darDeBajaTolerancia,
  tolerancias,
  toleranciaDe,
} from '@/lib/services/stock-erp-tolerancias';
import {
  auditoriasParaResolver,
  verAuditoriaParaResolver,
  resolverDiferencia,
} from '@/lib/services/stock-erp-auditoria-resolucion';
import {
  confirmarLineaDeRecuento,
  recuentosDeLaSucursal,
  abrirRecuento,
  guardarCantidadFisica,
} from '@/lib/services/stock-erp-correcciones';
import {
  prepararApertura,
  verApertura,
  guardarConteo,
  contarEnCero,
  marcarNoSeManeja,
  fijarCorte,
  confirmarApertura,
} from '@/lib/services/stock-erp-apertura';
import { aprobarUnidadDeExistencia } from '@/lib/services/stock-erp-unidades';
import { PERMISSIONS } from '@/lib/auth/permissions';
import { Decimal } from '@/lib/money';

/**
 * # Tolerancias y resolución: la entrega B de la auditoría ciega
 *
 * Tres cosas se prueban acá, y las tres son reglas que la usuaria pidió por su
 * nombre:
 *
 * 1. **La tolerancia más específica gana**, y no hay tolerancia universal. Sin
 *    una configurada, la diferencia queda `SIN_TOLERANCIA`, que no es «está
 *    bien».
 * 2. **Resolver es de los propietarios.** El que contó no puede aceptar,
 *    clasificar, mandar a contar de nuevo ni aprobar un ajuste, ni siquiera
 *    sobre lo que él mismo contó.
 * 3. **Enviar un recuento no mueve el stock, y resolverlo tampoco lo mueve
 *    solo.** De las cuatro decisiones, una sola escribe el libro, y esa además
 *    exige `stockerp.ajuste`.
 */

let escenario: Escenario;
let preparador: ReturnType<typeof comoUsuario>;
/** Propietaria con todo lo de auditoría, pero SIN el permiso de ajuste. */
let propietaria: ReturnType<typeof comoUsuario>;
/** Propietaria que además puede ajustar: es la única que mueve el libro. */
let propietariaConAjuste: ReturnType<typeof comoUsuario>;

const CORTE = { fecha: '2026-09-23', hora: '20:30' };
const MANANA = new Date('2026-12-16T13:00:00.000Z');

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
  PERMISSIONS.STOCKERP_RECUENTO_PREPARAR,
];

beforeEach(async () => {
  await limpiarBase();
  escenario = await sembrarEscenario();
  preparador = con(DE_APERTURA);
  propietaria = con([...DE_APERTURA, ...DE_AUDITORIA]);
  propietariaConAjuste = con([...DE_APERTURA, ...DE_AUDITORIA, PERMISSIONS.STOCKERP_AJUSTE]);
});

afterEach(() => vi.restoreAllMocks());

/* ========================================================================== *
 * Escenario
 * ========================================================================== */

async function articulo(plu: string, opciones: { rubro?: string; familyId?: string } = {}) {
  const p = await prisma.product.create({
    data: {
      internalCode: plu,
      normalizedName: `ARTICULO FICTICIO ${plu}`,
      purchaseUnit: 'KG',
      saleMode: 'AL_CORTE',
      category: opciones.rubro ?? null,
      familyId: opciones.familyId ?? null,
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
      if (new Decimal(cantidad).isZero()) await contarEnCero(preparador, l.activationId);
      else await guardarConteo(preparador, { activationId: l.activationId, cantidad });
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

/** Costo y precio de venta, para que la valorización tenga de dónde salir. */
async function conCostoYPrecio(productId: string, costo: string, precio: string) {
  await prisma.costHistory.create({
    data: {
      productId,
      date: new Date('2026-12-01T12:00:00.000Z'),
      kind: 'COMPRA',
      unitNetPrice: costo,
      unitCost: costo,
    },
  });
  await prisma.salePriceHistory.create({
    data: {
      productId,
      costBasis: costo,
      marginBasis: 'SOBRE_COSTO',
      marginPct: '0.45',
      suggestedPricePerKg: precio,
      approvedPricePerKg: precio,
      pricePer100g: new Decimal(precio).dividedBy(10).toString(),
      pricePerQuarter: new Decimal(precio).dividedBy(4).toString(),
      cashDiscountPct: '0',
      validFrom: new Date('2026-12-01T12:00:00.000Z'),
    },
  });
}

/**
 * Una auditoría ya enviada sobre un artículo: saldo esperado, lo contado, y la
 * línea lista para que los propietarios decidan.
 */
async function auditoriaEnviada(
  saldo: string,
  contado: string,
  opciones: { rubro?: string; familyId?: string } = {},
) {
  const art = await articulo('A-100', opciones);
  await aperturaDe(escenario.sucursales.devoto, [{ productId: art.id, cantidad: saldo }]);
  const { id: requestId } = await solicitarAuditoria(propietaria, {
    branchId: escenario.sucursales.devoto,
    alcance: 'ARTICULOS',
    productIds: [art.id],
    assignedToId: escenario.operadorDevoto.id,
    programadaPara: MANANA,
  });
  await guardarConteoCiego(escenario.operadorDevoto, { requestId, productId: art.id, cantidad: contado });
  await enviarAuditoria(escenario.operadorDevoto, requestId);
  const linea = await prisma.stockCountLine.findFirstOrThrow({ where: { productId: art.id } });
  return { art, requestId, lineaId: linea.id };
}

async function saldoDe(productId: string, branchId: string) {
  const s = await prisma.stockBalance.findUnique({
    where: { productId_branchId: { productId, branchId } },
  });
  return s ? s.quantity.toString() : null;
}

/* ========================================================================== *
 * 1. Cuál de todas le toca a un artículo
 * ========================================================================== */

describe('la tolerancia más específica gana', () => {
  it('1a. la del artículo le gana a la de su familia y a la de su rubro', async () => {
    const familia = await prisma.productFamily.create({
      data: { name: 'QUESOS DUROS', normalized: 'quesos duros' },
    });
    const art = await articulo('A-100', { rubro: 'LACTEOS', familyId: familia.id });

    await fijarTolerancia(propietaria, { alcance: 'RUBRO', category: 'LACTEOS', porcentaje: '5' });
    await fijarTolerancia(propietaria, { alcance: 'FAMILIA', familyId: familia.id, porcentaje: '3' });
    await fijarTolerancia(propietaria, { alcance: 'ARTICULO', productId: art.id, porcentaje: '1' });

    const tol = await toleranciaDe(art.id);
    expect(tol!.alcance).toBe('ARTICULO');
    expect(tol!.percent!.toString()).toBe('0.01');
  });

  it('1b. sin la del artículo, manda la de la familia', async () => {
    const familia = await prisma.productFamily.create({
      data: { name: 'QUESOS DUROS', normalized: 'quesos duros' },
    });
    const art = await articulo('A-100', { rubro: 'LACTEOS', familyId: familia.id });

    await fijarTolerancia(propietaria, { alcance: 'RUBRO', category: 'LACTEOS', porcentaje: '5' });
    await fijarTolerancia(propietaria, { alcance: 'FAMILIA', familyId: familia.id, porcentaje: '3' });

    const tol = await toleranciaDe(art.id);
    expect(tol!.alcance).toBe('FAMILIA');
    expect(tol!.percent!.toString()).toBe('0.03');
  });

  it('1c. una tolerancia dada de baja no se aplica, y queda la de abajo', async () => {
    const art = await articulo('A-100', { rubro: 'LACTEOS' });
    await fijarTolerancia(propietaria, { alcance: 'RUBRO', category: 'LACTEOS', porcentaje: '5' });
    const propia = await fijarTolerancia(propietaria, {
      alcance: 'ARTICULO',
      productId: art.id,
      porcentaje: '1',
    });

    expect((await toleranciaDe(art.id))!.alcance).toBe('ARTICULO');

    await darDeBajaTolerancia(propietaria, propia.id);

    const tol = await toleranciaDe(art.id);
    expect(tol!.alcance).toBe('RUBRO');
    expect(tol!.percent!.toString()).toBe('0.05');
  });

  it('1d. sin ninguna configurada no hay tolerancia, y eso no es cero', async () => {
    const art = await articulo('A-100', { rubro: 'LACTEOS' });
    expect(await toleranciaDe(art.id)).toBeNull();
  });

  it('1e. fijar dos veces el mismo alcance MODIFICA, no duplica', async () => {
    const art = await articulo('A-100');
    const primera = await fijarTolerancia(propietaria, {
      alcance: 'ARTICULO',
      productId: art.id,
      porcentaje: '1',
    });
    const segunda = await fijarTolerancia(propietaria, {
      alcance: 'ARTICULO',
      productId: art.id,
      porcentaje: '4',
    });

    expect(segunda.id).toBe(primera.id);
    expect(segunda.creada).toBe(false);
    expect(await prisma.stockTolerance.count()).toBe(1);
    expect((await toleranciaDe(art.id))!.percent!.toString()).toBe('0.04');

    /* Y el valor anterior queda en la auditoría: subir una tolerancia se ve. */
    const entrada = await prisma.auditLog.findFirst({
      where: { action: 'stockerp.tolerancia_fijada', entityId: primera.id },
      orderBy: { createdAt: 'desc' },
    });
    expect(JSON.stringify(entrada!.before)).toContain('0.01');
  });

  it('1f. dos tolerancias del mismo rubro no se pueden cargar: la base lo impide', async () => {
    await fijarTolerancia(propietaria, { alcance: 'RUBRO', category: 'LACTEOS', porcentaje: '5' });

    /*
     * El intento directo contra la base, salteando el servicio. Es la prueba de
     * que la unicidad está donde tiene que estar: con la clave compuesta sobre
     * columnas que admiten NULL, PostgreSQL habría aceptado esta segunda fila,
     * porque NULL nunca es igual a NULL.
     */
    await expect(
      prisma.stockTolerance.create({
        data: { scope: 'RUBRO', scopeKey: 'RUBRO:LACTEOS', category: 'LACTEOS', percent: '0.2' },
      }),
    ).rejects.toThrow();
  });
});

/* ========================================================================== *
 * 2. Quién puede fijarlas
 * ========================================================================== */

describe('las tolerancias las fijan los propietarios', () => {
  it('2a. el operador no puede fijar, ni listar, ni dar de baja', async () => {
    const art = await articulo('A-100');
    const tol = await fijarTolerancia(propietaria, {
      alcance: 'ARTICULO',
      productId: art.id,
      porcentaje: '2',
    });

    await expect(
      fijarTolerancia(escenario.operadorDevoto, {
        alcance: 'ARTICULO',
        productId: art.id,
        porcentaje: '50',
      }),
    ).rejects.toThrow(/permiso/i);
    await expect(tolerancias(escenario.operadorDevoto)).rejects.toThrow(/permiso/i);
    await expect(darDeBajaTolerancia(escenario.operadorDevoto, tol.id)).rejects.toThrow(/permiso/i);

    /* Y el intento queda registrado: subirse la propia tolerancia dice algo. */
    const intentos = await prisma.auditLog.count({
      where: { action: 'stockerp.intento_rechazado', userId: escenario.operadorDevoto.id },
    });
    expect(intentos).toBeGreaterThanOrEqual(3);
  });

  it('2b. una tolerancia tiene que tener al menos una de las dos formas', async () => {
    const art = await articulo('A-100');
    await expect(
      fijarTolerancia(propietaria, { alcance: 'ARTICULO', productId: art.id }),
    ).rejects.toThrow(/al menos una/i);
  });

  it('2c. cero y negativo se rechazan, con la razón de cada uno', async () => {
    const art = await articulo('A-100');
    await expect(
      fijarTolerancia(propietaria, { alcance: 'ARTICULO', productId: art.id, porcentaje: '0' }),
    ).rejects.toThrow(/no tolera nada/i);
    await expect(
      fijarTolerancia(propietaria, { alcance: 'ARTICULO', productId: art.id, absoluta: '-1' }),
    ).rejects.toThrow(/negativa/i);
  });

  it('2d. el porcentaje se guarda como fracción y se muestra como porcentaje', async () => {
    const art = await articulo('A-100');
    await fijarTolerancia(propietaria, {
      alcance: 'ARTICULO',
      productId: art.id,
      porcentaje: '2,5',
      absoluta: '0,3',
    });

    const fila = await prisma.stockTolerance.findFirstOrThrow();
    expect(fila.percent!.toString()).toBe('0.025');

    const listadas = await tolerancias(propietaria);
    expect(listadas[0]!.porcentaje).toBe('2.5');
    expect(listadas[0]!.absoluta).toBe('0.3');
  });
});

/* ========================================================================== *
 * 3. Resolver es de los propietarios
 * ========================================================================== */

describe('resolver una diferencia es de los propietarios', () => {
  it('3a. el que contó no puede resolver lo que contó', async () => {
    const { lineaId, requestId } = await auditoriaEnviada('10', '8');

    await expect(
      resolverDiferencia(escenario.operadorDevoto, { lineaId, decision: 'ACEPTADA', nota: 'da igual' }),
    ).rejects.toThrow(/permiso/i);
    await expect(
      resolverDiferencia(escenario.operadorDevoto, { lineaId, decision: 'AJUSTE_APROBADO', nota: 'x' }),
    ).rejects.toThrow(/permiso/i);
    await expect(auditoriasParaResolver(escenario.operadorDevoto)).rejects.toThrow(/permiso/i);
    await expect(verAuditoriaParaResolver(escenario.operadorDevoto, requestId)).rejects.toThrow(
      /permiso/i,
    );
  });

  it('3b. el operador tampoco llega a los números por la vista que sí tiene', async () => {
    const { requestId } = await auditoriaEnviada('10', '8');

    /*
     * La auditoría ya está enviada y resuelta a medias por nadie: la vista del
     * que cuenta tiene que seguir sin decir nada. Se mira el objeto entero.
     */
    const vista = await verAuditoriaParaContar(escenario.operadorDevoto, requestId);
    const texto = JSON.stringify(vista);
    expect(texto).not.toMatch(/esperad/i);
    expect(texto).not.toMatch(/diferencia/i);
    expect(texto).not.toMatch(/tolerancia/i);
    expect(texto).not.toMatch(/clasificacion|clase/i);
    expect(texto).not.toMatch(/"10"/);
  });
});

/* ========================================================================== *
 * 4. La vista de los propietarios sí trae todo
 * ========================================================================== */

describe('la vista para resolver trae la diferencia, la tolerancia y el valor', () => {
  it('4a. faltante fuera de tolerancia, con su porcentaje y su valorización', async () => {
    const { art, requestId } = await auditoriaEnviada('100', '94');
    await conCostoYPrecio(art.id, '1000', '2500');
    await fijarTolerancia(propietaria, { alcance: 'ARTICULO', productId: art.id, porcentaje: '2' });

    const vista = await verAuditoriaParaResolver(propietaria, requestId);
    const linea = vista.lineas[0]!;

    expect(linea.esperado).toBe('100');
    expect(linea.contado).toBe('94');
    expect(linea.diferencia).toBe('-6');
    expect(linea.diferenciaPct).toBe('-6');
    expect(linea.clase).toBe('FALTANTE_FUERA_DE_TOLERANCIA');
    expect(linea.margen).toBe('2');
    expect(linea.toleranciaAlcance).toBe('ARTICULO');

    /* Seis kilos a $1.000 de costo, que se iban a vender a $2.500. */
    expect(linea.valorAlCosto).toBe('-6000');
    expect(linea.valorDeVenta).toBe('-15000');
    expect(linea.contadoPor).toBe(escenario.operadorDevoto.name);
    expect(vista.pendientes).toBe(1);
  });

  it('4b. sin costo cargado, la valorización es null y no cero', async () => {
    const { requestId } = await auditoriaEnviada('100', '94');

    const vista = await verAuditoriaParaResolver(propietaria, requestId);
    /*
     * Un artículo sin costo no vale cero. Un faltante que figura en cero no lo
     * mira nadie, y ese es justo el que hay que mirar.
     */
    expect(vista.lineas[0]!.valorAlCosto).toBeNull();
    expect(vista.lineas[0]!.valorDeVenta).toBeNull();
  });

  it('4c. sin tolerancia configurada queda SIN_TOLERANCIA, no «dentro de lo normal»', async () => {
    const { requestId } = await auditoriaEnviada('100', '94');

    const vista = await verAuditoriaParaResolver(propietaria, requestId);
    expect(vista.lineas[0]!.clase).toBe('SIN_TOLERANCIA');
    expect(vista.lineas[0]!.margen).toBeNull();
  });

  it('4d. el tablero cuenta las pendientes y las que están fuera de tolerancia', async () => {
    const { art, requestId } = await auditoriaEnviada('100', '94');
    await fijarTolerancia(propietaria, { alcance: 'ARTICULO', productId: art.id, porcentaje: '2' });

    const tablero = await auditoriasParaResolver(propietaria);
    const fila = tablero.find((t) => t.id === requestId)!;
    expect(fila.contados).toBe(1);
    expect(fila.pendientes).toBe(1);
    expect(fila.fueraDeTolerancia).toBe(1);
  });
});

/* ========================================================================== *
 * 5. Las cuatro decisiones, y cuál mueve el libro
 * ========================================================================== */

describe('de las cuatro decisiones, una sola toca las existencias', () => {
  it('5a. aceptar NO mueve el stock', async () => {
    const { art, requestId, lineaId } = await auditoriaEnviada('10', '8');
    const antes = await saldoDe(art.id, escenario.sucursales.devoto);

    const r = await resolverDiferencia(propietariaConAjuste, {
      lineaId,
      decision: 'ACEPTADA',
      causa: 'ELABORACION_O_RECORTE',
      nota: 'Se fue en el feteado de la semana; se registra como merma aparte.',
    });

    expect(r.movioElStock).toBe(false);
    expect(await saldoDe(art.id, escenario.sucursales.devoto)).toBe(antes);
    expect(await prisma.stockLedger.count({ where: { productId: art.id, type: 'ADJUSTMENT_OUT' } })).toBe(0);

    const vista = await verAuditoriaParaResolver(propietaria, requestId);
    expect(vista.lineas[0]!.resolucion!.decision).toBe('ACEPTADA');
    expect(vista.pendientes).toBe(0);
    /* Sin pendientes, la auditoría queda cerrada. */
    expect(vista.estado).toBe('CERRADA');
  });

  it('5b. aceptar una diferencia fuera de tolerancia EXIGE escribir por qué', async () => {
    const { art, lineaId } = await auditoriaEnviada('100', '94');
    await fijarTolerancia(propietaria, { alcance: 'ARTICULO', productId: art.id, porcentaje: '2' });

    /*
     * El punto donde una auditoría se vuelve un trámite: aceptar todo sin decir
     * nada. Dentro de tolerancia no se pide explicación; fuera, sí.
     */
    await expect(
      resolverDiferencia(propietaria, { lineaId, decision: 'ACEPTADA' }),
    ).rejects.toThrow(/escribir por qué/i);
  });

  it('5c. dentro de tolerancia se acepta sin nota: la explicación es la tolerancia', async () => {
    const { art, lineaId } = await auditoriaEnviada('100', '99');
    await fijarTolerancia(propietaria, { alcance: 'ARTICULO', productId: art.id, porcentaje: '2' });

    const r = await resolverDiferencia(propietaria, { lineaId, decision: 'ACEPTADA' });
    expect(r.clase).toBe('DENTRO_DE_TOLERANCIA');
    expect(r.movioElStock).toBe(false);
  });

  it('5d. aprobar el ajuste SIN el permiso de ajuste no mueve nada', async () => {
    const { art, lineaId } = await auditoriaEnviada('10', '8');
    const antes = await saldoDe(art.id, escenario.sucursales.devoto);

    await expect(
      resolverDiferencia(propietaria, {
        lineaId,
        decision: 'AJUSTE_APROBADO',
        nota: 'Faltan dos kilos y los doy por perdidos.',
      }),
    ).rejects.toThrow();

    expect(await saldoDe(art.id, escenario.sucursales.devoto)).toBe(antes);
    /* Y no quedó una resolución escrita para un ajuste que no se aplicó. */
    expect(await prisma.stockAuditResolution.count()).toBe(0);
  });

  it('5e. aprobar el ajuste CON el permiso fija la física como nueva referencia', async () => {
    const { art, requestId, lineaId } = await auditoriaEnviada('10', '8');

    const r = await resolverDiferencia(propietariaConAjuste, {
      lineaId,
      decision: 'AJUSTE_APROBADO',
      causa: 'FALTANTE',
      nota: 'Faltan dos kilos; se investigó y no aparecieron.',
    });

    expect(r.movioElStock).toBe(true);
    /* La existencia física pasa a ser la del libro. */
    expect(await saldoDe(art.id, escenario.sucursales.devoto)).toBe('8');

    const movimiento = await prisma.stockLedger.findFirstOrThrow({
      where: { productId: art.id, type: 'ADJUSTMENT_OUT' },
    });
    expect(movimiento.quantity.toString()).toBe('2');

    const vista = await verAuditoriaParaResolver(propietaria, requestId);
    expect(vista.lineas[0]!.resolucion!.causa).toBe('FALTANTE');
  });

  it('5f. aprobar el ajuste exige escribir el motivo', async () => {
    const { lineaId } = await auditoriaEnviada('10', '8');
    await expect(
      resolverDiferencia(propietariaConAjuste, { lineaId, decision: 'AJUSTE_APROBADO' }),
    ).rejects.toThrow(/motivo/i);
  });

  it('5g. pedir un recuento nuevo crea otra auditoría, igual de ciega', async () => {
    const { art, lineaId } = await auditoriaEnviada('10', '8');

    const r = await resolverDiferencia(propietaria, {
      lineaId,
      decision: 'RECUENTO_NUEVO',
      nota: 'Que lo cuente de vuelta.',
    });

    expect(r.movioElStock).toBe(false);
    expect(r.nuevaAuditoriaId).not.toBeNull();

    /*
     * La nueva es ciega como la primera: el que cuenta no se entera de que es
     * una verificación de un número que no coincidió, ni de cuál era.
     */
    const nueva = await verAuditoriaParaContar(escenario.operadorDevoto, r.nuevaAuditoriaId!);
    expect(nueva.articulos).toHaveLength(1);
    expect(nueva.articulos[0]!.productId).toBe(art.id);
    expect(nueva.articulos[0]!.cantidadContada).toBeNull();
    const texto = JSON.stringify(nueva);
    expect(texto).not.toMatch(/esperad|diferencia|tolerancia/i);
    expect(texto).not.toMatch(/"10"|"8"/);
  });

  it('5h. dejar en investigación queda escrito, con autor y fecha', async () => {
    const { requestId, lineaId } = await auditoriaEnviada('10', '8');

    await resolverDiferencia(propietaria, {
      lineaId,
      decision: 'EN_INVESTIGACION',
      nota: 'Pregunto en el turno tarde.',
    });

    const vista = await verAuditoriaParaResolver(propietaria, requestId);
    expect(vista.lineas[0]!.resolucion!.decision).toBe('EN_INVESTIGACION');
    expect(vista.lineas[0]!.resolucion!.decidioPor).toBe(escenario.admin.name);
    expect(vista.lineas[0]!.resolucion!.decidioEl).toBeInstanceOf(Date);
  });

  it('5i. la misma línea no se resuelve dos veces', async () => {
    const { lineaId } = await auditoriaEnviada('10', '8');
    await resolverDiferencia(propietaria, {
      lineaId,
      decision: 'EN_INVESTIGACION',
      nota: 'Averiguo.',
    });
    await expect(
      resolverDiferencia(propietaria, { lineaId, decision: 'ACEPTADA', nota: 'Y ahora acepto.' }),
    ).rejects.toThrow(/ya fue resuelta/i);
  });
});

/* ========================================================================== *
 * 6. Una línea de auditoría no se ajusta por la puerta de al lado
 * ========================================================================== */

describe('las líneas de una auditoría no se confirman desde Correcciones', () => {
  /**
   * El agujero que esta prueba cierra, encontrado releyendo el propio diseño:
   * `stock_count_session` es la misma tabla para un recuento correctivo y para
   * una auditoría ciega. Mientras las sesiones de auditoría aparecían en la
   * lista de recuentos de Correcciones, un propietario con el permiso de ajuste
   * podía confirmar una línea desde ahí; el ajuste se aplicaba igual, pero
   * **sin resolución**: la existencia cambiaba y el historial no decía quién
   * había clasificado esa diferencia ni como qué.
   */
  it('6a. confirmar una línea de auditoría desde el camino correctivo se rechaza', async () => {
    const { art, lineaId } = await auditoriaEnviada('10', '8');
    const antes = await saldoDe(art.id, escenario.sucursales.devoto);

    await expect(
      confirmarLineaDeRecuento(propietariaConAjuste, {
        lineaId,
        confirmado: true,
        motivo: 'Lo ajusto desde acá y listo.',
      }),
    ).rejects.toThrow(/se resuelve desde Diferencias/i);

    expect(await saldoDe(art.id, escenario.sucursales.devoto)).toBe(antes);
    expect(await prisma.stockAuditResolution.count()).toBe(0);
  });

  it('6b. y esas sesiones tampoco figuran en la lista de recuentos correctivos', async () => {
    await auditoriaEnviada('10', '8');

    const lista = await recuentosDeLaSucursal(
      con([...DE_APERTURA, ...DE_AUDITORIA, PERMISSIONS.STOCKERP_VER]),
      { branchId: escenario.sucursales.devoto },
    );
    expect(lista).toHaveLength(0);
  });

  it('6c. un recuento correctivo de verdad sí se sigue confirmando desde ahí', async () => {
    /*
     * El control de arriba no puede romper lo que ya andaba: un recuento abierto
     * a mano, sin auditoría detrás, se cierra como siempre.
     */
    const art = await articulo('A-200');
    await aperturaDe(escenario.sucursales.devoto, [{ productId: art.id, cantidad: '10' }]);
    const quienCuenta = con([...DE_APERTURA, ...DE_AUDITORIA, PERMISSIONS.STOCKERP_VER]);
    const sesion = await abrirRecuento(quienCuenta, {
      branchId: escenario.sucursales.devoto,
      nombre: 'Control de la heladera',
    });
    await guardarCantidadFisica(quienCuenta, {
      sessionId: sesion.sessionId,
      productId: art.id,
      cantidadFisica: '9',
    });
    const linea = await prisma.stockCountLine.findFirstOrThrow({
      where: { sessionId: sesion.sessionId, productId: art.id },
    });

    const r = await confirmarLineaDeRecuento(propietariaConAjuste, {
      lineaId: linea.id,
      confirmado: true,
      motivo: 'Falta un kilo, lo ajusto.',
    });
    expect(r.ok).toBe(true);
    expect(await saldoDe(art.id, escenario.sucursales.devoto)).toBe('9');
  });
});

/* ========================================================================== *
 * 7. Lo que queda escrito
 * ========================================================================== */

describe('todo queda en el historial', () => {
  it('7a. la resolución guarda la tolerancia que se aplicó, congelada', async () => {
    const { art, requestId, lineaId } = await auditoriaEnviada('100', '94');
    await fijarTolerancia(propietaria, { alcance: 'ARTICULO', productId: art.id, porcentaje: '2' });

    await resolverDiferencia(propietaria, {
      lineaId,
      decision: 'ACEPTADA',
      nota: 'Lo asumo como pérdida del mes.',
    });

    /* Después alguien afloja la tolerancia al 20 %. */
    await fijarTolerancia(propietaria, { alcance: 'ARTICULO', productId: art.id, porcentaje: '20' });

    /*
     * La decisión de ayer se tiene que seguir entendiendo: se tomó cuando esos
     * seis kilos estaban fuera de límites, y así tiene que leerse. Si la vista
     * recalculara con la tolerancia de hoy, el historial diría que se aceptó una
     * diferencia que estaba dentro de lo normal, que es otra historia.
     */
    const vista = await verAuditoriaParaResolver(propietaria, requestId);
    expect(vista.lineas[0]!.clase).toBe('FALTANTE_FUERA_DE_TOLERANCIA');
    expect(vista.lineas[0]!.margen).toBe('2');
  });

  it('7b. cada resolución escribe su entrada de auditoría', async () => {
    const { lineaId } = await auditoriaEnviada('10', '8');
    await resolverDiferencia(propietaria, {
      lineaId,
      decision: 'ACEPTADA',
      nota: 'Se rompió un frasco; lo vio el encargado.',
    });

    const entrada = await prisma.auditLog.findFirstOrThrow({
      where: { action: 'stockerp.auditoria_resuelta', entityId: lineaId },
    });
    const texto = JSON.stringify(entrada.after);
    expect(texto).toContain('ACEPTADA');
    expect(texto).toContain('-2');
    expect(entrada.reason).toContain('frasco');
    expect(entrada.userId).toBe(escenario.admin.id);
  });
});
