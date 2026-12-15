import { describe, it, expect } from 'vitest';
import {
  minutoSorteado,
  leTocaHoy,
  elegirAlAzar,
  diaDeLaSemana,
  type Programa,
} from '@/lib/domain/programacion-de-auditorias';

/**
 * **Lo que estas pruebas defienden: que el que cuenta no pueda adivinar.**
 *
 * Una auditoría que cae todos los martes a las nueve deja de ser una auditoría
 * a la tercera semana: el que quiera que le dé bien acomoda la góndola el
 * lunes. Por eso la hora se sortea dentro de la franja, y por eso el sorteo
 * tiene que cambiar de un día al otro.
 *
 * Y a la vez tiene que ser reproducible: el reloj corre muchas veces por día,
 * y si cada pasada diera una hora distinta, la tarea aparecería en el primer
 * disparo que tuviera suerte. Las dos cosas juntas son el punto.
 */

const base: Programa = {
  id: 'prog-1',
  frequency: 'DIARIA',
  daysOfWeek: [],
  windowStartMinute: 9 * 60,
  windowEndMinute: 18 * 60,
};

describe('la hora dentro de la franja', () => {
  it('1. cae siempre adentro de la franja configurada', () => {
    for (let d = 1; d <= 28; d += 1) {
      const fecha = `2026-12-${String(d).padStart(2, '0')}`;
      const m = minutoSorteado(base, fecha);
      expect(m, fecha).toBeGreaterThanOrEqual(9 * 60);
      expect(m, fecha).toBeLessThanOrEqual(18 * 60);
    }
  });

  it('2. el mismo día da siempre el mismo minuto', () => {
    const a = minutoSorteado(base, '2026-12-15');
    const b = minutoSorteado(base, '2026-12-15');
    expect(b).toBe(a);
  });

  it('3. días distintos dan minutos distintos: no hay patrón que mirar', () => {
    const minutos = new Set<number>();
    for (let d = 1; d <= 28; d += 1) {
      minutos.add(minutoSorteado(base, `2026-12-${String(d).padStart(2, '0')}`));
    }
    /*
     * Veintiocho días en una franja de 541 minutos: con una distribución
     * razonable casi no hay repetidos. Se exige bastante variedad y no
     * veintiocho exactos para no depender de que no haya ninguna coincidencia.
     */
    expect(minutos.size).toBeGreaterThanOrEqual(24);
  });

  it('4. dos programas de la misma sucursal no caen a la misma hora', () => {
    const otro = { ...base, id: 'prog-2' };
    const iguales = [];
    for (let d = 1; d <= 28; d += 1) {
      const fecha = `2026-12-${String(d).padStart(2, '0')}`;
      if (minutoSorteado(base, fecha) === minutoSorteado(otro, fecha)) iguales.push(fecha);
    }
    expect(iguales.length).toBeLessThanOrEqual(1);
  });

  it('5. una franja de un solo minuto devuelve ese minuto', () => {
    const fijo = { ...base, windowStartMinute: 600, windowEndMinute: 600 };
    expect(minutoSorteado(fijo, '2026-12-15')).toBe(600);
  });

  it('6. una franja al revés no rompe: se toma el inicio', () => {
    const rara = { ...base, windowStartMinute: 1000, windowEndMinute: 400 };
    const m = minutoSorteado(rara, '2026-12-15');
    expect(m).toBe(1000);
  });
});

