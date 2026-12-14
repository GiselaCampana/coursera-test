import { redirect } from 'next/navigation';
import { PERMISSIONS, type Permission } from './permissions';
import { hasAnyPermission, type AuthUser } from './session';

/**
 * Los dos perfiles de la aplicación, en un solo lugar.
 *
 * **Operativo** (Operador, Cajero): hace tareas. Fotografía el comprobante, lo
 * revisa, recibe la mercadería y la cuenta, en las sucursales que tiene
 * habilitadas.
 *
 * **Propietarios**: además de todo eso, lo económico y lo administrativo —
 * vencimientos, deuda con proveedores, compras valorizadas, costos, marcajes,
 * precios, rentabilidad, auditorías, configuración—.
 *
 * Por qué vive acá y no suelto en cada pantalla: la diferencia entre los dos
 * perfiles no es cosmética, es qué información ve cada uno. Si cada pantalla
 * decide por su cuenta, alcanza con que una se olvide para que el corte deje de
 * existir, y nadie se entera hasta que un empleado ve la deuda con un
 * proveedor. Con una sola lista, agregar una pantalla económica nueva es
 * agregarla acá.
 *
 * Y es una condición necesaria, no suficiente: cada pantalla sigue exigiendo su
 * permiso en el servidor. Esconder el botón nunca fue la defensa.
 */
export const PERMISOS_ADMINISTRATIVOS: Permission[] = [
  PERMISSIONS.PAGOS_VER,
  PERMISSIONS.PAGOS_CONFIRMAR,
  PERMISSIONS.PAGOS_REPROGRAMAR,
  PERMISSIONS.PRECIOS_VER,
  PERMISSIONS.PRECIOS_GESTIONAR,
  PERMISSIONS.REPORTES_VER,
  PERMISSIONS.PRODUCTOS_GESTIONAR,
  PERMISSIONS.PROVEEDORES_GESTIONAR,
  PERMISSIONS.SUCURSALES_GESTIONAR,
  PERMISSIONS.USUARIOS_GESTIONAR,
  PERMISSIONS.ROLES_GESTIONAR,
  PERMISSIONS.AUDITORIA_VER,
  PERMISSIONS.ALMACENAMIENTO_GESTIONAR,
];

/**
 * ¿Esta persona ve la aplicación como propietaria?
 *
 * Se pregunta por lo que puede hacer, no por el nombre de su rol: un rol nuevo
 * creado desde Configuración → Roles con permisos económicos es, a todos los
 * efectos, un perfil administrativo, y le corresponde el inicio con el tablero.
 */
export function esPerfilAdministrativo(user: AuthUser): boolean {
  return hasAnyPermission(user, PERMISOS_ADMINISTRATIVOS);
}

/**
 * Cierra una pantalla administrativa en el SERVIDOR.
 *
 * Las pantallas del área administrativa —la portada de áreas y el tablero de Compras— no
 * exigían un permiso propio: mostraban u ocultaban enlaces según lo que cada uno tuviera. Eso
 * alcanzaba cuando el único que entraba era un administrador, y dejó de alcanzar: un operador
 * que escribe `/admin` en la barra de direcciones llegaba igual, y `/admin/compras` le consultaba
 * el tablero con los vencimientos y la deuda antes de dibujar nada.
 *
 * Quien no tiene ningún permiso administrativo vuelve a su inicio, que es la pantalla que sí es
 * suya. No se le muestra un error: no se equivocó de contraseña, se equivocó de dirección.
 */
export function exigirPerfilAdministrativo(user: AuthUser): void {
  if (!esPerfilAdministrativo(user)) redirect('/');
}
