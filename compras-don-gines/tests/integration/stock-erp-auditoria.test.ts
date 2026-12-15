import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { prisma } from '@/lib/db';
import { limpiarBase, sembrarEscenario, comoUsuario, type Escenario } from './ayudas';
import {
  solicitarAuditoria,
  misAuditorias,
  verAuditoriaParaContar,
  guardarConteo as guardarConteoCiego,
  enviarAuditoria,
} from '@/lib/services/stock-erp-auditoria';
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
 * **La auditoría ciega: el que cuenta no sabe qué le tiene que dar.**
 *
 * Lo que se prueba acá no es que la pantalla esconda un número: es que el
 * servidor **no lo manda**. Por eso casi todas las aserciones miran el objeto
 * entero serializado y no campo por campo. Un campo nuevo con el saldo adentro
 * no se nota en una lista de campos esperados, y así fue como apareció la fuga
 * de `saldoAnterior` en la vista previa de una recepción.
 *
 * El otro eje es la autonomía al revés: el empleado **no abre** recuentos. Sólo
 * cuenta lo que le pidieron, en su sucursal, y mandarlo no mueve ni un gramo.
 */

let escenario: Escenario;
/** Quien prepara aperturas y aprueba unidades: un propietario. */
let preparador: ReturnType<typeof comoUsuario>;
/** Un propietario que además puede pedir auditorías. */
let propietaria: ReturnType<typeof comoUsuario>;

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

beforeEach(async () => {
  await limpiarBase();
  escenario = await sembrarEscenario();
  preparador = con([
    PERMISSIONS.STOCKERP_APERTURA_PREPARAR,
    PERMISSIONS.STOCKERP_ACTIVACION_HABILITAR,
    PERMISSIONS.STOCKERP_UNIDADES_CONFIGURAR,
    PERMISSIONS.STOCKERP_APERTURA_CONFIRMAR,
  ]);
  propietaria = con([
    PERMISSIONS.STOCKERP_APERTURA_PREPARAR,
    PERMISSIONS.STOCKERP_ACTIVACION_HABILITAR,
    PERMISSIONS.STOCKERP_UNIDADES_CONFIGURAR,
    PERMISSIONS.STOCKERP_APERTURA_CONFIRMAR,
    PERMISSIONS.STOCKERP_RECUENTO_SOLICITAR,
  ]);
});

afterEach(() => vi.restoreAllMocks());

/* ========================================================================== *
 * Escenario
 * ========================================================================== */

async function articulo(plu: string, familia?: string) {
  const p = await prisma.product.create({
    data: {
      internalCode: plu,
      normalizedName: `ARTICULO FICTICIO ${plu}`,
      purchaseUnit: 'KG',
      saleMode: 'AL_CORTE',
      category: familia ?? null,
      targetMarginPct: '0.45',
      marginBasis: 'SOBRE_COSTO',
      cashDiscountPct: '0',
      roundingRule: 'NEAREST_100',
    },
  });
  await aprobarUnidadDeExistencia(preparador, { productId: p.id, unidad: 'KG', confirmado: true });
  return p;
}

/** Deja la sucursal con apertura confirmada y los saldos dados. */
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

/** Un artículo con saldo 10 en Devoto y una auditoría pedida sobre él. */
async function auditoriaDeUnArticulo(saldo = '10') {
  const art = await articulo('A-100');
  await aperturaDe(escenario.sucursales.devoto, [{ productId: art.id, cantidad: saldo }]);
  const { id } = await solicitarAuditoria(propietaria, {
    branchId: escenario.sucursales.devoto,
    alcance: 'ARTICULOS',
    productIds: [art.id],
    assignedToId: escenario.operadorDevoto.id,
    programadaPara: MANANA,
    nota: 'Contá la heladera chica.',
  });
  return { art, requestId: id };
}

/* ========================================================================== *
 * 1. Ciega: el servidor no manda lo que no tiene que mandar
 * ========================================================================== */

