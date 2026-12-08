import { readFileSync } from 'node:fs';
import path from 'node:path';

/**
 * Verificador del sobre contra el contrato de Contabilidad, para las pruebas.
 *
 * NO es un validador de JSON Schema completo: cubre exactamente las palabras
 * que el contrato usa —`type`, `required`, `properties`, `items`, `enum`,
 * `anyOf`, `pattern`, `minLength`, `maxLength`— y **falla ruidosamente** ante cualquier otra,
 * en vez de ignorarla. Ignorar en silencio una palabra desconocida es lo que
 * convierte un verificador en un sello de goma: diría «válido» sobre un sobre
 * que el receptor rechaza.
 *
 * Se eligió esto antes que agregar una dependencia de validación al proyecto
 * productivo para usarla sólo en pruebas. El contrato está fijado en
 * `tests/fixtures/contabilidad-contrato-v1.json`, copiado del commit 6b37257 de
 * `GiselaCampana/don-gines-contabilidad` (sha256
 * 422f4f950477130774459df66ed694baec6b0baaf1e3a89bd8c87e60559c39e3): si allá
 * cambia, acá no cambia solo, y eso es a propósito.
 */

interface Esquema {
  type?: string | string[];
  required?: string[];
  properties?: Record<string, Esquema>;
  items?: Esquema;
  enum?: unknown[];
  anyOf?: Esquema[];
  pattern?: string;
  minLength?: number;
  maxLength?: number;
  minimum?: number;
  maximum?: number;
  default?: unknown;
  $schema?: string;
  $id?: string;
}

const CONTRATO = JSON.parse(
  readFileSync(path.join(process.cwd(), 'tests/fixtures/contabilidad-contrato-v1.json'), 'utf8'),
) as {
  sobre: Esquema;
  eventos: { sistema: string; tipo: string; contrato: string; version: number; contenido: Esquema }[];
};

const PALABRAS_CONOCIDAS = new Set([
  'type',
  'required',
  'properties',
  'items',
  'enum',
  'anyOf',
  'pattern',
  'minLength',
  'maxLength',
  'minimum',
  'maximum',
  'default',
  '$schema',
  '$id',
]);

function tipoDe(valor: unknown): string {
  if (valor === null) return 'null';
  if (Array.isArray(valor)) return 'array';
  if (typeof valor === 'number') return Number.isInteger(valor) ? 'integer' : 'number';
  return typeof valor;
}

function coincideElTipo(esperado: string, valor: unknown): boolean {
  const real = tipoDe(valor);
  if (esperado === 'number') return real === 'number' || real === 'integer';
  if (esperado === 'integer') return real === 'integer';
  return real === esperado;
}

/** Devuelve la lista de problemas. Vacía significa que el sobre valida. */
export function problemasContra(esquema: Esquema, valor: unknown, donde = '$'): string[] {
  const problemas: string[] = [];

  for (const palabra of Object.keys(esquema)) {
    if (!PALABRAS_CONOCIDAS.has(palabra)) {
      problemas.push(
        `${donde}: el contrato usa la palabra de esquema «${palabra}», que este verificador no ` +
          'cubre. Hay que implementarla antes de confiar en el resultado.',
      );
    }
  }

  if (esquema.anyOf) {
    const alternativas = esquema.anyOf.map((e) => problemasContra(e, valor, donde));
    if (alternativas.every((p) => p.length > 0)) {
      problemas.push(`${donde}: no cumple ninguna de las ${alternativas.length} alternativas`);
    }
    return problemas;
  }

  if (esquema.type) {
    const tipos = Array.isArray(esquema.type) ? esquema.type : [esquema.type];
    if (!tipos.some((t) => coincideElTipo(t, valor))) {
      problemas.push(`${donde}: esperaba ${tipos.join('|')} y llegó ${tipoDe(valor)}`);
      return problemas;
    }
  }

  if (esquema.enum && !esquema.enum.includes(valor as never)) {
    problemas.push(`${donde}: «${String(valor)}» no está entre ${esquema.enum.join(', ')}`);
  }
  if (esquema.pattern && typeof valor === 'string' && !new RegExp(esquema.pattern).test(valor)) {
    problemas.push(`${donde}: «${valor}» no cumple el patrón ${esquema.pattern}`);
  }
  if (
    esquema.maxLength !== undefined &&
    typeof valor === 'string' &&
    valor.length > esquema.maxLength
  ) {
    problemas.push(`${donde}: cadena más larga que ${esquema.maxLength}`);
  }

  if (
    esquema.minLength !== undefined &&
    typeof valor === 'string' &&
    valor.length < esquema.minLength
  ) {
    problemas.push(`${donde}: cadena más corta que ${esquema.minLength}`);
  }

  if (esquema.properties && valor && typeof valor === 'object' && !Array.isArray(valor)) {
    const o = valor as Record<string, unknown>;
    for (const exigida of esquema.required ?? []) {
      if (!(exigida in o)) problemas.push(`${donde}: falta la propiedad exigida «${exigida}»`);
    }
    for (const [nombre, sub] of Object.entries(esquema.properties)) {
      if (nombre in o) problemas.push(...problemasContra(sub, o[nombre], `${donde}.${nombre}`));
    }
  }

  if (esquema.items && Array.isArray(valor)) {
    valor.forEach((x, i) => problemas.push(...problemasContra(esquema.items!, x, `${donde}[${i}]`)));
  }

  return problemas;
}

/**
 * Valida el sobre completo, y además su contenido contra el esquema de su tipo.
 *
 * Busca el evento por **contrato y tipo**, no sólo por tipo. No es una
 * precaución abstracta: `CONTROL_CONCILIACION` está tres veces en el catálogo
 * —una por `contabilidad.compras`, `contabilidad.stock` y `contabilidad.ventas`—
 * y buscar sólo por tipo devolvía siempre el primero. Mientras el único
 * publicador era Compras eso acertaba por casualidad; con el de Stock, su
 * control diario se habría validado contra el esquema de Compras, y un
 * verificador que mira el esquema equivocado es peor que no tener verificador.
 */
export function problemasDelSobre(sobre: unknown): string[] {
  const problemas = problemasContra(CONTRATO.sobre, sobre, 'sobre');
  const s = sobre as { tipo?: string; contrato?: string; contenido?: unknown };
  const candidatos = CONTRATO.eventos.filter((e) => e.tipo === s.tipo);
  const evento =
    candidatos.find((e) => e.contrato === s.contrato) ??
    (candidatos.length === 1 ? candidatos[0] : undefined);
  if (!evento) {
    if (candidatos.length > 1) {
      problemas.push(
        `sobre: «${s.tipo}» existe en ${candidatos.length} contratos ` +
          `(${candidatos.map((e) => e.contrato).join(', ')}) y el sobre dice «${s.contrato}», ` +
          'que no es ninguno de ellos. Sin eso no se sabe contra qué esquema validarlo.',
      );
      return problemas;
    }
    problemas.push(`sobre.tipo: «${s.tipo}» no está en el catálogo de eventos del contrato`);
    return problemas;
  }
  problemas.push(...problemasContra(evento.contenido, s.contenido, `contenido(${evento.tipo})`));
  return problemas;
}

export function esquemaDelEvento(tipo: string): Esquema | undefined {
  return CONTRATO.eventos.find((e) => e.tipo === tipo)?.contenido;
}
