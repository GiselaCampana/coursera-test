import { readFile } from 'node:fs/promises';
import { describe, it, expect, vi } from 'vitest';
import {
  ADMIN_PERMISSIONS,
  CAJERO_PERMISSIONS,
  OPERADOR_PERMISSIONS,
  PERMISOS_OPERATIVOS_DE_STOCK_ERP,
  PERMISSIONS,
} from '@/lib/auth/permissions';
import { PERMISOS_ADMINISTRATIVOS, esPerfilAdministrativo } from '@/lib/auth/perfiles';
import type { AuthUser } from '@/lib/auth/session';

/**
 * **La separación de los dos perfiles.**
 *
 * Lo que se exige acá no es que la pantalla esconda un botón: es que el
 * operador y el cajero **no tengan** los permisos económicos. Las páginas de
 * pagos, precios e informes los exigen en el servidor, así que sin el permiso
 * no entran ni escribiendo la dirección.
 */

function usuarioCon(permisos: string[]): AuthUser {
  return {
    id: 'u1',
    email: 'prueba@dongines.local',
    name: 'Prueba',
    roleId: 'r1',
    roleCode: 'PRUEBA',
    roleName: 'Prueba',
    permissions: permisos,
    scopeAllBranches: false,
    branchId: 'b1',
    branchName: 'Devoto',
    mustChangePassword: false,
  } as AuthUser;
}

const ECONOMICOS = [
  PERMISSIONS.PAGOS_VER,
  PERMISSIONS.PAGOS_CONFIRMAR,
  PERMISSIONS.PAGOS_REPROGRAMAR,
  PERMISSIONS.PRECIOS_VER,
  PERMISSIONS.PRECIOS_GESTIONAR,
  PERMISSIONS.REPORTES_VER,
];