describe('el recuento es ciego: el saldo esperado no sale del servidor', () => {
  it('1a. la vista del que cuenta no trae saldo, diferencia ni nada parecido', async () => {
    const { requestId } = await auditoriaDeUnArticulo('10');

    const vista = await verAuditoriaParaContar(escenario.operadorDevoto, requestId);
    const texto = JSON.stringify(vista);

    /*
     * Se revisa el objeto ENTERO, no los campos que uno espera. Si mañana
     * alguien agrega «ultimoRecuento» o «toleranciaAplicable» al tipo, esto se
     * cae, que es exactamente para lo que está.
     */
    expect(texto).not.toMatch(/esperad/i);
    expect(texto).not.toMatch(/diferencia/i);
    expect(texto).not.toMatch(/tolerancia/i);
    expect(texto).not.toMatch(/costo|valoriz/i);
    expect(texto).not.toMatch(/"10"/);

    /* Y sí trae lo que necesita para contar. */
    expect(vista.articulos).toHaveLength(1);
    expect(vista.articulos[0]!.plu).toBe('A-100');
    expect(vista.articulos[0]!.unidad).toBe('KG');
    expect(vista.articulos[0]!.cantidadContada).toBeNull();
    expect(vista.nota).toBe('Contá la heladera chica.');
  });

  it('1b. guardar no le devuelve la diferencia: contar no es adivinar', async () => {
    const { art, requestId } = await auditoriaDeUnArticulo('10');

    /* Cuenta 8 donde el libro dice 10: una diferencia de dos kilos. */
    const r = await guardarConteoCiego(escenario.operadorDevoto, {
      requestId,
      productId: art.id,
      cantidad: '8',
    });

    expect(r).toEqual({ guardado: true, contados: 1, total: 1 });
    expect(JSON.stringify(r)).not.toMatch(/diferencia|esperad|-2/);
  });

  it('1c. el saldo esperado SÍ queda guardado: es con lo que van a comparar', async () => {
    const { art, requestId } = await auditoriaDeUnArticulo('10');
    await guardarConteoCiego(escenario.operadorDevoto, {
      requestId,
      productId: art.id,
      cantidad: '8',
    });

    const linea = await prisma.stockCountLine.findFirst({ where: { productId: art.id } });
    expect(linea!.expectedQuantity.toString()).toBe('10');
    expect(linea!.countedQuantity.toString()).toBe('8');
    expect(linea!.difference.toString()).toBe('-2');
  });

  it('1d. volver a abrirla después de contar sigue sin revelar nada', async () => {
    const { art, requestId } = await auditoriaDeUnArticulo('10');
    await guardarConteoCiego(escenario.operadorDevoto, {
      requestId,
      productId: art.id,
      cantidad: '8',
      observaciones: 'Había dos cajas abiertas.',
    });

    const vista = await verAuditoriaParaContar(escenario.operadorDevoto, requestId);
    expect(JSON.stringify(vista)).not.toMatch(/esperad|diferencia/i);
    /* Lo suyo sí vuelve: lo que escribió y lo que anotó. */
    expect(vista.articulos[0]!.cantidadContada).toBe('8');
    expect(vista.articulos[0]!.observaciones).toBe('Había dos cajas abiertas.');
    expect(vista.contados).toBe(1);
  });

  it('1e. enviar contesta que quedó registrada, y nada más', async () => {
    const { art, requestId } = await auditoriaDeUnArticulo('10');
    await guardarConteoCiego(escenario.operadorDevoto, {
      requestId,
      productId: art.id,
      cantidad: '8',
    });

    const r = await enviarAuditoria(escenario.operadorDevoto, requestId);
    expect(r).toEqual({ enviada: true, contados: 1, total: 1 });
    expect(JSON.stringify(r)).not.toMatch(/diferencia|esperad|fuera de tolerancia/i);
  });
});

/* ========================================================================== *
 * 2. Enviar no mueve el stock
 * ========================================================================== */

describe('enviar un recuento no toca el inventario definitivo', () => {
  it('2a. el saldo sigue siendo el que era', async () => {
    const { art, requestId } = await auditoriaDeUnArticulo('10');
    await guardarConteoCiego(escenario.operadorDevoto, {
      requestId,
      productId: art.id,
      cantidad: '8',
    });
    await enviarAuditoria(escenario.operadorDevoto, requestId);

    const saldo = await prisma.stockBalance.findUnique({
      where: {
        productId_branchId: { productId: art.id, branchId: escenario.sucursales.devoto },
      },
    });
    expect(saldo!.quantity.toString()).toBe('10');
  });

  it('2b. y no se escribió ni un movimiento en el libro', async () => {
    const { art, requestId } = await auditoriaDeUnArticulo('10');
    const antes = await prisma.stockLedger.count();

    await guardarConteoCiego(escenario.operadorDevoto, {
      requestId,
      productId: art.id,
      cantidad: '8',
    });
    await enviarAuditoria(escenario.operadorDevoto, requestId);

    expect(await prisma.stockLedger.count()).toBe(antes);
  });

  it('2c. la línea queda sin resolver: la decisión es de los propietarios', async () => {
    const { art, requestId } = await auditoriaDeUnArticulo('10');
    await guardarConteoCiego(escenario.operadorDevoto, {
      requestId,
      productId: art.id,
      cantidad: '8',
    });
    await enviarAuditoria(escenario.operadorDevoto, requestId);

    const linea = await prisma.stockCountLine.findFirst({ where: { productId: art.id } });
    expect(linea!.resolution).toBeNull();
    expect(linea!.operationId).toBeNull();
  });
});

