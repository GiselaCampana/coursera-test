import { test, expect, type Page } from '@playwright/test';
import { elegirOpcion, ingresar, sinScrollHorizontal } from './ayudas';

/**
 * **Lo que la pantalla muestra cuando el lector no pudo leer una cantidad.**
 *
 * El analizador dejó de inventar la cantidad: cuando el comprobante trae cajas,
 * kilos por caja y kilos totales y esa última columna no se lee, la cantidad
 * queda pendiente. Lo que se defiende acá es que esa decisión llegue hasta los
 * ojos de quien revisa, porque hay dos lugares donde se deshacía sola:
 *
 *  - la traducción al vocabulario del dominio convierte lo ilegible en cero,
 *    porque `quantity` no puede ser nulo;
 *  - y la pantalla formatea ese cero como «0,00», con el mismo aspecto que un
 *    kilaje leído del papel.
 *
 * Un «0 kg» ahí es peor que un campo vacío: invita a confirmarlo sin mirar el
 * comprobante, y un renglón con cantidad cero e importe entero entra al stock
 * sin costo por kilo. Así que la prueba es sobre lo **visible**, que es lo que
 * alguien puede romper sin tocar una línea de este código.
 *
 * Los números son inventados. Mantienen la forma del comprobante que falló
 * —dos renglones de 20 kg, uno en cajas de 5 y otro en cajas de 10, y un pie
 * con el total en un cuadro arriba de un «Saldo Actual»— y ninguno de sus
 * valores.
 */

const MINUTOS = 60_000;
test.describe.configure({ timeout: 5 * MINUTOS });

/** Cuatro cajas de 5 kg: 20 kg. 20 × 1.111,10 = 22.222,00. */
const RENGLON_COMPLETO_1 = 'AB0101 4 PRODUCTO SINTETICO UNO x 5KG. 5 20 $1,111.10 $ 22,222.00';
/** Dos cajas de 10 kg: 20 kg. 20 × 2.222,20 = 44.444,00. */
const RENGLON_COMPLETO_2 = 'AB0202 2 PRODUCTO SINTETICO DOS x 10 KG 10 20 $ 2,222.20 $ 44,444.00';
/** El mismo primer renglón, con la columna de kilos totales sin leer. */
const RENGLON_SIN_KILOS = 'AB0101 4 PRODUCTO SINTETICO UNO x 5KG. 5 $1,111.10 $ 22,222.00';

/*
 * El pie, con la trampa incluida.
 *
 * 66.666,00 + 0,00 + 13.999,86 = 80.665,86, que es el total. Abajo, un «Saldo
 * Actual» mucho más grande: es el saldo de la cuenta corriente con el
 * proveedor, NO el total de este comprobante, y está impreso en el mismo
 * formato unas líneas más abajo.
 */
const PIE = [
  /*
   * El neto y el IVA van también con su etiqueta al lado.
   *
   * El cuadro de abajo alcanza para sacar el TOTAL —que es lo que se prueba
   * acá— pero no el IVA, que queda en la fila de encabezados. Leer el IVA de un
   * cuadro es otro problema y tiene su propia prueba; sin estas dos líneas el
   * comprobante no cierra por el IVA y la prueba de «se puede confirmar después
   * de corregir la cantidad» fallaría por un motivo que no es el suyo.
   */
  'Neto Gravado: 66.666,00',
  'I.V.A. 21%: 13.999,86',
  'TOTAL',
  'NETO | I.V.A. Resp. insc. % PERCEPCION |. BRUTOS.',
  '$ 66,666.00 $ 0.00 | $ 13,999.86 CABA $ 80,665.86',
  '000000000000',
  'Saldo Actual: $ 999,999.99 N? 123456789012345 Vto. 15/12/2029',
].join('\n');

const ENCABEZADO = [
  /*
   * Un nombre inventado, y a propósito.
   *
   * Nombrar acá un proveedor del sembrado activa SU analizador específico, que
   * no entiende esta tabla sintética y devuelve cero renglones. El proveedor
   * para confirmar se elige en la pantalla, que además es lo que hace una
   * persona cuando el OCR no lo reconoció.
   */
  'PROVEEDOR SINTETICO S.A.',
  'FACTURA A 0021-00044999',
  'Fecha de Emisión: 05/12/2026',
  'CUIT: 30-11111111-2',
].join('\n');

