import { describe, it, expect } from 'vitest';
import { createHash } from 'node:crypto';
import { Decimal } from '@/lib/money';
import {
  canonico,
  leerCantidad,
  loQueFalta,
  repartirPiezas,
  repartirProporcional,
  validarReparto,
} from '@/lib/domain/reparto-de-recepcion';

/**
 * **El reparto de una compra general entre las tres sucursales.**
 *
 * La regla que se prueba acá es una sola y no tiene excepciones: lo repartido
 * suma exactamente lo que entró. Un reparto que suma de menos deja kilos
 * comprados y pagados que no están en ninguna sucursal; uno que suma de más
 * inventa existencias que nadie va a reclamar.
 */

const DEVOTO = 'b-devoto';
const PUEYRREDON = 'b-pueyrredon';
const SAN_MARTIN = 'b-san-martin';
const TODAS = [DEVOTO, PUEYRREDON, SAN_MARTIN];
const NOMBRES = { [DEVOTO]: 'Devoto', [PUEYRREDON]: 'Pueyrredón', [SAN_MARTIN]: 'San Martín' };

function validar(cantidadQueEntra: string, partes: [string, string][], permitidas = TODAS) {
  return validarReparto({
    cantidadQueEntra,
    partes: partes.map(([branchId, cantidad]) => ({ branchId, cantidad })),
    sucursalesPermitidas: permitidas,
    nombres: NOMBRES,
  });
}

describe('la cantidad que escribe una persona', () => {
  it('1. se escribe con coma, como acá', () => {
    expect(leerCantidad('18,5')?.toString()).toBe('18.5');
    expect(leerCantidad(' 7 ')?.toString()).toBe('7');
    expect(leerCantidad('0,125')?.toString()).toBe('0.125');
  });

  it('2. lo que no es un número no se adivina', () => {
    for (const texto of ['', '  ', 'doce', '1,2,3', '-4', '1e3', '12kg']) {
      expect(leerCantidad(texto), texto).toBeNull();
    }
  });
});

describe('validar el reparto', () => {
  it('3. el reparto que cierra no tiene nada que decir', () => {
    expect(validar('40', [[DEVOTO, '18'], [PUEYRREDON, '12'], [SAN_MARTIN, '10']])).toEqual([]);
  });

  it('4. con decimales también cierra, y la persona escribe con coma', () => {
    /*
     * Las dos formas conviven a propósito: `cantidadQueEntra` la pone el
     * sistema y viene canónica —con punto, como la guarda el libro—, y las
     * partes las escribe una persona, que acá escribe con coma.
     */
    expect(validar('12.5', [[DEVOTO, '6,25'], [PUEYRREDON, '6,25']])).toEqual([]);
  });

  it('5. si falta, dice cuánto falta', () => {
    const errores = validar('40', [[DEVOTO, '18'], [PUEYRREDON, '12']]);
    expect(errores).toHaveLength(1);
    expect(errores[0].codigo).toBe('NO_SUMA');
    expect(errores[0].mensaje).toContain('Faltan 10');
  });

  it('6. si sobra, también, y no dice «faltan»', () => {
    const errores = validar('40', [[DEVOTO, '18'], [PUEYRREDON, '12'], [SAN_MARTIN, '15']]);
    expect(errores[0].codigo).toBe('NO_SUMA');
    expect(errores[0].mensaje).toContain('de más');
    expect(errores[0].mensaje).not.toContain('Faltan');
  });

  it('7. una diferencia de un gramo es una diferencia', () => {
    /*
     * Deliberado: acá NO hay tolerancia. La tolerancia es de la auditoría de
     * existencias, sobre mercadería que se evapora de verdad. Un reparto es
     * aritmética y la aritmética cierra.
     */
    const errores = validar('40', [[DEVOTO, '18'], [PUEYRREDON, '12'], [SAN_MARTIN, '9,999']]);
    expect(errores[0].codigo).toBe('NO_SUMA');
  });

  it('8. una sucursal en cero se saca del reparto, no se escribe cero', () => {
    const errores = validar('30', [[DEVOTO, '30'], [PUEYRREDON, '0']]);
    expect(errores[0].codigo).toBe('CANTIDAD_NO_POSITIVA');
    expect(errores[0].mensaje).toContain('Pueyrredón');
  });

  it('9. la sucursal repetida se nombra', () => {
    const errores = validar('30', [[DEVOTO, '10'], [DEVOTO, '20']]);
    expect(errores[0].codigo).toBe('SUCURSAL_REPETIDA');
    expect(errores[0].mensaje).toContain('Devoto');
  });

  it('10. no se manda mercadería a una sucursal que no te corresponde', () => {
    const errores = validar('30', [[DEVOTO, '30']], [PUEYRREDON]);
    expect(errores[0].codigo).toBe('SUCURSAL_NO_PERMITIDA');
  });

  it('11. más decimales de los que el libro guarda se rechazan', () => {
    const errores = validar('10', [[DEVOTO, '9,99995'], [PUEYRREDON, '0,00005']]);
    expect(errores[0].codigo).toBe('DEMASIADOS_DECIMALES');
  });

  it('12. el reparto vacío se dice con todas las letras', () => {
    const errores = validar('10', []);
    expect(errores[0].codigo).toBe('SIN_PARTES');
  });

  it('13. si algo no se entiende, no se habla además de la suma', () => {
    /* Dos quejas sobre el mismo campo son una queja y una distracción. */
    const errores = validar('40', [[DEVOTO, 'doce'], [PUEYRREDON, '12']]);
    expect(errores).toHaveLength(1);
    expect(errores[0].codigo).toBe('CANTIDAD_ILEGIBLE');
  });
});

