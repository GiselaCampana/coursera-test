import { describe, it, expect } from 'vitest';
import { Decimal } from '@/lib/money';
import {
  clasificarDiferencia,
  margenEnUnidades,
  requiereAviso,
} from '@/lib/domain/tolerancias';

/**
 * **Qué diferencia es normal y cuál no.**
 *
 * Las dos reglas que estas pruebas defienden, y que son decisiones y no
 * detalles:
 *
 * 1. **No hay tolerancia universal.** Sin tolerancia configurada, una
 *    diferencia no es «normal»: es `SIN_TOLERANCIA`, un pendiente de los
 *    propietarios. La ausencia de una regla no puede funcionar como permiso.
 * 2. **Tampoco toda diferencia es una merma.** Un faltante fuera de tolerancia
 *    se clasifica como faltante fuera de tolerancia, no como merma: qué pasó lo
 *    deciden las personas, no esta función.
 */

const d = (x: string) => new Decimal(x);

describe('el margen en unidades', () => {
  it('1. con porcentaje solo, acompaña el volumen', () => {
    const tol = { percent: d('0.02'), absolute: null };
    expect(margenEnUnidades(tol, d('80'))!.toString()).toBe('1.6');
    expect(margenEnUnidades(tol, d('200'))!.toString()).toBe('4');
  });

  it('2. con absoluto solo, no se mueve', () => {
    const tol = { percent: null, absolute: d('0.5') };
    expect(margenEnUnidades(tol, d('80'))!.toString()).toBe('0.5');
    expect(margenEnUnidades(tol, d('2'))!.toString()).toBe('0.5');
  });

  it('3. con las dos, gana el MAYOR, y cada una manda en su extremo', () => {
    const tol = { percent: d('0.02'), absolute: d('0.2') };

    /*
     * Volumen: el 2 % de 80 kg son 1,6 kg, muy por encima del piso de 0,2. Es
     * lo que de verdad se pierde feteando 80 kg, y un absoluto de 0,2 ahí
     * estaría exigiendo una precisión del dos por mil contando a mano.
     */
    expect(margenEnUnidades(tol, d('80'))!.toString()).toBe('1.6');

    /*
     * Cantidad chica: el 2 % de 0,30 kg son 6 gramos, menos de lo que varía una
     * balanza de mostrador. El piso absoluto es lo que hace que esa línea no
     * salte por nada.
     */
    expect(margenEnUnidades(tol, d('0.3'))!.toString()).toBe('0.2');
  });

  it('4. sin tolerancia no hay margen, y no es cero', () => {
    /*
     * La distinción importa: cero sería «no se tolera nada» y haría saltar
     * cualquier gramo; null es «nadie decidió todavía».
     */
    expect(margenEnUnidades(null, d('80'))).toBeNull();
  });

  it('5. el margen no depende del signo del esperado', () => {
    const tol = { percent: d('0.1'), absolute: null };
    expect(margenEnUnidades(tol, d('-50'))!.toString()).toBe('5');
  });
});