/**
 * Abre un comprobante y le manda una lectura con el texto que se le pase.
 *
 * Los pedidos van desde la página con `fetch` y no con `page.request`, por lo
 * mismo que en carga-manual: desde adentro de la página el navegador manda la
 * cookie de sesión como en cualquier clic, que además es el camino que usa la
 * aplicación.
 */
async function abrirConLectura(page: Page, textoArticulos: string): Promise<string> {
  await page.goto('/nueva-compra');
  const sucursalId = await page.locator('#sucursal').inputValue();
  expect(sucursalId, 'la pantalla tiene que ofrecer una sucursal').not.toBe('');

  const alta = await page.evaluate(async (branchId) => {
    const r = await fetch('/api/comprobantes', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ branchId }),
    });
    return { ok: r.ok, cuerpo: await r.text() };
  }, sucursalId);
  expect(alta.ok, `alta: ${alta.cuerpo}`).toBeTruthy();
  const { id } = JSON.parse(alta.cuerpo) as { id: string };

  const lectura = await page.evaluate(
    async ([documentId, articulos, pie, encabezado]) => {
      const r = await fetch(`/api/comprobantes/${documentId}/lectura`, {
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
              confianza: 0.88,
              regiones: { filasDetectadas: 2 },
            },
          ],
        }),
      });
      return { ok: r.ok, cuerpo: await r.text() };
    },
    [id, textoArticulos, PIE, ENCABEZADO] as const,
  );
  expect(lectura.ok, `lectura: ${lectura.cuerpo}`).toBeTruthy();

  await page.goto(`/nueva-compra?comprobante=${id}`);
  await expect(page.getByRole('heading', { name: 'Revisar los datos' })).toBeVisible();
  return id;
}

/**
 * El renglón de la lista cuyo código de proveedor sea el que se pasa.
 *
 * Se busca por el código y no por la descripción porque la descripción vive en
 * el VALOR de un input, y `hasText` lee el texto del nodo, no el valor de un
 * campo: filtrando por la descripción no encuentra ninguna fila. El nombre
 * accesible del campo —«Renglón 1 · código AB0101»— sí es texto.
 */
const renglonCon = (page: Page, codigo: string) =>
  page
    .locator('.lista > li.fila-dato')
    .filter({
      has: page.getByRole('textbox', { name: new RegExp(`código ${codigo}`) }),
    })
    .first();

test.describe('los dos renglones de 20 kg, cuando el lector los recupera', () => {
  test('aparecen los dos, con sus 20 kilos y sin ningún aviso pendiente', async ({ page }) => {
    await ingresar(page, 'admin');
    await abrirConLectura(page, `${RENGLON_COMPLETO_1}\n${RENGLON_COMPLETO_2}`);

    const uno = renglonCon(page, 'AB0101');
    const dos = renglonCon(page, 'AB0202');
    await expect(uno).toBeVisible();
    await expect(dos).toBeVisible();

    // Los kilos totales, no los kilos por caja: 20 y 20, nunca 5 y 10.
    await expect(uno.locator('input[id^="cant-"]')).toHaveValue('20,00');
    await expect(dos.locator('input[id^="cant-"]')).toHaveValue('20,00');

    // Y el campo se llama por lo que es, sin aviso de nada pendiente.
    await expect(uno.getByText('Cantidad pendiente')).toHaveCount(0);
    await expect(dos.getByText('Cantidad pendiente')).toHaveCount(0);
    await expect(page.getByText('No se leyó del comprobante')).toHaveCount(0);

    await sinScrollHorizontal(page);
  });

  test('el total del pie es el del comprobante y no el Saldo Actual', async ({ page }) => {
    await ingresar(page, 'admin');
    await abrirConLectura(page, `${RENGLON_COMPLETO_1}\n${RENGLON_COMPLETO_2}`);

    const total = page.locator('#total');
    await expect(total).toHaveValue('80.665,86');
    // El saldo de la cuenta corriente no entra en ningún campo del pie.
    await expect(total).not.toHaveValue('999.999,99');
    for (const campo of ['#netTotal', '#grossSubtotal', '#ivaTotal', '#perceptionsTotal']) {
      const input = page.locator(campo);
      if ((await input.count()) > 0) await expect(input).not.toHaveValue('999.999,99');
    }
  });
});

