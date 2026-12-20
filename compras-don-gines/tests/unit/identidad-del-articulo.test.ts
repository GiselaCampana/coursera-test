import { describe, expect, it } from 'vitest';
import {
  comoSeLlamaElNumero,
  estaVinculado,
  identidadDelArticulo,
  identidadParaElLibro,
} from '@/lib/domain/identidad-del-articulo';

/**
 * **Qué número es el PLU.**
 *
 * La regla que se fija acá es una sola y vale para todo el módulo: el PLU es el
 * de Ventas y Caja, y es **nulo** hasta que hay un vínculo confirmado. El
 * código interno de Compras no lo reemplaza nunca, por más que sea un número y
 * esté a mano.
 *
 * El error que esto corrige no era de rótulo. Quien lee la pantalla busca ese
 * número en la balanza: si es el código interno, o no está, o está y es de otro
 * artículo. Y la apertura lo grababa en el libro, así que el número equivocado
 * quedaba escrito en la historia.
 */

const VINCULADO = { internalCode: '7001', ventasPlu: 301, ventasVinculo: 'VINCULADO' as const };

describe('la identidad de un artículo', () => {
  it('con vínculo confirmado, el PLU es el de Ventas', () => {
    expect(identidadDelArticulo(VINCULADO)).toEqual({
      plu: '301',
      codigoInterno: '7001',
      vinculado: true,
    });
    expect(comoSeLlamaElNumero(VINCULADO)).toBe('PLU 301');
  });

  it('sin vínculo confirmado no hay PLU, y el código interno no lo reemplaza', () => {
    /*
     * Los tres estados que no son un vínculo. Un candidato a vincular es una
     * hipótesis: mostrar su número con la etiqueta PLU es el error que se está
     * corrigiendo, no una aproximación útil.
     */
    for (const estado of ['PENDIENTE', 'EN_REVISION', 'SIN_CORRESPONDENCIA'] as const) {
      const p = { ...VINCULADO, ventasVinculo: estado };
      expect(identidadDelArticulo(p).plu, estado).toBeNull();
      expect(identidadDelArticulo(p).codigoInterno, estado).toBe('7001');
      expect(estaVinculado(p), estado).toBe(false);
    }
  });

  it('un vínculo confirmado sin número tampoco es un PLU', () => {
    const p = { internalCode: '7001', ventasPlu: null, ventasVinculo: 'VINCULADO' as const };
    expect(identidadDelArticulo(p).plu).toBeNull();
  });

  it('lo dice de una manera que se entiende parado en la góndola', () => {
    expect(comoSeLlamaElNumero({ internalCode: '7001', ventasVinculo: 'PENDIENTE' })).toBe(
      'Código interno 7001 · sin PLU oficial',
    );
  });

  it('en el libro van los dos números, cada uno en su columna', () => {
    /*
     * `pluHistorico` guardó siempre el código interno, aunque se llame así. No
     * se lo reinterpreta: el libro es inmutable y cambiarle el significado a
     * una columna con asientos adentro es reescribir la historia sin tocarla.
     */
    expect(identidadParaElLibro(VINCULADO)).toEqual({
      pluHistorico: '7001',
      pluOficialHistorico: '301',
    });
    expect(identidadParaElLibro({ internalCode: '7001', ventasVinculo: 'PENDIENTE' })).toEqual({
      pluHistorico: '7001',
      pluOficialHistorico: null,
    });
  });
});