describe('clasificar una diferencia', () => {
  const dosPorCiento = { percent: d('0.02'), absolute: null };

  it('6. contó exacto: dentro de tolerancia, aunque no haya tolerancia definida', () => {
    const r = clasificarDiferencia({ esperado: d('10'), contado: d('10'), tolerancia: null });
    expect(r.clase).toBe('DENTRO_DE_TOLERANCIA');
    expect(r.diferencia.toString()).toBe('0');
    expect(requiereAviso(r.clase)).toBe(false);
  });

  it('7. falta poco, dentro del 2 %: dentro de tolerancia', () => {
    const r = clasificarDiferencia({
      esperado: d('100'),
      contado: d('98.5'),
      tolerancia: dosPorCiento,
    });
    expect(r.clase).toBe('DENTRO_DE_TOLERANCIA');
    expect(r.margen!.toString()).toBe('2');
    expect(r.porcentaje!.times(100).toDecimalPlaces(2).toString()).toBe('-1.5');
  });

  it('8. justo en el borde del margen: entra', () => {
    const r = clasificarDiferencia({
      esperado: d('100'),
      contado: d('98'),
      tolerancia: dosPorCiento,
    });
    /* 2 kg de diferencia contra 2 kg de margen: el borde es parte del margen. */
    expect(r.clase).toBe('DENTRO_DE_TOLERANCIA');
  });

  it('9. falta más de lo tolerado: faltante fuera de tolerancia', () => {
    const r = clasificarDiferencia({
      esperado: d('100'),
      contado: d('94'),
      tolerancia: dosPorCiento,
    });
    expect(r.clase).toBe('FALTANTE_FUERA_DE_TOLERANCIA');
    expect(r.diferencia.toString()).toBe('-6');
    expect(requiereAviso(r.clase)).toBe(true);
  });

  it('10. sobra más de lo tolerado: sobrante anormal, aunque sea «a favor»', () => {
    const r = clasificarDiferencia({
      esperado: d('100'),
      contado: d('112'),
      tolerancia: dosPorCiento,
    });
    /*
     * Que sobre no es una buena noticia: algo entró sin asentarse o algo salió
     * sin descontarse. En los dos casos el error está antes del recuento, y por
     * eso avisa igual que un faltante.
     */
    expect(r.clase).toBe('SOBRANTE_ANORMAL');
    expect(requiereAviso(r.clase)).toBe(true);
  });

  it('11. sobra poco, dentro del margen: dentro de tolerancia, no sobrante', () => {
    const r = clasificarDiferencia({
      esperado: d('100'),
      contado: d('101'),
      tolerancia: dosPorCiento,
    });
    /* A la balanza le erra para los dos lados; el margen describe ese ruido. */
    expect(r.clase).toBe('DENTRO_DE_TOLERANCIA');
  });

  it('12. SIN la tolerancia configurada, una diferencia NO es normal', () => {
    const r = clasificarDiferencia({ esperado: d('100'), contado: d('94'), tolerancia: null });

    /*
     * Lo que esta prueba impide: que la falta de una tolerancia funcione como
     * permiso. Seis kilos de menos sin regla definida no son «dentro de lo
     * normal» ni se declaran merma solos: son una diferencia sobre la que nadie
     * decidió todavía.
     */
    expect(r.clase).toBe('SIN_TOLERANCIA');
    expect(r.clase).not.toBe('DENTRO_DE_TOLERANCIA');
    expect(r.clase).not.toBe('FALTANTE_FUERA_DE_TOLERANCIA');
    expect(r.margen).toBeNull();
    /* Igual avisa, porque es un pendiente: lo resuelve el servicio, no esta función. */
    expect(requiereAviso(r.clase)).toBe(false);
  });

  it('13. esperado en cero: hay diferencia pero no hay porcentaje', () => {
    const r = clasificarDiferencia({
      esperado: d('0'),
      contado: d('3'),
      tolerancia: dosPorCiento,
    });
    /*
     * El 2 % de cero es cero, así que tres unidades que aparecieron de la nada
     * quedan fuera de todo margen. Y el porcentaje es null y no infinito: no se
     * divide por cero para después mostrar un número que no significa nada.
     */
    expect(r.porcentaje).toBeNull();
    expect(r.clase).toBe('SOBRANTE_ANORMAL');
  });

  it('14. el piso absoluto rescata la línea chica', () => {
    const conPiso = { percent: d('0.02'), absolute: d('0.2') };

    /* Media docena de quesos: 0,1 kg de diferencia. */
    const sinPiso = clasificarDiferencia({
      esperado: d('3'),
      contado: d('2.9'),
      tolerancia: { percent: d('0.02'), absolute: null },
    });
    expect(sinPiso.clase).toBe('FALTANTE_FUERA_DE_TOLERANCIA');

    const conElPiso = clasificarDiferencia({
      esperado: d('3'),
      contado: d('2.9'),
      tolerancia: conPiso,
    });
    expect(conElPiso.clase).toBe('DENTRO_DE_TOLERANCIA');
  });
});