describe('perfil operativo: operador y cajero', () => {
  it('no tienen ningún permiso económico', () => {
    for (const permiso of ECONOMICOS) {
      expect(OPERADOR_PERMISSIONS, `operador con ${permiso}`).not.toContain(permiso);
      expect(CAJERO_PERMISSIONS, `cajero con ${permiso}`).not.toContain(permiso);
    }
  });

  it('no tienen ningún permiso administrativo', () => {
    for (const permiso of PERMISOS_ADMINISTRATIVOS) {
      expect(OPERADOR_PERMISSIONS, `operador con ${permiso}`).not.toContain(permiso);
      expect(CAJERO_PERMISSIONS, `cajero con ${permiso}`).not.toContain(permiso);
    }
  });

  it('sí pueden cargar, revisar y recibir contra el comprobante', () => {
    for (const rol of [OPERADOR_PERMISSIONS, CAJERO_PERMISSIONS]) {
      expect(rol).toContain(PERMISSIONS.COMPROBANTES_CARGAR);
      expect(rol).toContain(PERMISSIONS.COMPROBANTES_VER);
      expect(rol).toContain(PERMISSIONS.COMPROBANTES_VALIDAR);
      expect(rol).toContain(PERMISSIONS.STOCKERP_RECEPCION_VER);
      expect(rol).toContain(PERMISSIONS.STOCKERP_RECEPCION_PREPARAR);
      expect(rol).toContain(PERMISSIONS.STOCKERP_RECEPCION_CONFIRMAR);
    }
  });

  it('NO tienen con qué deducir las existencias teóricas', () => {
    /*
     * La regla que Gisela precisó: el que cuenta no puede saber de antemano qué le tiene que dar.
     *
     * `stockerp.ver` abre el módulo entero, y ahí adentro las mermas vienen con su saldo anterior
     * y resultante, los recuentos con su saldo esperado y las aperturas con lo contado.
     * `stockerp.recuento.preparar` es peor todavía: el recuento de hoy le devuelve la diferencia
     * contra el libro apenas guarda la cantidad. Hasta que el recuento sea ciego de verdad,
     * ninguno de los dos es del perfil operativo.
     *
     * `stockerp.recepcion.ver` sí, y no se contradice: recibir se controla contra el papel del
     * proveedor, que dice cuánto tenía que llegar. Eso no revela ninguna existencia.
     */
    for (const rol of [OPERADOR_PERMISSIONS, CAJERO_PERMISSIONS]) {
      expect(rol, 'stockerp.ver deja ver mermas y recuentos con sus saldos').not.toContain(
        PERMISSIONS.STOCKERP_VER,
      );
      expect(rol, 'el recuento de hoy devuelve la diferencia: no es ciego').not.toContain(
        PERMISSIONS.STOCKERP_RECUENTO_PREPARAR,
      );
      expect(rol).not.toContain(PERMISSIONS.STOCKERP_MOVIMIENTOS_VER);
      expect(rol).not.toContain(PERMISSIONS.STOCKERP_AUDITORIA_VER);
      expect(rol).not.toContain(PERMISSIONS.STOCKERP_INTEGRIDAD_VER);

      /*
       * Y tampoco los dos de la resolución. Son por donde se filtrarían los
       * mismos números por otra puerta: la pantalla de diferencias muestra el
       * saldo del libro de cada artículo, y la de tolerancias dice cuánto se
       * tolera, que es la mitad del dato que el que cuenta no tiene que tener.
       */
      expect(rol, 'resolver muestra el saldo del libro de cada línea').not.toContain(
        PERMISSIONS.STOCKERP_RECUENTO_RESOLVER,
      );
      expect(rol, 'quien fija su propia tolerancia puede tapar un faltante').not.toContain(
        PERMISSIONS.STOCKERP_TOLERANCIA_CONFIGURAR,
      );
      /*
       * Y el de programar, que es el más directo de todos: quien lea un
       * programa sabe cuándo le va a tocar. Toda la programación está hecha
       * para que eso no se pueda deducir —la hora se sortea, el día de un
       * semanal cambia cada semana, la elección aleatoria se siembra—, y
       * dejarlo leer la configuración tiraría todo eso abajo de una.
       */
      expect(rol, 'quien lee un programa sabe cuándo le va a tocar').not.toContain(
        PERMISSIONS.STOCKERP_AUDITORIA_PROGRAMAR,
      );
    }
  });

  it('NO pueden reinterpretar el libro: ni ajuste, ni merma, ni reversión, ni activación', () => {
    const prohibidos = [
      PERMISSIONS.STOCKERP_AJUSTE,
      PERMISSIONS.STOCKERP_MERMA,
      PERMISSIONS.STOCKERP_REVERSAR,
      PERMISSIONS.STOCKERP_ACTIVACION_HABILITAR,
      PERMISSIONS.STOCKERP_UNIDADES_CONFIGURAR,
      PERMISSIONS.STOCKERP_MODULO_CONFIGURAR,
      PERMISSIONS.STOCKERP_EXCEPCION_HISTORICA,
    ];
    for (const permiso of prohibidos) {
      expect(OPERADOR_PERMISSIONS, `operador con ${permiso}`).not.toContain(permiso);
      expect(CAJERO_PERMISSIONS, `cajero con ${permiso}`).not.toContain(permiso);
      expect(PERMISOS_OPERATIVOS_DE_STOCK_ERP).not.toContain(permiso);
    }
  });

  it('el inicio que les toca es el operativo, y el de los propietarios no', () => {
    expect(esPerfilAdministrativo(usuarioCon(OPERADOR_PERMISSIONS))).toBe(false);
    expect(esPerfilAdministrativo(usuarioCon(CAJERO_PERMISSIONS))).toBe(false);
    expect(esPerfilAdministrativo(usuarioCon(ADMIN_PERMISSIONS))).toBe(true);
  });

  it('la semilla no crea ningún rol con permisos económicos atado a una sucursal', async () => {
    /*
     * El rol económico por sucursal que usan las pruebas de alcance es **sintético**: vive en el
     * ayudante de pruebas y se llama PRUEBAS_ECONOMICO_SUCURSAL para que nadie lo confunda. Esta
     * prueba existe para que no se cuele a la semilla de la mano de un copiar y pegar: lo que se
     * siembra son Administrador, Operador, Cajero y Supervisor, y los dos operativos no ven nada
     * económico.
     */
    const semilla = await readFile(new URL('../../prisma/seed.ts', import.meta.url), 'utf8');
    expect(semilla).not.toContain('PRUEBAS_ECONOMICO_SUCURSAL');
    expect(semilla).not.toContain('ENCARGADO');
  });

  it('un rol nuevo con un solo permiso económico ya es administrativo', () => {
    /*
     * Importa porque los roles se crean desde la aplicación. Si la decisión
     * mirara el código del rol en vez de lo que puede hacer, un rol propio con
     * «precios.ver» vería el inicio operativo y creeríamos que no ve nada
     * económico, cuando sí puede abrir la pantalla de precios.
     */
    expect(esPerfilAdministrativo(usuarioCon([PERMISSIONS.PRECIOS_VER]))).toBe(true);
    expect(esPerfilAdministrativo(usuarioCon([PERMISSIONS.PAGOS_VER]))).toBe(true);
    expect(esPerfilAdministrativo(usuarioCon([PERMISSIONS.REPORTES_VER]))).toBe(true);
  });
});

