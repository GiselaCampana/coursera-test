import { test, expect, type Page } from '@playwright/test';
import { elegirOpcion, ingresar } from './ayudas';

/**
 * **La letra del comprobante, vista por quien carga.**
 *
 * El servidor ya la exige —ahí está la regla— y esto prueba lo que decide si
 * el freno sirve o estorba: que el campo esté marcado, que diga dónde está
 * impresa la letra en el papel, que el borrador no se pierda, y que el remito
 * siga de largo porque no lleva letra.
 *
 * Los datos son sintéticos.
 */

const MINUTOS = 60_000;
test.describe.configure({ timeout: 5 * MINUTOS });

const RENGLON = 'AB0101 PRODUCTO SINTETICO UNO 2 $ 10,000.00 $ 20,000.00';
const PIE = ['Neto Gravado: 20.000,00', 'I.V.A. 21%: 4.200,00', 'TOTAL: 24.200,00'].join('\n');

/** Encabezado SIN letra: es el caso que se prueba. */
const ENCABEZADO_SIN_LETRA = [
  'PROVEEDOR SINTETICO S.A.',
  'Comp. Nro: 00099001',
  'Punto de venta: 0003',
  'Fecha de Emisión: 25/08/2026',
].join('\n');

async function abrirComprobanteLeido(page: Page): Promise<string> {
  await page.goto('/nueva-compra');
  const sucursalId = await page.locator('#sucursal').inputValue();

  const alta = await page.evaluate(async (branchId) => {
    const r = await fetch('/api/comprobantes', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ branchId }),
    });
    return r.text();
  }, sucursalId);
  const { id } = JSON.parse(alta) as { id: string };

  await page.evaluate(
    async ([documentId, articulos, pie, encabezado]) => {
      await fetch(`/api/comprobantes/${documentId}/lectura`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          intento: 1,
          estrategia: 'completo',
          proveedor: 'tesseract',
          modelo: 'spa',
          duracionMs: 9000,
          paginas: [
            {
              numero: 1,
              textoCompleto: `${encabezado}\n${articulos}\n${pie}`,
              textoEncabezado: encabezado,
              textoArticulos: articulos,
              textoResumen: pie,
              confianza: 0.9,
              regiones: { filasDetectadas: 1 },
            },
          ],
        }),
      });
    },
    [id, RENGLON, PIE, ENCABEZADO_SIN_LETRA] as const,
  );

  await page.goto(`/nueva-compra?comprobante=${id}`);
  await expect(page.getByRole('heading', { name: 'Revisar los datos' })).toBeVisible();
  return id;
}

/** El estado del comprobante, preguntado por la misma puerta que usa la app. */
async function estadoDe(page: Page, id: string): Promise<string> {
  const cuerpo = await page.evaluate(async (documentId) => {
    const r = await fetch(`/api/comprobantes/${documentId}`);
    return r.text();
  }, id);
  return (JSON.parse(cuerpo) as { estado?: string; status?: string }).estado ?? '';
}

test.describe('1. una factura sin letra no se confirma', () => {
  test('el campo queda marcado y dice dónde está impresa', async ({ page }) => {
    await ingresar(page, 'admin');
    await abrirComprobanteLeido(page);

    const letra = page.locator('#letra');
    await expect(letra).toHaveValue('');
    await expect(letra).toHaveAttribute('aria-invalid', 'true');
    await expect(page.getByText('Está impresa al lado del número')).toBeVisible();
    // Y el rótulo lo dice, para quien no ve el color.
    await expect(page.getByText('Letra (falta)')).toBeVisible();
  });

  test('y al intentar continuar, frena y explica', async ({ page }) => {
    await ingresar(page, 'admin');
    await abrirComprobanteLeido(page);
    await elegirOpcion(page, '#proveedor', /Errecalde/);

    await page.getByRole('button', { name: 'Continuar al pago' }).click();
    await expect(page.getByText(/no tiene letra/)).toBeVisible();
    await expect(page.getByText(/A, B, C o M/).first()).toBeVisible();
  });

  test('el borrador queda guardado: no se pierde el trabajo', async ({ page }) => {
    const id = await (async () => {
      await ingresar(page, 'admin');
      const i = await abrirComprobanteLeido(page);
      await elegirOpcion(page, '#proveedor', /Errecalde/);
      await page.getByRole('button', { name: 'Continuar al pago' }).click();
      await expect(page.getByText(/no tiene letra/)).toBeVisible();
      return i;
    })();

    /*
     * El comprobante sigue existiendo y editable. Es lo que hace que el freno
     * sea usable: se completa la letra y se sigue, no se vuelve a empezar.
     */
    expect(await estadoDe(page, id)).not.toBe('VALIDADO');
    await page.goto(`/nueva-compra?comprobante=${id}`);
    await expect(page.getByRole('heading', { name: 'Revisar los datos' })).toBeVisible();
    await expect(page.locator('.lista > li.fila-dato')).toHaveCount(1);
  });
});

test.describe('2. completada la letra, la factura se confirma', () => {
  test('sobre el mismo borrador', async ({ page }) => {
    await ingresar(page, 'admin');
    const id = await abrirComprobanteLeido(page);
    await elegirOpcion(page, '#proveedor', /Errecalde/);

    // Frena...
    await page.getByRole('button', { name: 'Continuar al pago' }).click();
    await expect(page.getByText(/no tiene letra/)).toBeVisible();

    // ...se completa...
    await page.locator('#letra').fill('A');
    await expect(page.locator('#letra')).not.toHaveAttribute('aria-invalid', 'true');
    await expect(page.getByText('Letra (falta)')).toHaveCount(0);

    // ...y sigue.
    await page.getByRole('button', { name: 'Continuar al pago' }).click();
    await expect(page.getByRole('heading', { name: /Guardar/ })).toBeVisible();
    await page.getByRole('button', { name: /^Guardar/ }).click();
    await expect(page.locator('.estado-ok').first()).toBeVisible({ timeout: 60_000 });

    expect(await estadoDe(page, id)).toBe('VALIDADO');
  });
});

test.describe('3. el remito sigue su flujo habitual', () => {
  test('no pide letra y se guarda igual', async ({ page }) => {
    await ingresar(page, 'admin');
    const id = await abrirComprobanteLeido(page);
    await elegirOpcion(page, '#proveedor', /Errecalde/);
    await elegirOpcion(page, '#tipo', 'Remito');

    /* Sin letra y sin aviso: un remito no es un comprobante fiscal. */
    await expect(page.locator('#letra')).toHaveValue('');
    await expect(page.locator('#letra')).not.toHaveAttribute('aria-invalid', 'true');
    await expect(page.getByText('Letra (falta)')).toHaveCount(0);

    await page.getByRole('button', { name: 'Continuar al pago' }).click();
    await expect(page.getByText(/no tiene letra/)).toHaveCount(0);
    await expect(page.getByRole('heading', { name: /Guardar/ })).toBeVisible();
    await page.getByRole('button', { name: /^Guardar/ }).click();
    await expect(page.locator('.estado-ok').first()).toBeVisible({ timeout: 60_000 });

    expect(await estadoDe(page, id)).toBe('VALIDADO');
  });
});
