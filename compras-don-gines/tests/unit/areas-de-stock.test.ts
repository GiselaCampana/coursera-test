import { readdir, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, it, expect } from 'vitest';
import {
  AREAS_DE_STOCK,
  GRUPOS_DE_STOCK,
  PERMISOS_QUE_ABREN_STOCK,
} from '@/lib/domain/areas-de-stock';
import {
  ADMIN_PERMISSIONS,
  OPERADOR_PERMISSIONS,
  PERMISSIONS,
  PERMISOS_SENSIBLES_DE_STOCK_ERP,
} from '@/lib/auth/permissions';

/**
 * **El índice de Stock ERP: que esté completo y que no mienta.**
 *
 * De dónde sale esta prueba: el módulo se desplegó con quince pantallas y
 * ninguna puerta. `/stock-erp` daba 404, la tarjeta de la portada de áreas no
 * era un enlace, y a seis pantallas —las de la auditoría ciega— no se llegaba
 * desde ningún lado salvo escribiendo la dirección. Nadie lo había roto: la
 * navegación se había escrito a mano, pantalla por pantalla, y las últimas que
 * se construyeron quedaron fuera de las listas que ya existían.
 *
 * Por eso las dos pruebas que importan acá no son sobre el dibujo:
 *
 * 1. **Ninguna pantalla queda afuera del índice.** Se recorre el disco, no la
 *    lista: una pantalla nueva que nadie agregó hace fallar esto, que es
 *    exactamente lo que no pasó la vez anterior.
 * 2. **Ningún enlace ofrece una puerta cerrada.** El permiso con el que el
 *    índice muestra cada área tiene que ser el mismo que esa pantalla exige en
 *    el servidor; si no, el enlace aparece y el destino lo rechaza, que es la
 *    peor de las dos fallas posibles porque parece una rotura.
 */

const RAIZ = join(process.cwd(), 'src', 'app', '(app)', 'stock-erp');

/** De `'stockerp.ver'` al nombre con el que se escribe en el código. */
const NOMBRE_DEL_PERMISO = new Map(
  Object.entries(PERMISSIONS).map(([nombre, valor]) => [valor as string, nombre]),
);

async function existe(ruta: string): Promise<boolean> {
  try {
    await stat(ruta);
    return true;
  } catch {
    return false;
  }
}

function puedeAbrir(permisos: string[], area: { permisos: readonly string[] }): boolean {
  return area.permisos.some((p) => permisos.includes(p));
}

describe('las áreas de Stock ERP', () => {
  it('1. cada área de la lista tiene su pantalla en el disco', async () => {
    for (const area of AREAS_DE_STOCK) {
      const archivo = join(process.cwd(), 'src', 'app', '(app)', `${area.ruta}`, 'page.tsx');
      expect(await existe(archivo), `${area.ruta} no tiene page.tsx`).toBe(true);
    }
  });

  it('2. ninguna pantalla del módulo queda fuera del índice', async () => {
    const entradas = await readdir(RAIZ, { withFileTypes: true });
    const enDisco: string[] = [];
    for (const e of entradas) {
      /* Las carpetas con corchetes son el detalle de una pantalla, no un área. */
      if (!e.isDirectory() || e.name.startsWith('[')) continue;
      if (await existe(join(RAIZ, e.name, 'page.tsx'))) enDisco.push(`/stock-erp/${e.name}`);
    }

    const enElIndice = new Set(AREAS_DE_STOCK.map((a) => a.ruta));
    const sinEnlazar = enDisco.filter((r) => !enElIndice.has(r));

    expect(
      sinEnlazar,
      'pantallas publicadas a las que no se llega desde el índice: agregalas a AREAS_DE_STOCK',
    ).toEqual([]);
    /* Y el índice mismo existe: sin él, la tarjeta de la portada sería un 404. */
    expect(await existe(join(RAIZ, 'page.tsx'))).toBe(true);
  });

  it('3. el permiso con el que se muestra cada área es el que esa pantalla exige', async () => {
    for (const area of AREAS_DE_STOCK) {
      const fuente = await readFile(
        join(process.cwd(), 'src', 'app', '(app)', `${area.ruta}`, 'page.tsx'),
        'utf8',
      );
      const nombres = area.permisos.map((p) => `PERMISSIONS.${NOMBRE_DEL_PERMISO.get(p)}`);
      expect(
        nombres.some((n) => fuente.includes(n)),
        `${area.ruta} no nombra ninguno de ${nombres.join(', ')}`,
      ).toBe(true);
    }
  });

  it('4. al operador le ofrece recibir y contar, y nada más', () => {
    const suyas = AREAS_DE_STOCK.filter((a) => puedeAbrir(OPERADOR_PERMISSIONS, a)).map(
      (a) => a.ruta,
    );
    expect(suyas.sort()).toEqual(['/stock-erp/auditorias', '/stock-erp/recepciones']);
  });

  it('5. al administrador no le ofrece lo sensible, que no hereda por ser administrador', () => {
    const suyas = AREAS_DE_STOCK.filter((a) => puedeAbrir(ADMIN_PERMISSIONS, a)).map((a) => a.ruta);

    /*
     * Las dos pantallas que SÓLO se abren con un permiso sensible: configurar
     * unidades y los interruptores del módulo. El rol administrador de fábrica
     * no trae ninguno de los dos, así que no las ve.
     *
     * La cuenta se deriva de la lista y no se escribe a mano: cuando se agregó
     * la de interruptores, un «catorce de quince» escrito a mano falló por el
     * motivo equivocado —parecía un permiso de más y era una pantalla nueva—.
     */
    const soloConSensible = AREAS_DE_STOCK.filter((a) =>
      a.permisos.every((p) => PERMISOS_SENSIBLES_DE_STOCK_ERP.includes(p)),
    ).map((a) => a.ruta);

    expect(soloConSensible.sort()).toEqual(
      ['/stock-erp/interruptores', '/stock-erp/unidades'].sort(),
    );
    for (const ruta of soloConSensible) expect(suyas).not.toContain(ruta);
    expect(suyas.length).toBe(AREAS_DE_STOCK.length - soloConSensible.length);

    const sensiblesQueAbren = PERMISOS_QUE_ABREN_STOCK.filter((p) =>
      PERMISOS_SENSIBLES_DE_STOCK_ERP.includes(p),
    ).sort();
    expect(sensiblesQueAbren).toEqual(
      [PERMISSIONS.STOCKERP_UNIDADES_CONFIGURAR, PERMISSIONS.STOCKERP_MODULO_CONFIGURAR].sort(),
    );
  });

  it('6. todos los permisos del índice son de Stock ERP y todos los grupos se usan', () => {
    for (const p of PERMISOS_QUE_ABREN_STOCK) {
      expect(p.startsWith('stockerp.'), `${p} no es de Stock ERP`).toBe(true);
    }
    for (const grupo of GRUPOS_DE_STOCK) {
      expect(
        AREAS_DE_STOCK.some((a) => a.grupo === grupo),
        `el grupo «${grupo}» quedó vacío`,
      ).toBe(true);
    }
    /* Ninguna ruta repetida: dos tarjetas al mismo lado es una lista mal copiada. */
    expect(new Set(AREAS_DE_STOCK.map((a) => a.ruta)).size).toBe(AREAS_DE_STOCK.length);
  });
});
