import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { canonico, clave, firmar } from '@/lib/services/contabilidad/sobre';

/**
 * La firma, contra el vector del contrato. Es la prueba que habilita todo lo demás.
 *
 * Si nuestro JSON canónico difiere del de Contabilidad en un solo byte —el
 * orden de una clave, un nulo que se omite en vez de escribirse, un acento mal
 * escapado— la firma no coincide, el receptor contesta 401 y el evento queda en
 * revisión. Y el síntoma aparecería recién en la prueba conjunta, con dos
 * aplicaciones corriendo y sin forma de saber de qué lado está el error.
 *
 * El vector es de ellos: `contratos/ejemplos-v1.json` → `vectorDeFirma`, commit
 * 6b37257. Trae el JSON canónico esperado, la firma en hexadecimal y un secreto
 * público que existe sólo para esto («no configurar nunca», dice su propia
 * advertencia).
 */
const vector = JSON.parse(
  readFileSync(
    path.join(process.cwd(), 'tests/fixtures/contabilidad-vector-de-firma.json'),
    'utf8',
  ),
) as { clave: string; jsonCanonico: string; firmaHex: string; tipo: string };

describe('la firma del contrato de Contabilidad', () => {
  it('nuestro JSON canónico es el del vector, byte por byte', () => {
    /*
     * Se compara el canónico y no sólo la firma a propósito.
     *
     * Si fallara sólo la firma, habría que adivinar si el problema está en el
     * HMAC o en la serialización. Comparando el texto, el diff dice cuál de las
     * dos cosas se rompió y en qué clave.
     */
    const sobre = JSON.parse(vector.jsonCanonico);
    expect(canonico(sobre)).toBe(vector.jsonCanonico);
  });

  it('y la firma coincide con la que ellos calculan', () => {
    const sobre = JSON.parse(vector.jsonCanonico);
    expect(firmar(sobre, vector.clave)).toBe(vector.firmaHex);
  });

  it('un secreto distinto da otra firma', () => {
    // Obvio, y hace falta: una firma que no dependiera del secreto pasaría las
    // dos pruebas de arriba y no autenticaría nada.
    const sobre = JSON.parse(vector.jsonCanonico);
    expect(firmar(sobre, vector.clave + 'x')).not.toBe(vector.firmaHex);
  });

  it('cambiar un solo valor del sobre cambia la firma', () => {
    const sobre = JSON.parse(vector.jsonCanonico) as Record<string, unknown>;
    sobre.ambiente = 'homologacion';
    expect(firmar(sobre, vector.clave)).not.toBe(vector.firmaHex);
  });
});

describe('el JSON canónico', () => {
  it('ordena las claves, no las deja como vinieron', () => {
    expect(canonico({ b: 1, a: 2 })).toBe('{"a":2,"b":1}');
  });

  it('escribe los nulos y descarta los undefined', () => {
    /*
     * La distinción importa: un campo nulo es un dato («no hay fecha de pago
     * decidida») y tiene que viajar; un campo `undefined` es la ausencia del
     * campo y no puede ocupar lugar en la firma.
     */
    expect(canonico({ a: null, b: undefined, c: 1 })).toBe('{"a":null,"c":1}');
  });

  it('no mete espacios, ni en los arreglos', () => {
    expect(canonico({ x: [1, { z: 'a', y: 'b' }] })).toBe('{"x":[1,{"y":"b","z":"a"}]}');
  });

  it('conserva los acentos tal como los serializa JSON', () => {
    // «Pueyrredón» viaja en casi todos nuestros sobres.
    expect(canonico({ s: 'Pueyrredón' })).toBe('{"s":"Pueyrredón"}');
  });

  it('respeta el orden del arreglo, que sí es significativo', () => {
    // Las claves se ordenan; los renglones de una factura NO: el renglón 1
    // tiene que seguir siendo el primero.
    expect(canonico([3, 1, 2])).toBe('[3,1,2]');
  });
});

describe('la clave de idempotencia', () => {
  it('tiene la forma que manda el contrato', () => {
    expect(clave('compras', 'doc', 'doc-fc100')).toBe('compras:doc:doc-fc100');
    expect(clave('compras', 'doc', 'doc-fc100', 0)).toBe('compras:doc:doc-fc100:0');
    expect(clave('stock', 'vinculo', 'lnk-1')).toBe('stock:vinculo:lnk-1');
  });

  it('es la misma para el mismo hecho, siempre', () => {
    /*
     * La prueba más importante de este archivo, y la más tonta de leer: dos
     * llamadas separadas en el tiempo tienen que dar la misma clave. Si la
     * clave llevara el reloj adentro, esto fallaría, y con ella fallaría la
     * deduplicación entera sin que nada más se quejara.
     */
    const a = clave('compras', 'doc', 'doc-1', 0);
    const b = clave('compras', 'doc', 'doc-1', 0);
    expect(a).toBe(b);
    expect(a).not.toMatch(/\d{4}-\d{2}-\d{2}T/);
  });
});
