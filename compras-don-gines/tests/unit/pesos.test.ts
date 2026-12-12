import { describe, it, expect } from 'vitest';
import { resolverPeso, taraTotal, aumentoPorcentual } from '@/lib/domain/pesos';

/**
 * **Los pesos de una recepción.**
 *
 * El caso que manda es el del papel: 10 kg facturados, 10 kg de bruto en la
 * balanza, 2 bultos de 0,150 kg de tara, 9,700 kg reales. Alrededor de ése,
 * todo lo que no puede pasar: restar tara a un neto, media caja, una tara que
 * se come el bruto y un cero que en realidad es «no lo pesamos».
 */

describe('tara total', () => {
  it('es los bultos por la tara de cada uno', () => {
    expect(taraTotal(2, '0.150')!.toString()).toBe('0.3');
  });

  it('sin bultos no se puede repartir una tara positiva', () => {
    expect(taraTotal(null, '0.150')).toBe(null);
  });

  it('una tara de cero suma cero aunque no se cuenten los bultos', () => {
    expect(taraTotal(null, '0')!.toString()).toBe('0');
  });

  it('sin tara declarada no hay tara total: cero y «no sé» no son lo mismo', () => {
    expect(taraTotal(2, null)).toBe(null);
  });
});

describe('neto que entra al inventario', () => {
  it('el caso del papel: 10 kg de bruto, 2 bultos de 0,150, entran 9,700', () => {
    const r = resolverPeso({
      basePesoFacturado: 'BRUTO',
      pesoFacturadoKg: '10.000',
      brutoMedidoKg: '10.000',
      bultos: 2,
      taraPorBultoKg: '0.150',
      recepcionPositiva: true,
    });
    expect(r.problemas).toEqual([]);
    expect(r.taraTotalKg).toBe('0.3');
    expect(r.netoCalculadoKg).toBe('9.7');
    expect(r.netoRealKg).toBe('9.7');
    expect(r.origen).toBe('BRUTO_MENOS_TARA');
  });

  it('mercadería suelta: el neto se pesa directo y la tara no interviene', () => {
    const r = resolverPeso({ netoMedidoKg: '3.420', recepcionPositiva: true });
    expect(r.problemas).toEqual([]);
    expect(r.netoRealKg).toBe('3.42');
    expect(r.origen).toBe('NETO_MEDIDO');
    expect(r.taraTotalKg).toBe(null);
  });

  it('una corrección a mano manda, y queda marcada como corrección', () => {
    const r = resolverPeso({
      brutoMedidoKg: '10.000',
      bultos: 2,
      taraPorBultoKg: '0.150',
      netoCorregidoKg: '9.500',
      motivoDeLaCorreccion: 'Se repesó en la balanza del salón',
      recepcionPositiva: true,
    });
    expect(r.problemas).toEqual([]);
    expect(r.netoCalculadoKg).toBe('9.7');
    expect(r.netoRealKg).toBe('9.5');
    expect(r.origen).toBe('NETO_CORREGIDO');
  });

  it('una corrección sin motivo no entra', () => {
    const r = resolverPeso({ netoCorregidoKg: '9.500', recepcionPositiva: true });
    expect(r.problemas.map((p) => p.code)).toContain('CORRECCION_SIN_MOTIVO');
    expect(r.netoRealKg).toBe(null);
  });

  it('sin medición no hay neto, y no es un error: queda pendiente', () => {
    const r = resolverPeso({ basePesoFacturado: 'NETO', pesoFacturadoKg: '10.000' });
    expect(r.problemas).toEqual([]);
    expect(r.netoRealKg).toBe(null);
    expect(r.origen).toBe('SIN_MEDICION');
  });
});