test.describe('cuando falta un peso, la pantalla lo dice', () => {
  test('muestra «Cantidad pendiente» con el campo vacío, y nunca un 0 kg', async ({ page }) => {
    await ingresar(page, 'admin');
    await abrirConLectura(page, `${RENGLON_SIN_KILOS}\n${RENGLON_COMPLETO_2}`);

    const uno = renglonCon(page, 'AB0101');
    const campo = uno.locator('input[id^="cant-"]');

    /*
     * Lo que este archivo existe para impedir: que el faltante se vea como un
     * dato. El campo vacío y la etiqueta diciéndolo, no «0,00».
     */
    await expect(campo).toHaveValue('');
    await expect(campo).not.toHaveValue('0,00');
    await expect(campo).not.toHaveValue('0');
    await expect(uno.getByText('Cantidad pendiente')).toBeVisible();

    // Y los kilos por caja NO se colaron como cantidad.
    await expect(campo).not.toHaveValue('5,00');

    // El otro renglón, que sí se leyó, queda normal.
    const dos = renglonCon(page, 'AB0202');
    await expect(dos.locator('input[id^="cant-"]')).toHaveValue('20,00');
    await expect(dos.getByText('Cantidad pendiente')).toHaveCount(0);

    await sinScrollHorizontal(page);
  });

  test('la sugerencia va aparte, dice de qué columna sale la cantidad, y no es la cantidad', async ({
    page,
  }) => {
    await ingresar(page, 'admin');
    await abrirConLectura(page, `${RENGLON_SIN_KILOS}\n${RENGLON_COMPLETO_2}`);

    const uno = renglonCon(page, 'AB0101');
    await expect(uno.getByText('No se leyó del comprobante')).toBeVisible();
    await expect(uno.getByText('no los kilos por caja')).toBeVisible();

    /*
     * 22.222,00 ÷ 1.111,10 da 20 kg justos, que son cuatro cajas de 5: la
     * sugerencia existe. Pero está en un botón, fuera del campo. Confirmarla es
     * un acto de quien tiene el papel delante.
     */
    const sugerencia = uno.getByRole('button', { name: /20,00 kg/ });
    await expect(sugerencia).toBeVisible();
    await expect(uno.locator('input[id^="cant-"]')).toHaveValue('');
  });

  test('no se puede confirmar con la cantidad pendiente, y sí después de corregirla', async ({
    page,
  }) => {
    await ingresar(page, 'admin');
    await abrirConLectura(page, `${RENGLON_SIN_KILOS}\n${RENGLON_COMPLETO_2}`);

    /* 1. Frenado, y dicho con todas las letras. */
    const queNoCierra = page.locator('.card', { hasText: 'Qué no cierra' });
    await expect(queNoCierra).toBeVisible();
    await expect(queNoCierra).toContainText('No se pudo establecer la cantidad');
    await expect(queNoCierra).toContainText('KILOS TOTALES');

    /* 2. Se completa, y acá se usa la sugerencia: es para eso que está. */
    const uno = renglonCon(page, 'AB0101');
    await uno.getByRole('button', { name: /20,00 kg/ }).click();
    await expect(uno.locator('input[id^="cant-"]')).toHaveValue('20,00');

    /*
     * 3. Y el freno se levanta. La etiqueta vuelve a ser la de siempre, pero el
     *    renglón conserva la nota de que ese número no salió del lector: es
     *    cierto y sigue siendo cierto después de completarlo.
     */
    await expect(page.locator('.card', { hasText: 'Qué no cierra' })).toHaveCount(0);
    await expect(uno.getByText('Cantidad pendiente')).toHaveCount(0);
    await expect(uno.getByText('Completada a mano')).toBeVisible();

    /* 4. Y se confirma, que es la prueba de que el freno era el único.
     *
     * El proveedor se elige acá: el OCR no lo reconoció —es un nombre que no
     * está en el catálogo— y elegirlo a mano es parte del camino real.
     */
    await elegirOpcion(page, '#proveedor', /Errecalde/);
    await page.getByRole('button', { name: 'Continuar al pago' }).click();
    await expect(page.getByRole('heading', { name: /Guardar/ })).toBeVisible();
    await page.getByRole('button', { name: /^Guardar/ }).click();
    await expect(page.locator('.estado-ok').first()).toBeVisible({ timeout: 60_000 });
  });
});