describe('el resto', () => {
  it('14. dice cuánto queda sin repartir', () => {
    expect(loQueFalta('40', [{ branchId: PUEYRREDON, cantidad: '12' }]).toString()).toBe('28');
  });

  it('15. es negativo cuando se pasó, y así la pantalla puede avisarlo', () => {
    expect(loQueFalta('40', [{ branchId: PUEYRREDON, cantidad: '45' }]).toString()).toBe('-5');
  });

  it('16. lo que no se entiende no se cuenta como repartido', () => {
    expect(loQueFalta('40', [{ branchId: PUEYRREDON, cantidad: 'doce' }]).toString()).toBe('40');
  });
});

describe('lo que acompaña al reparto', () => {
  it('17. tres partes iguales de 10 no pierden un gramo', () => {
    const partes = repartirProporcional(new Decimal('10'), [1, 1, 1].map((n) => new Decimal(n)), 3);
    const suma = partes.reduce((a, b) => a.plus(b), new Decimal(0));
    expect(suma.toString()).toBe('10');
    /* Y ninguna se desvía más que la unidad mínima. */
    for (const p of partes) {
      expect(p.minus(new Decimal('3.333')).abs().lessThanOrEqualTo(new Decimal('0.001'))).toBe(true);
    }
  });

  it('18. reparte en proporción a las cantidades, no en partes iguales', () => {
    const pesos = [new Decimal('18'), new Decimal('12'), new Decimal('10')];
    const partes = repartirProporcional(new Decimal('100'), pesos, 2);
    expect(partes.map((p) => p.toString())).toEqual(['45', '30', '25']);
  });

  it('19. las piezas son enteras y suman exacto', () => {
    const piezas = repartirPiezas(10, [new Decimal('18'), new Decimal('12'), new Decimal('10')]);
    expect(piezas.reduce((a, b) => a + b, 0)).toBe(10);
    for (const p of piezas) expect(Number.isInteger(p)).toBe(true);
  });

  it('20. sin proporción posible, no se pierde: todo a la primera parte', () => {
    const partes = repartirProporcional(new Decimal('5'), [new Decimal(0), new Decimal(0)], 3);
    expect(partes.map((p) => p.toString())).toEqual(['5', '0']);
  });

  it('21. es determinístico: dos corridas escriben lo mismo', () => {
    /*
     * No es un detalle: reintentar una recepción que falló por red tiene que
     * producir EXACTAMENTE los mismos movimientos, o la huella cambia y el
     * sistema cree que es otra recepción.
     */
    const pesos = [new Decimal('7'), new Decimal('7'), new Decimal('7'), new Decimal('2')];
    const huella = () =>
      createHash('sha256')
        .update(repartirProporcional(new Decimal('33.333'), pesos, 3).join('|'))
        .digest('hex');
    expect(huella()).toBe(huella());
  });

  it('22. cierre exacto en 300 repartos al azar, con cualquier cantidad de partes', () => {
    /*
     * La prueba que de verdad protege el inventario. Un caso elegido a mano
     * prueba el caso elegido a mano; esto recorre los repartos que no se me
     * ocurrieron, que son los que van a pasar en el mostrador.
     */
    let semilla = 20261217;
    const azar = () => {
      semilla = (semilla * 1103515245 + 12345) % 2147483648;
      return semilla / 2147483648;
    };

    for (let caso = 0; caso < 300; caso += 1) {
      const n = 2 + Math.floor(azar() * 5);
      const pesos = Array.from({ length: n }, () => new Decimal((azar() * 50 + 0.1).toFixed(3)));
      const total = new Decimal((azar() * 500 + 1).toFixed(3));
      const partes = repartirProporcional(total, pesos, 3);
      const suma = partes.reduce((a, b) => a.plus(b), new Decimal(0));
      expect(suma.toString(), `caso ${caso}: total ${total.toString()}`).toBe(total.toString());
      for (const p of partes) expect(p.decimalPlaces()).toBeLessThanOrEqual(3);
    }
  });
});

describe('la cantidad canónica', () => {
  it('23. «3» y «3,000» son la misma cantidad', () => {
    expect(canonico(new Decimal('3.000'))).toBe('3');
    expect(canonico(new Decimal('3.0001'))).toBe('3');
    expect(canonico(new Decimal('18.5'))).toBe('18.5');
  });
});