/* ========================================================================== *
 * 3. Sólo se cuenta lo que se pidió
 * ========================================================================== */

describe('el empleado no elige qué contar: lo recibe', () => {
  it('3a. no puede pedir una auditoría', async () => {
    await expect(
      solicitarAuditoria(escenario.operadorDevoto, {
        branchId: escenario.sucursales.devoto,
        alcance: 'INVENTARIO_COMPLETO',
        programadaPara: MANANA,
      }),
    ).rejects.toThrow();
  });

  it('3b. no puede contar un artículo que no está en la lista', async () => {
    const { requestId } = await auditoriaDeUnArticulo('10');
    const otro = await articulo('A-200');
    await aperturaDe(escenario.sucursales.pueyrredon, [{ productId: otro.id, cantidad: '5' }]);

    await expect(
      guardarConteoCiego(escenario.operadorDevoto, {
        requestId,
        productId: otro.id,
        cantidad: '1',
      }),
    ).rejects.toThrow(/no está en la lista/i);

    /* Y el intento queda registrado: dice algo aunque no prospere. */
    const intentos = await prisma.auditLog.count({
      where: { action: 'stockerp.auditoria_fuera_de_lista' },
    });
    expect(intentos).toBe(1);
  });

  it('3c. no ve ni abre la auditoría de otra sucursal', async () => {
    const art = await articulo('A-300');
    await aperturaDe(escenario.sucursales.pueyrredon, [{ productId: art.id, cantidad: '7' }]);
    const { id } = await solicitarAuditoria(propietaria, {
      branchId: escenario.sucursales.pueyrredon,
      alcance: 'ARTICULOS',
      productIds: [art.id],
      programadaPara: MANANA,
    });

    await expect(verAuditoriaParaContar(escenario.operadorDevoto, id)).rejects.toThrow(
      /No existe esa auditoría/,
    );
    expect((await misAuditorias(escenario.operadorDevoto)).map((a) => a.id)).not.toContain(id);
  });

  it('3d. la asignada a otra persona no es suya, aunque sea de su sucursal', async () => {
    const art = await articulo('A-400');
    await aperturaDe(escenario.sucursales.devoto, [{ productId: art.id, cantidad: '3' }]);
    const { id } = await solicitarAuditoria(propietaria, {
      branchId: escenario.sucursales.devoto,
      alcance: 'ARTICULOS',
      productIds: [art.id],
      assignedToId: escenario.operadorDevoto.id,
      programadaPara: MANANA,
    });

    /* El cajero de la misma sucursal no la ve: tiene dueño. */
    const cajero = comoUsuario({
      ...escenario.operadorDevoto,
      id: 'otro-usuario',
      email: 'otro@test.local',
    });
    await expect(verAuditoriaParaContar(cajero, id)).rejects.toThrow(/No existe esa auditoría/);
  });

  it('3e. sin dueño es del turno: la toma cualquiera de esa sucursal', async () => {
    const art = await articulo('A-500');
    await aperturaDe(escenario.sucursales.devoto, [{ productId: art.id, cantidad: '3' }]);
    const { id } = await solicitarAuditoria(propietaria, {
      branchId: escenario.sucursales.devoto,
      alcance: 'ARTICULOS',
      productIds: [art.id],
      programadaPara: MANANA,
    });

    const vista = await verAuditoriaParaContar(escenario.operadorDevoto, id);
    expect(vista.articulos).toHaveLength(1);
  });

  it('3f. no se le asigna a alguien que no trabaja en esa sucursal', async () => {
    const art = await articulo('A-600');
    await aperturaDe(escenario.sucursales.devoto, [{ productId: art.id, cantidad: '3' }]);

    await expect(
      solicitarAuditoria(propietaria, {
        branchId: escenario.sucursales.devoto,
        alcance: 'ARTICULOS',
        productIds: [art.id],
        assignedToId: escenario.operadorPueyrredon.id,
        programadaPara: MANANA,
      }),
    ).rejects.toThrow(/no trabaja en/i);
  });
});

