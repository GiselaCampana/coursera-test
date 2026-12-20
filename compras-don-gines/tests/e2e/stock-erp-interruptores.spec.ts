import { test, expect } from '@playwright/test';
import { ingresar, sinScrollHorizontal } from './ayudas';

/**
 * **La pantalla donde el módulo se pone en marcha.**
 *
 * Los cinco interruptores existen desde su fase —con permiso, motivo
 * obligatorio y auditoría— y no había dónde tocarlos: todas las pantallas
 * mostraban el estado y ninguna lo cambiaba. Se descubrió explicando cómo
 * inaugurar el inventario, que era imposible de terminar.
 *
 * **ESTA PRUEBA NO ENCIENDE NADA.** Llega hasta la confirmación y cancela. No
 * es timidez: el resto de las pruebas de Stock ERP afirma que los
 * interruptores están apagados, y corren contra la misma base, una después de
 * otra. Encender uno acá sería romperlas desde lejos. Que encender funcione se
 * comprueba en las pruebas de integración, que corren contra una base propia y
 * descartable.
 */

const MINUTOS = 60_000;
test.describe.configure({ mode: 'serial', timeout: 3 * MINUTOS });

test.describe('los interruptores del módulo', () => {
  test('al administrador de fábrica la pantalla le dice que no', async ({ page, context }) => {
    await context.clearCookies();
    await ingresar(page, 'admin');
    await page.goto('/stock-erp/interruptores');

    await expect(page.locator('[data-prueba="sin-permiso"]')).toContainText(
      'stockerp.modulo.configurar',
    );
    /* Y no hay ningún interruptor a la vista: no se esconde el botón, se cierra la puerta. */
    await expect(page.locator('[data-prueba="interruptor-del-modulo"]')).toHaveCount(0);
    await sinScrollHorizontal(page);
  });

  test('el índice de Stock ERP no se la ofrece a quien no puede abrirla', async ({
    page,
    context,
  }) => {
    await context.clearCookies();
    await ingresar(page, 'admin');
    await page.goto('/stock-erp');

    await expect(page.locator('main a[href="/stock-erp/interruptores"]')).toHaveCount(0);
    /* Pero se la nombra, con el permiso que falta, en vez de desaparecer. */
    await expect(page.locator('[data-prueba="areas-sin-permiso"]')).toContainText(
      'stockerp.modulo.configurar',
    );
  });

  test('quien puede ve los cuatro, con qué habilita cada uno y quién los dejó así', async ({
    page,
    context,
  }, info) => {
    await context.clearCookies();
    await ingresar(page, 'configurador');
    await page.goto('/stock-erp');
    await page.locator('main a[href="/stock-erp/interruptores"]').click();

    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Interruptores del módulo');

    const tarjetas = page.locator('[data-prueba="interruptor-del-modulo"]');
    await expect(tarjetas).toHaveCount(5);

    for (const nombre of ['APERTURAS', 'RECEPCIONES', 'VENTAS', 'TRASLADOS', 'CORRECCIONES']) {
      const tarjeta = page.locator(`[data-interruptor="${nombre}"]`);
      await expect(tarjeta, nombre).toHaveAttribute('data-encendido', 'no');
      await expect(tarjeta.locator('[data-prueba="estado"]')).toHaveText('apagado');
      await expect(tarjeta.locator('[data-prueba="que-habilita"]')).not.toBeEmpty();
      await expect(tarjeta.locator('[data-prueba="quien-lo-dejo-asi"]')).toContainText(
        'nació apagado',
      );
    }

    /* El de recepciones lleva la advertencia que importa, a la vista. */
    await expect(
      page.locator('[data-interruptor="RECEPCIONES"] [data-prueba="advertencia"]'),
    ).toContainText(/sólo crece/i);

    /*
     * Y el de ventas, la suya: el orden en que se enciende.
     *
     * Encenderlo después de activar la conexión del otro lado deja las ventas
     * del primer rato rechazadas y esperando, así que esa frase tiene que estar
     * a la vista de quien va a tocar el interruptor y no en un documento.
     */
    await expect(
      page.locator('[data-interruptor="VENTAS"] [data-prueba="advertencia"]'),
    ).toContainText(/ANTES de activar la conexión/i);

    await page.screenshot({
      path: `test-results/capturas/interruptores-${info.project.name}.png`,
      fullPage: true,
    });
    await sinScrollHorizontal(page);
  });

  test('sin motivo no se puede, y la confirmación se puede cancelar', async ({ page, context }) => {
    await context.clearCookies();
    await ingresar(page, 'configurador');
    await page.goto('/stock-erp/interruptores');

    const aperturas = page.locator('[data-interruptor="APERTURAS"]');
    const cambiar = aperturas.locator('[data-prueba="cambiar"]');

    /* El motivo es parte de decidir, no un trámite posterior: sin él no se avanza. */
    await expect(cambiar).toBeDisabled();

    await aperturas.locator('[data-prueba="motivo"]').fill('Prueba: las tres están contadas');
    await expect(cambiar).toBeEnabled();
    await cambiar.click();

    /* La segunda vuelta dice exactamente qué va a pasar. */
    const doble = aperturas.locator('[data-prueba="doble-confirmacion"]');
    await expect(doble).toContainText('escribe el libro de existencias');
    await expect(doble.locator('[data-prueba="confirmar-definitivo"]')).toBeVisible();

    /* Y se puede volver atrás: cancelar deja todo como estaba. */
    await doble.locator('[data-prueba="cancelar"]').click();
    await expect(doble).toHaveCount(0);
    await expect(aperturas).toHaveAttribute('data-encendido', 'no');

    await page.reload();
    await expect(page.locator('[data-interruptor="APERTURAS"]')).toHaveAttribute(
      'data-encendido',
      'no',
    );
  });
});
