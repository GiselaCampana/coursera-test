import { describe, expect, it } from 'vitest';
import { createHmac } from 'node:crypto';
import { canonico } from '@/lib/services/ventas/contrato';
import {
  CONTRATO_MOVIMIENTOS,
  firmaValida,
  sobreParaGuardar,
  verificarSobre,
  type SobreRecibido,
} from '@/lib/services/ventas/contrato-stock';

/**
 * **La puerta por la que entran las ventas, probada como puerta.**
 *
 * Lo que se afirma acá es qué pasa cuando el sobre **no** es el que debería: sin
 * firma, con otra firma, de otro contrato, de otro ambiente, con la dirección
 * cambiada. Son los casos que en producción no se ven nunca hasta el día que
 * importan, y el único momento de escribirlos es antes.
 *
 * El secreto de las pruebas es inventado y no se parece a ninguno real.
 */
const SECRETO = 'secreto-de-prueba-de-treinta-y-dos-o-mas';
const AMBIENTE = 'pruebas';

function sobreDe(
  contenido: Record<string, unknown>,
  cambios: Partial<SobreRecibido> = {},
): SobreRecibido {
  return {
    contrato: CONTRATO_MOVIMIENTOS.nombre,
    version: CONTRATO_MOVIMIENTOS.version,
    ambiente: AMBIENTE,
    sintetico: true,
    clave: 'a1a2a3a4-b1b2-4b3b-8c1c-d1d2d3d4d5d6',
    tipo: 'STOCK_OUT',
    emitidoEn: '2026-12-20T15:00:00.000Z',
    contenido,
    ...cambios,
  };
}

const VENTA = {
  product_plu: '1234',
  branch_code: 'devoto',
  direction: 'OUT',
  unit: 'KG',
  quantity: '2.500',
  occurred_at: '2026-12-20T14:59:00.000Z',
  sale_id: 'f1f2f3f4-a1a2-4a3a-8b1b-c1c2c3c4c5c6',
  sale_line_id: 'renglon-1',
  reason: 'SALE',
  idempotency_key: 'f1f2f3f4-a1a2-4a3a-8b1b-c1c2c3c4c5c6:renglon-1',
};

function firmado(sobre: SobreRecibido, secreto = SECRETO) {
  return { sobre, firma: createHmac('sha256', secreto).update(canonico(sobre)).digest('hex') };
}

