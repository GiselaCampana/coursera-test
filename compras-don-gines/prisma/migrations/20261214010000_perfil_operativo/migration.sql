-- El perfil operativo, en la base.
--
-- Por qué hace falta una migración y no alcanza con el código: los permisos de cada rol viven en
-- `roles.permissions`, y la semilla hace `upsert` con `update: {}`, así que **no toca los roles que
-- ya existen**. Sin esto, una base que ya está andando seguiría dándole al Operador `pagos.ver`,
-- `precios.ver` e `reportes.ver`: la pantalla nueva no se los mostraría, pero los permisos
-- seguirían ahí y las páginas económicas lo seguirían dejando entrar si escribe la dirección.
--
-- Qué hace, sobre los roles que ya existen:
--   1. le saca al Operador lo económico;
--   2. le da lo operativo de Stock ERP: ver, preparar y confirmar RECEPCIONES, y nada más. No le da
--      `stockerp.ver` (abre el módulo entero: mermas con su saldo anterior y resultante, recuentos
--      con su saldo esperado, aperturas con lo contado) ni `stockerp.recuento.preparar` (el
--      recuento de hoy le devuelve la diferencia contra el libro al guardar). Con cualquiera de
--      los dos, quien va a contar sabría de antemano qué le tiene que dar, y la auditoría ciega
--      dejaría de ser ciega. Tampoco ajuste, merma, reversión, activación ni configuración;
--   3. crea el rol Cajero, con lo mismo, si todavía no existe.
--
-- Es aditiva en lo que importa: no borra roles, no toca usuarios y no cambia ninguna otra
-- asignación. Quien tenga un rol propio creado desde Configuración → Roles queda como está.

-- 1 y 2. El operador.
UPDATE "roles"
   SET "permissions" = (
         SELECT array_agg(DISTINCT p)
         FROM unnest(
           array_remove(
             array_remove(
               array_remove("permissions", 'pagos.ver'),
               'precios.ver'),
             'reportes.ver')
           || ARRAY['stockerp.recepcion.ver', 'stockerp.recepcion.preparar',
                    'stockerp.recepcion.confirmar']
         ) AS p
       ),
       "updatedAt" = now()
 WHERE "code" = 'OPERADOR';

-- 3. El cajero: mismo trabajo, puesto distinto.
INSERT INTO "roles" ("id", "code", "name", "description", "permissions", "scopeAllBranches", "isSystem", "active", "createdAt", "updatedAt")
SELECT 'rol-cajero-sistema', 'CAJERO', 'Cajero',
       'Carga y revisa comprobantes de su sucursal y controla la mercadería que recibe contra el comprobante. No ve pagos, precios, informes ni existencias.',
       ARRAY['comprobantes.cargar', 'comprobantes.ver', 'comprobantes.validar',
             'stockerp.recepcion.ver', 'stockerp.recepcion.preparar',
             'stockerp.recepcion.confirmar'],
       false, true, true, now(), now()
WHERE NOT EXISTS (SELECT 1 FROM "roles" WHERE "code" = 'CAJERO');
