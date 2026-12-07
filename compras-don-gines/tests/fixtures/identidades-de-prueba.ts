/**
 * Identidades de proveedor para los entornos hospedados, en dos versiones.
 *
 * Por omisión devuelve las de siempre, que son las que hacen falta para la
 * prueba de aceptación del lector: el analizador ubica al proveedor por el CUIT
 * impreso, así que para que reconozca una factura tiene que estar dado de alta
 * con ese CUIT. Nada cambia para quien corre los tests ni para el entorno de
 * lectura en Safari.
 *
 * Con `SEMBRAR_IDENTIDADES_SINTETICAS=1` devuelve identidades inventadas, con
 * CUIT de dígito verificador **inválido a propósito**, de modo que no puedan
 * coincidir con ninguna empresa existente.
 *
 * ¿Por qué hace falta la segunda versión? Porque el servicio de homologación le
 * manda eventos a Contabilidad, y ahí la regla es que sólo entran datos
 * sintéticos marcados como prueba. De los tres proveedores del sembrado, dos
 * llevan un CUIT con el dígito verificador correcto —`30-71780890-4` y
 * `30-71951960-8`—, o sea estructuralmente válido, no inventado; y uno de ellos
 * está ahí, dice el comentario que lo acompaña, justamente «para que la lectura
 * reconozca la foto real». En una base de prueba que sólo abre su dueña eso es
 * un costo acotado. Viajando a otro sistema, ya no lo es.
 *
 * El efecto buscado de encender la variable es que el lector **no** reconozca
 * una factura real. En homologación eso es lo correcto, y para la prueba de
 * lectura está el otro entorno.
 *
 * Los CUIT de abajo se verifican en `tests/unit/identidades-de-prueba.test.ts`:
 * si alguien cambia uno por otro que resulte estructuralmente válido, ese test
 * falla. Es la única forma de que la garantía no dependa de recordarla.
 */

export interface IdentidadDeProveedor {
  tradeName: string;
  legalName: string;
  cuit: string;
}

/** Las tres claves de proveedor que usan los sembrados. */
export type ClaveDeProveedor = 'uno' | 'dos' | 'ezra';

const DE_SIEMPRE: Record<ClaveDeProveedor, IdentidadDeProveedor> = {
  uno: { tradeName: 'Los Calvos', legalName: 'Los Calvos S.A.', cuit: '30-61234567-9' },
  dos: {
    tradeName: 'Distribución Errecalde',
    legalName: 'Distribución Errecalde S.A.',
    cuit: '30-71780890-4',
  },
  ezra: {
    tradeName: 'Distribuidora Ezra',
    legalName: 'Cooperativa de Trabajo Ezra Alimentos',
    cuit: '30-71951960-8',
  },
};

/** Inventadas, y con el dígito verificador mal a propósito. */
export const SINTETICAS: Record<ClaveDeProveedor, IdentidadDeProveedor> = {
  uno: {
    tradeName: 'Proveedor de Prueba Uno',
    legalName: 'Proveedor de Prueba Uno S.A.',
    cuit: '30-00000001-0',
  },
  dos: {
    tradeName: 'Proveedor de Prueba Dos',
    legalName: 'Proveedor de Prueba Dos S.A.',
    cuit: '30-00000002-0',
  },
  ezra: {
    tradeName: 'Proveedor de Prueba Tres',
    legalName: 'Proveedor de Prueba Tres S.A.',
    cuit: '30-00000003-0',
  },
};

export function seUsanIdentidadesSinteticas(): boolean {
  return (process.env.SEMBRAR_IDENTIDADES_SINTETICAS ?? '').trim() === '1';
}

export function identidadDeProveedor(clave: ClaveDeProveedor): IdentidadDeProveedor {
  return seUsanIdentidadesSinteticas() ? SINTETICAS[clave] : DE_SIEMPRE[clave];
}

/**
 * El dígito verificador que le corresponde a un CUIT, para poder afirmar que
 * los sintéticos NO lo tienen.
 *
 * Es el algoritmo de siempre: pesos 5,4,3,2,7,6,5,4,3,2 sobre los diez primeros
 * dígitos, y 11 menos el resto de dividir la suma por 11.
 */
export function digitoVerificadorDeCuit(cuit: string): number | null {
  const d = cuit.replace(/\D/g, '');
  if (d.length !== 11) return null;
  const pesos = [5, 4, 3, 2, 7, 6, 5, 4, 3, 2];
  const suma = pesos.reduce((acc, p, i) => acc + p * Number(d[i]), 0);
  const r = 11 - (suma % 11);
  return r === 11 ? 0 : r === 10 ? 9 : r;
}

export function cuitEsEstructuralmenteValido(cuit: string): boolean {
  const d = cuit.replace(/\D/g, '');
  const esperado = digitoVerificadorDeCuit(cuit);
  return esperado !== null && esperado === Number(d[10]);
}