/**
 * **El área administrativa se cierra en el servidor, no en el menú.**
 *
 * Probando las capturas apareció el agujero: el ítem «Admin» no estaba en la navegación del
 * perfil operativo, pero escribir `/admin` en la barra de direcciones llevaba igual a la portada
 * de áreas, y `/admin/compras` le consultaba el tablero —vencimientos y deuda con proveedores—
 * antes de dibujar nada. Ocultar el botón no era la defensa, y acá quedan las dos cosas que lo
 * impiden: la función que cierra, y que cada pantalla del área la llame.
 */
describe('el área administrativa se cierra en el servidor', () => {
  it('exigirPerfilAdministrativo manda al inicio a los perfiles operativos', async () => {
    vi.resetModules();
    const redirecciones: string[] = [];
    vi.doMock('next/navigation', () => ({
      redirect: (destino: string) => {
        redirecciones.push(destino);
        throw new Error('NEXT_REDIRECT');
      },
    }));
    const { exigirPerfilAdministrativo } = await import('@/lib/auth/perfiles');

    expect(() => exigirPerfilAdministrativo(usuarioCon(OPERADOR_PERMISSIONS))).toThrow(
      'NEXT_REDIRECT',
    );
    expect(() => exigirPerfilAdministrativo(usuarioCon(CAJERO_PERMISSIONS))).toThrow(
      'NEXT_REDIRECT',
    );
    expect(redirecciones).toEqual(['/', '/']);

    /* Y a quien sí es administrativo no lo toca. */
    expect(() => exigirPerfilAdministrativo(usuarioCon(ADMIN_PERMISSIONS))).not.toThrow();
    expect(redirecciones).toHaveLength(2);

    vi.doUnmock('next/navigation');
    vi.resetModules();
  });

  it('todas las pantallas bajo /admin llaman a la función que cierra', async () => {
    /*
     * Es una prueba sobre el código fuente y no sobre el comportamiento, a propósito: lo que
     * falla acá es agregar una pantalla administrativa nueva y olvidarse del portero. Ese olvido
     * no rompe ninguna prueba de comportamiento —la pantalla anda perfecto— y es justo el error
     * que ya cometimos una vez.
     */
    const { readdir } = await import('node:fs/promises');
    const raiz = new URL('../../src/app/(app)/admin/', import.meta.url);

    /*
     * El recorrido se hace a mano y no con `glob` de `node:fs/promises`: esa función existe en
     * Node 22, que es el que corre acá, y NO en el Node 20 del CI. La prueba pasaba en mi máquina
     * y rompía el CI, que es la peor forma de fallar.
     */
    async function pantallasDe(carpeta: URL, prefijo = ''): Promise<string[]> {
      const encontradas: string[] = [];
      for (const entrada of await readdir(carpeta, { withFileTypes: true })) {
        if (entrada.isDirectory()) {
          encontradas.push(
            ...(await pantallasDe(new URL(`${entrada.name}/`, carpeta), `${prefijo}${entrada.name}/`)),
          );
        } else if (entrada.name === 'page.tsx') {
          encontradas.push(`${prefijo}${entrada.name}`);
        }
      }
      return encontradas;
    }

    const pantallas = await pantallasDe(raiz);

    expect(pantallas.length, 'si no encuentra ninguna pantalla, la prueba no está probando nada')
      .toBeGreaterThan(0);

    for (const pantalla of pantallas) {
      const texto = await readFile(new URL(pantalla, raiz), 'utf8');
      expect(texto, `${pantalla} no cierra el acceso al perfil operativo`).toContain(
        'exigirPerfilAdministrativo(user)',
      );
    }
  });
});