describe('a quién le toca qué día', () => {
  it('7. diaria: todos los días', () => {
    for (let d = 14; d <= 20; d += 1) {
      expect(leTocaHoy(base, `2026-12-${d}`)).toBe(true);
    }
  });

  it('8. diaria con días elegidos: sólo esos días', () => {
    /* 2026-12-15 es martes. */
    expect(diaDeLaSemana('2026-12-15')).toBe(2);
    const martesYJueves = { ...base, daysOfWeek: [2, 4] };
    expect(leTocaHoy(martesYJueves, '2026-12-15')).toBe(true);
    expect(leTocaHoy(martesYJueves, '2026-12-17')).toBe(true);
    expect(leTocaHoy(martesYJueves, '2026-12-16')).toBe(false);
  });

  it('9. semanal con día elegido: una vez por semana, ese día', () => {
    const p: Programa = { ...base, frequency: 'SEMANAL', daysOfWeek: [2] };
    const caen = [];
    for (let d = 1; d <= 28; d += 1) {
      const fecha = `2026-12-${String(d).padStart(2, '0')}`;
      if (leTocaHoy(p, fecha)) caen.push(fecha);
    }
    /* Los martes de diciembre de 2026 dentro de los primeros 28 días. */
    expect(caen).toEqual(['2026-12-01', '2026-12-08', '2026-12-15', '2026-12-22']);
  });

  it('10. quincenal con día elegido: una semana sí y una no', () => {
    const p: Programa = { ...base, frequency: 'QUINCENAL', daysOfWeek: [2] };
    const caen = [];
    for (let d = 1; d <= 28; d += 1) {
      const fecha = `2026-12-${String(d).padStart(2, '0')}`;
      if (leTocaHoy(p, fecha)) caen.push(fecha);
    }
    expect(caen.length).toBe(2);
    /* Y son martes alternos. */
    expect(caen.every((f) => diaDeLaSemana(f) === 2)).toBe(true);
  });

  it('11. semanal sin día elegido: una por semana, pero cada semana en otro día', () => {
    const uno: Programa = { ...base, frequency: 'SEMANAL', id: 'prog-A' };

    /*
     * Se cuenta por bloques de siete días y no por meses: las semanas se
     * cuentan desde una época fija, así que un mes calendario no empieza ni
     * termina con una semana entera y contar «cuántas veces cayó en diciembre»
     * daría tres o cinco según el año. Lo que el programa promete es una por
     * cada siete días, y eso es lo que se mide.
     */
    const porSemana = new Map<number, string[]>();
    const inicio = Date.UTC(2026, 0, 1);
    for (let i = 0; i < 112; i += 1) {
      const dia = new Date(inicio + i * 86_400_000);
      const fecha = dia.toISOString().slice(0, 10);
      if (!leTocaHoy(uno, fecha)) continue;
      const semana = Math.floor(Date.parse(fecha) / 86_400_000 / 7);
      porSemana.set(semana, [...(porSemana.get(semana) ?? []), fecha]);
    }

    /* Exactamente una por semana, nunca dos. */
    expect([...porSemana.values()].every((f) => f.length === 1)).toBe(true);
    expect(porSemana.size).toBeGreaterThanOrEqual(15);

    /*
     * Y el día de la semana CAMBIA de una semana a otra. Es la propiedad que
     * hace útil al programa: si cayera siempre el martes, el martes a la mañana
     * la góndola estaría ordenada y el resto de la semana no.
     */
    const dias = new Set([...porSemana.values()].map((f) => diaDeLaSemana(f[0]!)));
    expect(dias.size).toBeGreaterThanOrEqual(4);
  });

  it('11b. dos programas semanales no caen el mismo día', () => {
    const uno: Programa = { ...base, frequency: 'SEMANAL', id: 'prog-A' };
    const otro: Programa = { ...base, frequency: 'SEMANAL', id: 'prog-B' };

    /*
     * Si cayeran juntos, el colaborador contaría dos listas el mismo día y las
     * demás semanas ninguna: el mismo trabajo, peor repartido, y más fácil de
     * anticipar.
     */
    let juntos = 0;
    const inicio = Date.UTC(2026, 0, 1);
    for (let i = 0; i < 112; i += 1) {
      const fecha = new Date(inicio + i * 86_400_000).toISOString().slice(0, 10);
      if (leTocaHoy(uno, fecha) && leTocaHoy(otro, fecha)) juntos += 1;
    }
    /* Alguna coincidencia por azar es esperable en dieciséis semanas; muchas no. */
    expect(juntos).toBeLessThanOrEqual(4);
  });

  it('12. mensual sin día elegido: una vez al mes', () => {
    const p: Programa = { ...base, frequency: 'MENSUAL' };
    const caen = [];
    for (let d = 1; d <= 28; d += 1) {
      const fecha = `2026-12-${String(d).padStart(2, '0')}`;
      if (leTocaHoy(p, fecha)) caen.push(fecha);
    }
    expect(caen).toHaveLength(1);
  });

  it('13. mensual con día elegido: el primero del mes, no los cuatro', () => {
    const p: Programa = { ...base, frequency: 'MENSUAL', daysOfWeek: [2] };
    const caen = [];
    for (let d = 1; d <= 28; d += 1) {
      const fecha = `2026-12-${String(d).padStart(2, '0')}`;
      if (leTocaHoy(p, fecha)) caen.push(fecha);
    }
    expect(caen).toEqual(['2026-12-01']);
  });
});

describe('elegir artículos al azar', () => {
  const diez = Array.from({ length: 10 }, (_, i) => `art-${i}`);

  it('14. devuelve la cantidad pedida', () => {
    expect(elegirAlAzar(diez, 3, 'prog-1:2026-12-15')).toHaveLength(3);
  });

  it('15. la misma semilla da la misma elección', () => {
    const a = elegirAlAzar(diez, 3, 'prog-1:2026-12-15');
    const b = elegirAlAzar(diez, 3, 'prog-1:2026-12-15');
    expect(b).toEqual(a);
  });

  it('16. semillas distintas dan elecciones distintas', () => {
    const a = elegirAlAzar(diez, 3, 'prog-1:2026-12-15');
    const b = elegirAlAzar(diez, 3, 'prog-1:2026-12-16');
    expect(b).not.toEqual(a);
  });

  it('17. no repite artículos', () => {
    const elegidos = elegirAlAzar(diez, 5, 'prog-1:2026-12-15');
    expect(new Set(elegidos).size).toBe(5);
  });

  it('18. pedir más de los que hay devuelve todos, sin inventar', () => {
    expect(elegirAlAzar(diez, 50, 'x')).toHaveLength(10);
    expect(elegirAlAzar([], 3, 'x')).toEqual([]);
  });

  it('19. a lo largo de muchos días, toca a todos y no siempre a los mismos', () => {
    /*
     * Lo que esta prueba impide: un sorteo que, por estar mal sembrado, elija
     * siempre los mismos tres. Un programa aleatorio que mira siempre el mismo
     * rincón de la góndola es un programa fijo con otro nombre.
     */
    const vistos = new Set<string>();
    for (let d = 1; d <= 30; d += 1) {
      for (const a of elegirAlAzar(diez, 3, `prog-1:2026-12-${d}`)) vistos.add(a);
    }
    expect(vistos.size).toBe(10);
  });
});