describe('el sobre de un movimiento de venta', () => {
  it('acepta el que viene bien firmado y bien armado', () => {
    const v = verificarSobre(firmado(sobreDe(VENTA)), { secreto: SECRETO, ambiente: AMBIENTE });
    expect(v.ok).toBe(true);
    if (!v.ok) return;
    expect(v.tipo).toBe('STOCK_OUT');
    expect(v.movimiento.quantity).toBe('2.500');
    expect(v.movimiento.idempotency_key).toBe(VENTA.idempotency_key);
  });

  it('rechaza el que no trae firma, y el que trae otra', () => {
    const sinFirma = verificarSobre(
      { sobre: sobreDe(VENTA) },
      { secreto: SECRETO, ambiente: AMBIENTE },
    );
    expect(sinFirma).toMatchObject({ ok: false, codigo: 'FIRMA_INVALIDA' });

    const otroSecreto = verificarSobre(firmado(sobreDe(VENTA), 'otro-secreto-cualquiera-de-32-car'), {
      secreto: SECRETO,
      ambiente: AMBIENTE,
    });
    expect(otroSecreto).toMatchObject({ ok: false, codigo: 'FIRMA_INVALIDA' });
  });

  it('rechaza el sobre al que le cambiaron el contenido después de firmar', () => {
    /*
     * Es el caso que justifica la firma: el sobre llega con su firma válida y
     * alguien le cambió la cantidad en el camino. La firma se calcula sobre el
     * JSON canónico del sobre entero, así que cambiar un dígito la invalida.
     */
    const m = firmado(sobreDe(VENTA));
    (m.sobre.contenido as Record<string, unknown>).quantity = '25.000';
    expect(verificarSobre(m, { secreto: SECRETO, ambiente: AMBIENTE })).toMatchObject({
      ok: false,
      codigo: 'FIRMA_INVALIDA',
    });
  });

  it('rechaza otro contrato y otra versión', () => {
    expect(
      verificarSobre(firmado(sobreDe(VENTA, { contrato: 'otra.cosa' })), {
        secreto: SECRETO,
        ambiente: AMBIENTE,
      }),
    ).toMatchObject({ ok: false, codigo: 'CONTRATO_NO_SOPORTADO' });

    expect(
      verificarSobre(firmado(sobreDe(VENTA, { version: 2 })), {
        secreto: SECRETO,
        ambiente: AMBIENTE,
      }),
    ).toMatchObject({ ok: false, codigo: 'CONTRATO_NO_SOPORTADO' });
  });

  it('rechaza un movimiento de otro ambiente aunque esté perfecto', () => {
    /*
     * **La garantía de que una prueba no mueve un saldo real.** El sobre está
     * bien firmado y su contenido es impecable: lo único que tiene distinto es
     * el ambiente, y alcanza.
     */
    expect(
      verificarSobre(firmado(sobreDe(VENTA, { ambiente: 'homologacion' })), {
        secreto: SECRETO,
        ambiente: 'produccion',
      }),
    ).toMatchObject({ ok: false, codigo: 'AMBIENTE_DISTINTO' });
  });

  it('rechaza el cambio de destino, que no dice de qué artículo se trata', () => {
    const v = verificarSobre(
      firmado(
        sobreDe(
          { branch_code: 'devoto', return_id: VENTA.sale_id, line: '1', from: 'REVISION', to: 'VENDIBLE' },
          { tipo: 'STOCK_DESTINO' },
        ),
      ),
      { secreto: SECRETO, ambiente: AMBIENTE },
    );
    expect(v).toMatchObject({ ok: false, codigo: 'TIPO_NO_SOPORTADO' });
    if (v.ok) return;
    expect(v.mensaje).toContain('extender el contrato');
  });

  it('rechaza el sobre cuyo tipo y cuya dirección dicen cosas distintas', () => {
    /*
     * Un STOCK_OUT con dirección IN sumaría donde tenía que restar, y el saldo
     * quedaría equivocado al doble de la venta.
     */
    expect(
      verificarSobre(firmado(sobreDe({ ...VENTA, direction: 'IN' })), {
        secreto: SECRETO,
        ambiente: AMBIENTE,
      }),
    ).toMatchObject({ ok: false, codigo: 'CONTENIDO_INVALIDO' });
  });

  it('exige la cantidad con tres decimales, como la escribe el contrato', () => {
    for (const cantidad of ['2.5', '2', '2.5000', '-2.500', 'dos']) {
      expect(
        verificarSobre(firmado(sobreDe({ ...VENTA, quantity: cantidad })), {
          secreto: SECRETO,
          ambiente: AMBIENTE,
        }),
        cantidad,
      ).toMatchObject({ ok: false, codigo: 'CONTENIDO_INVALIDO' });
    }
  });

  it('exige lo que identifica el hecho: PLU, sucursal, venta y clave', () => {
    const casos: Record<string, unknown>[] = [
      { product_plu: '123456' },
      { product_plu: 'abc' },
      { branch_code: '   ' },
      { sale_id: 'no-es-un-uuid' },
      { idempotency_key: '' },
      { reason: 'REGALO' },
      { unit: 'LITROS' },
      { destination: 'GONDOLA' },
    ];
    for (const cambio of casos) {
      expect(
        verificarSobre(firmado(sobreDe({ ...VENTA, ...cambio })), {
          secreto: SECRETO,
          ambiente: AMBIENTE,
        }),
        JSON.stringify(cambio),
      ).toMatchObject({ ok: false, codigo: 'CONTENIDO_INVALIDO' });
    }
  });

  it('acepta una devolución con su destino y su estado', () => {
    const v = verificarSobre(
      firmado(
        sobreDe(
          {
            ...VENTA,
            direction: 'IN',
            reason: 'RETURN',
            return_id: 'c1c2c3c4-d1d2-4d3d-8e1e-f1f2f3f4f5f6',
            destination: 'REVISION',
            condition: 'Envase abierto',
          },
          { tipo: 'STOCK_IN' },
        ),
      ),
      { secreto: SECRETO, ambiente: AMBIENTE },
    );
    expect(v.ok).toBe(true);
    if (!v.ok) return;
    expect(v.movimiento.destination).toBe('REVISION');
  });

  it('no se cae con un cuerpo que no es un sobre', () => {
    for (const cuerpo of [null, 'texto', 42, {}, { sobre: 'no es un objeto' }]) {
      expect(
        verificarSobre(cuerpo, { secreto: SECRETO, ambiente: AMBIENTE }),
        JSON.stringify(cuerpo),
      ).toMatchObject({ ok: false });
    }
  });

  it('la firma se compara sin importar el orden de las claves', () => {
    /*
     * El JSON canónico ordena las claves, así que un emisor que arme el sobre
     * en otro orden produce la misma firma. Si no fuera así, cualquier cambio
     * de orden del otro lado rompería la integración con un «firma inválida»
     * que parecería un problema de secreto.
     */
    const sobre = sobreDe(VENTA);
    /* El mismo sobre con sus claves al revés, por fuera y por dentro. */
    const alReves = Object.fromEntries(
      Object.entries(sobre)
        .reverse()
        .map(([k, v]) => [
          k,
          k === 'contenido' ? Object.fromEntries(Object.entries(v as object).reverse()) : v,
        ]),
    );
    expect(Object.keys(alReves)).not.toEqual(Object.keys(sobre));
    const firma = createHmac('sha256', SECRETO).update(canonico(alReves)).digest('hex');
    expect(firmaValida(sobre, firma, SECRETO)).toBe(true);
  });

  it('lo que se guarda del sobre no incluye la firma', () => {
    const guardado = sobreParaGuardar(sobreDe(VENTA));
    expect(Object.keys(guardado).sort()).toEqual([
      'ambiente',
      'clave',
      'contenido',
      'contrato',
      'emitidoEn',
      'sintetico',
      'tipo',
      'version',
    ]);
  });
});
