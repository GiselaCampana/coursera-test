import { describe, expect, it } from 'vitest';

import { leerJson } from '@/lib/cliente/red';
import { AppError, toUserMessage } from '@/lib/errors';

/**
 * Lo que se prueba acá es un error visto en producción el 21/12/2026: en
 * «Nueva compra» apareció «Ocurrió un error inesperado» y no había forma de
 * saber qué había pasado, ni desde la pantalla ni desde los registros.
 *
 * La causa no era el pedido: era el orden en que se leía la respuesta. Se
 * interpretaba el cuerpo como JSON ANTES de mirar si la respuesta servía, así
 * que cuando contestaba un intermediario con HTML —Render arrancando, una
 * pantalla de error— `json()` se rompía con un `SyntaxError` en inglés que
 * tapaba el motivo verdadero y terminaba en el mensaje genérico.
 *
 * Así que lo que importa de estas pruebas no es que `leerJson` devuelva el
 * objeto: es que **ningún camino termine en «ocurrió un error inesperado»**.
 */
const respuesta = (cuerpo: string, status = 200, tipo = 'application/json') =>
  new Response(cuerpo, { status, headers: { 'Content-Type': tipo } });

describe('leer el cuerpo de una respuesta', () => {
  it('devuelve el objeto cuando la respuesta sirve', async () => {
    const datos = await leerJson<{ id: string }>(
      respuesta(JSON.stringify({ id: 'abc' })),
      'No pudimos abrir el comprobante',
    );
    expect(datos.id).toBe('abc');
  });

  it('muestra el motivo que escribió el servidor', async () => {
    const error = await leerJson(
      respuesta(JSON.stringify({ error: 'Ese comprobante ya fue aplicado.' }), 409),
      'No pudimos abrir el comprobante',
    ).catch((e) => e);

    expect(error).toBeInstanceOf(AppError);
    expect(toUserMessage(error)).toBe('Ese comprobante ya fue aplicado.');
  });

  it('usa el motivo de la pantalla cuando el servidor no manda ninguno', async () => {
    const error = await leerJson(respuesta(JSON.stringify({}), 500), 'No pudimos abrir el comprobante').catch(
      (e) => e,
    );
    expect(toUserMessage(error)).toBe('No pudimos abrir el comprobante');
  });

  /*
   * El caso que rompía: Render contesta su propia página mientras la
   * aplicación arranca. Antes esto era un SyntaxError en inglés; ahora dice
   * qué pasó y qué hacer.
   */
  it('con una página HTML de un intermediario dice que está arrancando, no «error inesperado»', async () => {
    for (const status of [502, 503, 504]) {
      const error = await leerJson(
        respuesta('<html><body>Service Unavailable</body></html>', status, 'text/html'),
        'No pudimos abrir el comprobante',
      ).catch((e) => e);

      const mensaje = toUserMessage(error);
      expect(mensaje, `status ${status}`).toContain('arrancando');
      expect(mensaje, `status ${status}`).toContain(String(status));
      expect(mensaje, `status ${status}`).not.toContain('inesperado');
    }
  });

  it('con una página HTML y otro código dice el código, no «error inesperado»', async () => {
    const error = await leerJson(
      respuesta('<html><h1>Internal Server Error</h1></html>', 500, 'text/html'),
      'No pudimos abrir el comprobante',
    ).catch((e) => e);

    const mensaje = toUserMessage(error);
    expect(mensaje).toContain('500');
    expect(mensaje).toContain('No pudimos abrir el comprobante');
    expect(mensaje).not.toContain('inesperado');
  });

  it('con el cuerpo vacío tampoco cae en el mensaje genérico', async () => {
    for (const status of [200, 500]) {
      const error = await leerJson(respuesta('', status), 'No pudimos abrir el comprobante').catch(
        (e) => e,
      );
      expect(toUserMessage(error), `status ${status}`).not.toContain('inesperado');
    }
  });

  it('con un 204 sin cuerpo tampoco cae en el mensaje genérico', async () => {
    /* Un 204 no puede llevar cuerpo: se construye aparte. */
    const error = await leerJson(
      new Response(null, { status: 204 }),
      'No pudimos abrir el comprobante',
    ).catch((e) => e);
    expect(toUserMessage(error)).not.toContain('inesperado');
  });

  it('con un cuerpo que no es un objeto tampoco cae en el mensaje genérico', async () => {
    /* `null`, un número o un texto suelto: JSON válido que no es una respuesta. */
    for (const cuerpo of ['null', '42', '"vaya"']) {
      const error = await leerJson(respuesta(cuerpo), 'No pudimos abrir el comprobante').catch(
        (e) => e,
      );
      expect(toUserMessage(error), cuerpo).not.toContain('inesperado');
    }
  });

  it('nunca deja escapar un mensaje técnico en inglés', async () => {
    const error = await leerJson(
      respuesta('<!doctype html><html>oops</html>', 502, 'text/html'),
      'No pudimos abrir el comprobante',
    ).catch((e) => e);

    const mensaje = toUserMessage(error);
    for (const tecnico of ['SyntaxError', 'JSON', 'Unexpected token', 'doctype']) {
      expect(mensaje).not.toContain(tecnico);
    }
  });
});
