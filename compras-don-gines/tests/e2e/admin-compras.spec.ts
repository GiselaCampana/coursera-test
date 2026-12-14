import { test, expect } from '@playwright/test';
import { ingresar, sinScrollHorizontal } from './ayudas';

/**
 * **La entrada única: Admin → Compras.**
 *
 * Se corre en los dos perfiles del proyecto —iPhone 13 y escritorio— porque el
 * pedido era poder entrar desde la PC y desde el teléfono, y una entrada que
 * funciona en una y no en la otra no sirve.
 *
 * Lo que más importa acá no es que los enlaces anden: es que la pantalla nueva
 * **no haya cambiado quién ve qué**. El operador de sucursal tiene todos los
 * permisos de Compras y ninguno de Stock ERP, así que es el caso que delata si
 * la entrada nueva se convirtió en una puerta lateral: tiene que ver Compras y
 * no tiene que poder entrar a Stock. Por eso se prueba con los dos usuarios y
 * no sólo con el administrador, que al ver todo no prueba nada.
 */

test.describe('Admin → Compras', () => {
  test('desde el inicio se llega a Compras en dos pasos', async ({ page }) => {
    await ingresar(page, 'admin');

    await page.getByRole('link', { name: /Admin: Compras, Stock y Ventas/ }).click();
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Admin');

    /*
     * Atado al destino y no al texto: "Compras" también es el nombre del
     * enlace de informes en la navegación, así que buscar por texto encuentra
     * tres cosas distintas y la prueba no sabría cuál tocó.
     */
    await page.locator('main a[href="/admin/compras"]').click();
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Compras');
    await expect(page).toHaveURL(/\/admin\/compras$/);
  });

  test('las tres áreas se muestran siempre, con su estado', async ({ page }) => {
    await ingresar(page, 'admin');
    await page.goto('/admin');

    const lista = page.locator('main ul.lista');
    await expect(lista.getByText('Compras', { exact: true })).toBeVisible();
    await expect(lista.getByText('Stock', { exact: true })).toBeVisible();
    await expect(lista.getByText('Ventas', { exact: true })).toBeVisible();

    // Ventas no existe: tiene que decirlo y no ser un enlace roto.
    await expect(lista.getByText('No disponible')).toBeVisible();
    await expect(page.getByRole('link', { name: /^Ventas/ })).toHaveCount(0);

    /*
     * Stock se muestra pero NO es un enlace: en esta versión el módulo no está
     * publicado. Que la tarjeta exista y diga en qué estado se encuentra es
     * justamente lo que evita que alguien la busque y crea que se rompió.
     */
    await expect(
      lista.locator('.etiqueta-estado', { hasText: 'En homologación' }),
      'la etiqueta de estado, no la palabra suelta en la descripción',
    ).toBeVisible();
    await expect(page.locator('main a[href="/stock-erp"]')).toHaveCount(0);

    await sinScrollHorizontal(page);
  });

  test('los tres trabajos de Compras están y llevan a donde dicen', async ({ page }) => {
    await ingresar(page, 'admin');
    await page.goto('/admin/compras');

    await expect(page.getByRole('link', { name: 'Cargar una factura' }).first()).toBeVisible();
    await expect(page.getByRole('link', { name: /Revisar costos/ })).toBeVisible();
    await expect(page.getByRole('link', { name: /Consultar vencimientos/ })).toBeVisible();

    await page.getByRole('link', { name: /Consultar vencimientos/ }).click();
    await expect(page).toHaveURL(/\/pagos$/);

    await page.goto('/admin/compras');
    await page.getByRole('link', { name: /Revisar costos/ }).click();
    await expect(page).toHaveURL(/\/precios$/);

    await page.goto('/admin/compras');
    await page.getByRole('link', { name: 'Cargar una factura' }).first().click();
    await expect(page).toHaveURL(/\/nueva-compra$/);
  });

  test('dice qué hacer si la lectura de la foto falla', async ({ page }) => {
    await ingresar(page, 'admin');
    await page.goto('/admin/compras');

    await expect(page.getByRole('heading', { name: /Si la lectura de la foto falla/ })).toBeVisible();
    await expect(page.getByText(/se puede escribir todo a\s+mano/)).toBeVisible();
    await expect(page.getByRole('link', { name: 'Diagnóstico de lectura' })).toBeVisible();
  });

  /*
   * El control que de verdad importa, y que cambió: el área administrativa NO es del operador.
   *
   * Antes esta prueba comprobaba que el operador viera la tarjeta de Compras en `/admin` y sus
   * tres trabajos en `/admin/compras`. Desde el perfil operativo eso dejó de ser cierto a
   * propósito: `/admin/compras` muestra los vencimientos y la deuda con proveedores, que es
   * justamente lo que se le sacó. Las dos pantallas se cierran en el SERVIDOR —no se esconde el
   * enlace— y lo devuelven a su inicio.
   *
   * Que no pierda su trabajo se comprueba en la misma prueba: sigue teniendo lo suyo a mano.
   */
  test('al operador el área administrativa lo devuelve a su inicio', async ({ page }) => {
    await ingresar(page, 'operador');

    await page.goto('/admin');
    await expect(page).toHaveURL(/\/$/);
    await expect(page.getByRole('heading', { level: 1 })).toContainText('Hola');

    /* Y la de adentro tampoco, que es la que trae el tablero con la plata. */
    await page.goto('/admin/compras');
    await expect(page).toHaveURL(/\/$/);
    await expect(page.getByText(/Vencidos|Deuda con proveedores/)).toHaveCount(0);

    /* Lo suyo sigue entero: fotografiar y ver sus comprobantes. */
    await expect(page.getByRole('link', { name: /Fotografiar factura o remito/ })).toBeVisible();
    await expect(page.getByRole('link', { name: /Ver mis comprobantes/ })).toBeVisible();
  });

});
