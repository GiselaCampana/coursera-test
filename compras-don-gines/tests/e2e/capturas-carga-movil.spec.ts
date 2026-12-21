import { test, expect } from '@playwright/test';
import { ingresar, sinScrollHorizontal } from './ayudas';

/**
 * **Capturas de la carga móvil, para mirarlas sin un iPhone a mano.**
 *
 * No comprueba reglas de negocio —eso está en las pruebas de integración—:
 * recorre la carga en el viewport del iPhone 13 y guarda una imagen por paso.
 * Está fuera de la lista de CI a propósito: su salida son archivos para que
 * alguien los mire, no una afirmación que pueda fallar sola.
 *
 * Correrla:
 *   CAPTURAS=/ruta/donde/guardar npx playwright test --project=iphone \
 *     tests/e2e/capturas-carga-movil.spec.ts
 */

const destino = process.env.CAPTURAS ?? 'capturas';

test.describe('capturas de la carga móvil', () => {
  test('recorre la carga de una compra general con tara', async ({ page }) => {
    await ingresar(page, 'admin');
    await page.goto('/nueva-compra');

    /* 1. La entrada: foto o carga a mano. */
    await page.screenshot({ path: `${destino}/01-nueva-compra.png`, fullPage: true });

    await page.getByRole('button', { name: 'Cargar manualmente' }).click();
    await expect(page.getByRole('heading', { name: 'Proveedor de la compra' })).toBeVisible();
    await page.getByRole('button', { name: 'Proveedor registrado' }).click();
    await page.getByLabel('Proveedor', { exact: true }).selectOption({ label: 'Los Calvos' });

    /* 2. El proveedor, con su CUIT y su condición de pago. */
    await expect(page.getByRole('heading', { name: 'Artículos de Los Calvos' })).toBeVisible();
    await page.screenshot({ path: `${destino}/02-proveedor-y-articulos.png`, fullPage: true });

    await page.getByRole('button', { name: 'Agregar Longaniza corta' }).click();
    await expect(page.getByText('1 artículo agregado')).toBeVisible();
    await page.getByRole('button', { name: 'Revisar renglones' }).click();
    /* El paso de revisión se titula «Cargar artículos y comprobante». */
    await expect(page.getByRole('heading', { name: 'Artículos', exact: true })).toBeVisible();

    /* 3. La cabecera, con el destino de la compra. */
    await page.getByLabel('Destino de la compra').selectOption('GENERAL');
    await page.getByLabel('Letra').fill('A');
    await page.getByLabel('Punto de venta').fill('9999');
    await page.getByLabel('Número', { exact: true }).fill('4100');
    await page.screenshot({ path: `${destino}/03-compra-general.png`, fullPage: true });

    const renglon = page.locator('.fila-dato').filter({ has: page.getByLabel('Artículo Don Ginés') });
    await renglon.getByLabel('Peso facturado (kg)', { exact: true }).fill('10');
    await renglon.getByLabel('Precio facturado por kg').fill('9200');
    await renglon.getByLabel('Importe de línea antes de bonificación').fill('92000');
    await renglon.getByLabel('Piezas', { exact: true }).fill('2');

    /* 4. El panel de pesables: el caso del papel, 10 kg con 0,300 de tara. */
    await renglon.getByLabel('El peso del comprobante está en').selectOption('BRUTO');
    await renglon.getByLabel('Bruto medido (kg)').fill('10');
    await renglon.getByLabel('Tara por pieza (kg)').fill('0,150');
    await expect(renglon.getByText(/Entran 9,700 kg/)).toBeVisible();
    await page.screenshot({ path: `${destino}/04-tara-y-neto.png`, fullPage: true });

    /* 5. El problema que la pantalla frena: restarle tara a un peso neto. */
    await renglon.getByLabel('Bruto medido (kg)').fill('');
    await renglon.getByLabel('El peso del comprobante está en').selectOption('NETO');
    await expect(
      renglon.getByText(/El comprobante ya está en neto/),
    ).toBeVisible();
    await page.screenshot({ path: `${destino}/05-tara-sobre-neto.png`, fullPage: true });

    await sinScrollHorizontal(page);
  });
});