/* ========================================================================== *
 * 4. El alcance se resuelve al pedir
 * ========================================================================== */

describe('el alcance se resuelve cuando se pide, y queda escrito', () => {
  it('4a. por rubro toma los artículos de ese rubro, y los guarda', async () => {
    const quesos1 = await articulo('Q-100', 'Quesos');
    const quesos2 = await articulo('Q-200', 'Quesos');
    const fiambre = await articulo('F-100', 'Fiambres');
    await aperturaDe(escenario.sucursales.devoto, [
      { productId: quesos1.id, cantidad: '4' },
      { productId: quesos2.id, cantidad: '5' },
      { productId: fiambre.id, cantidad: '6' },
    ]);

    const { id, articulos } = await solicitarAuditoria(propietaria, {
      branchId: escenario.sucursales.devoto,
      alcance: 'RUBRO',
      category: 'Quesos',
      programadaPara: MANANA,
    });
    expect(articulos).toBe(2);

    const vista = await verAuditoriaParaContar(escenario.operadorDevoto, id);
    expect(vista.articulos.map((a) => a.plu).sort()).toEqual(['Q-100', 'Q-200']);
  });

  it('4b. si después se mueve un artículo de rubro, la lista pedida no cambia', async () => {
    /*
     * La lista se congela al pedir. Una auditoría cuyo alcance se recalcula
     * sola no se puede auditar: nadie podría decir después qué se pidió contar.
     */
    const queso = await articulo('Q-300', 'Quesos');
    await aperturaDe(escenario.sucursales.devoto, [{ productId: queso.id, cantidad: '4' }]);
    const { id } = await solicitarAuditoria(propietaria, {
      branchId: escenario.sucursales.devoto,
      alcance: 'RUBRO',
      category: 'Quesos',
      programadaPara: MANANA,
    });

    await prisma.product.update({ where: { id: queso.id }, data: { category: 'Otra cosa' } });

    const vista = await verAuditoriaParaContar(escenario.operadorDevoto, id);
    expect(vista.articulos.map((a) => a.plu)).toEqual(['Q-300']);
  });

  it('4c. un alcance que no alcanza a nadie se rechaza: no se pide una auditoría vacía', async () => {
    await expect(
      solicitarAuditoria(propietaria, {
        branchId: escenario.sucursales.devoto,
        alcance: 'RUBRO',
        category: 'Un rubro que no existe',
        programadaPara: MANANA,
      }),
    ).rejects.toThrow(/no alcanza a ningún artículo/i);
  });
});

/* ========================================================================== *
 * 5. El ciclo, de punta a punta
 * ========================================================================== */

