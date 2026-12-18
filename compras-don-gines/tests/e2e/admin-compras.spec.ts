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
     * Stock YA es un enlace, y esta es la prueba que cambió con el despliegue.
     *
     * Antes comprobaba lo contrario —que la tarjeta existiera y NO llevara a
     * ningún lado—, porque el módulo no estaba publicado. Ahora lo está, y una
     * tarjeta sin enlace dejó de ser una advertencia honesta para pasar a ser
     * un camino cortado: las pantallas estaban en línea y sólo se llegaba
     * escribiendo la dirección.
     *
     * Lo que NO cambió es que la tarjeta diga en qué estado está el módulo.
     * «En preparación» es la misma frase que encabeza cada pantalla de Stock:
     * los saldos suben con las compras y todavía no bajan con las ventas.
     */
    await expect(
      lista.locator('.etiqueta-estado', { hasText: 'En preparación' }),
      'la etiqueta de estado, no la palabra suelta en la descripción',
    ).toHaveCount(1);
    await expect(page.locator('main a[href="/stock-erp"]')).toHaveCount(1);

    await sinScrollHorizontal(page);
  });

  /**
   * La puerta de Stock: que el enlace lleve al índice y el índice a las pantallas.
   *
   * El administrador no tiene los once permisos sensibles —no se heredan por ser
   * administrador—, así que el índice tiene que mostrarle las dos cosas: lo que puede abrir, con
   * su enlace, y lo que no, con el nombre del permiso que le falta. Eso último es lo que evita
   * el pedido «no me anda Stock» cuando en realidad falta otorgar un permiso.
   */
  test('desde Admin se entra a Stock y el índice lleva a cada pantalla', async ({ page }) => {
    await ingresar(page, 'admin');
    await page.goto('/admin');

    await page.locator('main a[href="/stock-erp"]').click();
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Stock ERP');

    /* Las pantallas de todos los días, cada una con su enlace. */
    for (const ruta of ['/stock-erp/existencias', '/stock-erp/recepciones', '/stock-erp/traslados']) {
      await expect(page.locator(`main a[href="${ruta}"]`)).toHaveCount(1);
    }

    /* Y las de la auditoría ciega, que hasta ahora no estaban enlazadas desde ningún lado. */
    for (const ruta of ['/stock-erp/alertas', '/stock-erp/diferencias', '/stock-erp/programas']) {
      await expect(page.locator(`main a[href="${ruta}"]`)).toHaveCount(1);
    }

    /* Unidades es sensible: el administrador no la hereda y el índice dice qué permiso falta. */
    const sinPermiso = page.locator('[data-prueba="areas-sin-permiso"]');
    await expect(sinPermiso).toBeVisible();
    await expect(sinPermiso.getByText('stockerp.unidades.configurar')).toBeVisible();
    await expect(page.locator('main a[href="/stock-erp/unidades"]')).toHaveCount(0);

    await sinScrollHorizontal(page);

    /* Y desde adentro se vuelve al índice sin escribir la dirección. */
    await page.locator('main a[href="/stock-erp/existencias"]').click();
    await expect(page.getByRole('heading', { level: 1 })).toContainText('Existencias');
    await page.locator('[data-prueba="volver-a-stock-erp"] a').click();
    await expect(page).toHaveURL(/\/stock-erp$/);
  });

  /**
   * El índice no es una puerta lateral: al operador le muestra lo suyo y nada más.
   *
   * Es el control que importa de esta pantalla. El operador tiene cuatro permisos de Stock ERP
   * —recibir mercadería y contar— y ninguno que deje deducir las existencias teóricas. Si el
   * índice le ofreciera Existencias o Correcciones, el corte entre perfiles habría dejado de
   * existir en la pantalla nueva.
   */
  test('al operador el índice de Stock le ofrece sólo lo suyo', async ({ page }) => {
    await ingresar(page, 'operador');
    await page.goto('/stock-erp');

    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Stock ERP');
    await expect(page.locator('main a[href="/stock-erp/recepciones"]')).toHaveCount(1);
    await expect(page.locator('main a[href="/stock-erp/auditorias"]')).toHaveCount(1);

    for (const ruta of [
      '/stock-erp/existencias',
      '/stock-erp/movimientos',
      '/stock-erp/correcciones',
      '/stock-erp/aperturas',
      '/stock-erp/traslados',
      '/stock-erp/alertas',
      '/stock-erp/diferencias',
      '/stock-erp/tolerancias',
      '/stock-erp/programas',
      '/stock-erp/cumplimiento',
      '/stock-erp/integridad',
      '/stock-erp/auditoria',
      '/stock-erp/unidades',
    ]) {
      await expect(page.locator(`main a[href="${ruta}"]`), ruta).toHaveCount(0);
    }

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