describe('lo que no puede pasar', () => {
  it('no se le resta la tara a un peso que ya está en neto', () => {
    const r = resolverPeso({
      basePesoFacturado: 'NETO',
      pesoFacturadoKg: '10.000',
      bultos: 2,
      taraPorBultoKg: '0.150',
      recepcionPositiva: true,
    });
    expect(r.problemas.map((p) => p.code)).toContain('TARA_SOBRE_PESO_NETO');
    expect(r.netoRealKg).toBe(null);
  });

  it('el peso del papel entra al cálculo sólo si está en bruto y alguien lo confirma', () => {
    const sinConfirmar = resolverPeso({
      basePesoFacturado: 'BRUTO',
      pesoFacturadoKg: '10.000',
      bultos: 2,
      taraPorBultoKg: '0.150',
      recepcionPositiva: true,
    });
    expect(sinConfirmar.problemas).toEqual([]);
    expect(sinConfirmar.netoRealKg, 'sin confirmar, no se usa').toBe(null);
    expect(sinConfirmar.origen).toBe('SIN_MEDICION');

    const confirmado = resolverPeso({
      basePesoFacturado: 'BRUTO',
      pesoFacturadoKg: '10.000',
      elPesoFacturadoEsLoPesado: true,
      bultos: 2,
      taraPorBultoKg: '0.150',
      recepcionPositiva: true,
    });
    expect(confirmado.problemas).toEqual([]);
    expect(confirmado.netoRealKg).toBe('9.7');
    expect(confirmado.origen).toBe('BRUTO_MENOS_TARA');
  });

  it('media caja no existe', () => {
    const r = resolverPeso({ brutoMedidoKg: '10', bultos: 1.5, taraPorBultoKg: '0.150' });
    expect(r.problemas.map((p) => p.code)).toContain('BULTOS_FRACCIONARIOS');
    expect(r.netoRealKg).toBe(null);
  });

  it('la tara no puede comerse todo el bruto cuando se recibe mercadería', () => {
    const r = resolverPeso({
      brutoMedidoKg: '1.000',
      bultos: 2,
      taraPorBultoKg: '0.500',
      recepcionPositiva: true,
    });
    expect(r.problemas.map((p) => p.code)).toContain('TARA_CUBRE_EL_BRUTO');
    expect(r.netoRealKg).toBe(null);
  });

  it('un peso negativo no es un peso', () => {
    const r = resolverPeso({ brutoMedidoKg: '-1', bultos: 1, taraPorBultoKg: '0' });
    expect(r.problemas.map((p) => p.code)).toContain('PESO_NEGATIVO');
  });

  it('el inventario admite tres decimales en kilos', () => {
    const r = resolverPeso({ netoMedidoKg: '1.2345' });
    expect(r.problemas.map((p) => p.code)).toContain('PRECISION_DE_INVENTARIO');
  });

  it('o se pesa el bruto o se pesa el neto, no los dos', () => {
    const r = resolverPeso({ brutoMedidoKg: '10', netoMedidoKg: '9.7', bultos: 2, taraPorBultoKg: '0.150' });
    expect(r.problemas.map((p) => p.code)).toContain('DOS_MEDICIONES');
  });

  it('un bruto sin tara declarada no se convierte solo en neto', () => {
    const r = resolverPeso({ brutoMedidoKg: '10', bultos: 2 });
    expect(r.problemas.map((p) => p.code)).toContain('BRUTO_SIN_TARA');
    expect(r.netoRealKg).toBe(null);
  });

  it('una tara de cero declarada sí convierte el bruto en neto', () => {
    const r = resolverPeso({ brutoMedidoKg: '10', bultos: 2, taraPorBultoKg: '0', recepcionPositiva: true });
    expect(r.problemas).toEqual([]);
    expect(r.netoRealKg).toBe('10');
  });

  it('una recepción positiva no entra con cero kilos', () => {
    const r = resolverPeso({ netoMedidoKg: '0', recepcionPositiva: true });
    expect(r.problemas.map((p) => p.code)).toContain('NETO_EN_CERO');
  });

  it('una tara positiva sin bultos no se puede repartir', () => {
    const r = resolverPeso({ brutoMedidoKg: '10', taraPorBultoKg: '0.150' });
    expect(r.problemas.map((p) => p.code)).toContain('TARA_SIN_BULTOS');
  });
});

describe('aumento porcentual', () => {
  it('de 9.200 a 10.120 es un 10 %', () => {
    expect(aumentoPorcentual('9200.0000', '10120.0000')).toBe('10');
  });

  it('una baja da negativo', () => {
    expect(aumentoPorcentual('100', '90')).toBe('-10');
  });

  it('sin antecedente no hay porcentaje', () => {
    expect(aumentoPorcentual(null, '100')).toBe(null);
  });

  it('un anterior en cero no es una referencia', () => {
    expect(aumentoPorcentual('0', '100')).toBe(null);
  });
});