describe('el circuito completo, sin propietarios en el medio', () => {
  it('5a. la recibe, la cuenta entera y la envía', async () => {
    const uno = await articulo('C-100');
    const dos = await articulo('C-200');
    await aperturaDe(escenario.sucursales.devoto, [
      { productId: uno.id, cantidad: '10' },
      { productId: dos.id, cantidad: '20' },
    ]);
    const { id } = await solicitarAuditoria(propietaria, {
      branchId: escenario.sucursales.devoto,
      alcance: 'ARTICULOS',
      productIds: [uno.id, dos.id],
      assignedToId: escenario.operadorDevoto.id,
      programadaPara: MANANA,
    });

    /* Le aparece sola en su lista. */
    const pendientes = await misAuditorias(escenario.operadorDevoto);
    expect(pendientes.map((a) => a.id)).toContain(id);
    expect(pendientes.find((a) => a.id === id)!.total).toBe(2);
    expect(pendientes.find((a) => a.id === id)!.contados).toBe(0);

    await guardarConteoCiego(escenario.operadorDevoto, {
      requestId: id,
      productId: uno.id,
      cantidad: '10',
    });
    const parcial = await guardarConteoCiego(escenario.operadorDevoto, {
      requestId: id,
      productId: dos.id,
      cantidad: '18',
    });
    expect(parcial.contados).toBe(2);

    const enviada = await enviarAuditoria(escenario.operadorDevoto, id);
    expect(enviada.enviada).toBe(true);

    /* Enviada deja de estar pendiente. */
    expect((await misAuditorias(escenario.operadorDevoto)).map((a) => a.id)).not.toContain(id);
  });

  it('5b. enviada, no se le cargan cantidades nuevas', async () => {
    const { art, requestId } = await auditoriaDeUnArticulo('10');
    await guardarConteoCiego(escenario.operadorDevoto, {
      requestId,
      productId: art.id,
      cantidad: '8',
    });
    await enviarAuditoria(escenario.operadorDevoto, requestId);

    await expect(
      guardarConteoCiego(escenario.operadorDevoto, {
        requestId,
        productId: art.id,
        cantidad: '9',
      }),
    ).rejects.toThrow(/ya fue enviada/i);
  });

  it('5c. enviar dos veces contesta lo mismo, no rompe', async () => {
    const { art, requestId } = await auditoriaDeUnArticulo('10');
    await guardarConteoCiego(escenario.operadorDevoto, {
      requestId,
      productId: art.id,
      cantidad: '8',
    });

    const primera = await enviarAuditoria(escenario.operadorDevoto, requestId);
    const segunda = await enviarAuditoria(escenario.operadorDevoto, requestId);
    expect(segunda).toEqual(primera);
  });

  it('5d. no se envía una auditoría sin contar nada', async () => {
    const { requestId } = await auditoriaDeUnArticulo('10');
    await expect(enviarAuditoria(escenario.operadorDevoto, requestId)).rejects.toThrow(
      /no hay nada que enviar/i,
    );
  });

  it('5e. contar de nuevo el mismo artículo corrige, no duplica', async () => {
    const { art, requestId } = await auditoriaDeUnArticulo('10');
    await guardarConteoCiego(escenario.operadorDevoto, {
      requestId,
      productId: art.id,
      cantidad: '8',
    });
    const segunda = await guardarConteoCiego(escenario.operadorDevoto, {
      requestId,
      productId: art.id,
      cantidad: '9',
    });

    expect(segunda.contados).toBe(1);
    const lineas = await prisma.stockCountLine.findMany({ where: { productId: art.id } });
    expect(lineas).toHaveLength(1);
    expect(lineas[0]!.countedQuantity.toString()).toBe('9');
  });
});

/* ========================================================================== *
 * 6. Las pantallas tampoco pueden revelar lo que no reciben
 * ========================================================================== */

describe('las pantallas del recuento ciego no nombran nada del libro', () => {
  /**
   * Prueba sobre el código fuente, a propósito.
   *
   * Lo que falla acá no es un comportamiento: es que alguien, para «hacerla más
   * útil», le agregue a la pantalla el saldo esperado o la diferencia. Eso no
   * rompe ninguna prueba de comportamiento —la pantalla andaría perfecto— y es
   * exactamente la forma en que un recuento ciego deja de serlo.
   *
   * Hoy ni siquiera podrían: el servicio no manda esos datos. Pero el día que
   * alguien agregue una consulta propia en la pantalla, esto lo frena.
   */
  const PROHIBIDAS = [
    /saldoEsperado/,
    /expectedQuantity/,
    /\bdifference\b/,
    /diferencia/i,
    /stockBalance/,
    /tolerancia/i,
    /unitCost|totalCost|valoriz/i,
  ];

  it('6a. ni la pantalla de contar ni su componente', async () => {
    const { readFile } = await import('node:fs/promises');
    for (const archivo of [
      '../../src/app/(app)/stock-erp/auditorias/[requestId]/page.tsx',
      '../../src/app/(app)/stock-erp/auditorias/[requestId]/Contar.tsx',
      '../../src/app/(app)/stock-erp/auditorias/acciones.ts',
    ]) {
      const texto = await readFile(new URL(archivo, import.meta.url), 'utf8');
      /* Los comentarios explican por qué NO están, así que se los saca antes de mirar. */
      const codigo = texto
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/\{\/\*[\s\S]*?\*\/\}/g, '')
        .replace(/^\s*\/\/.*$/gm, '');
      for (const prohibida of PROHIBIDAS) {
        expect(codigo, `${archivo} nombra ${prohibida}`).not.toMatch(prohibida);
      }
    }
  });

  it('6b. y la lista de recuentos tampoco', async () => {
    const { readFile } = await import('node:fs/promises');
    const texto = await readFile(
      new URL('../../src/app/(app)/stock-erp/auditorias/page.tsx', import.meta.url),
      'utf8',
    );
    const codigo = texto.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    for (const prohibida of PROHIBIDAS) {
      expect(codigo, `la lista nombra ${prohibida}`).not.toMatch(prohibida);
    }
  });
});
