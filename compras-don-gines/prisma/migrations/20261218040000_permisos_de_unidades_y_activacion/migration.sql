-- Los dos primeros permisos sensibles de Stock ERP, al rol administrador.
--
-- QUÉ DA
--
--   · `stockerp.unidades.configurar` — aprobar en qué unidad se cuenta cada
--     artículo y sus presentaciones de compra.
--   · `stockerp.activacion.habilitar` — decidir qué artículos maneja cada
--     sucursal.
--
-- Son los dos primeros pasos del módulo y los únicos de los once sensibles que
-- NO escriben el libro de existencias: aprobar una unidad fija qué significa
-- «uno» para un artículo, y activar artículos dice qué se va a contar. Ninguno
-- suma ni resta un kilo. Sin ellos, todo lo demás está bloqueado: un artículo
-- sin unidad aprobada no se puede contar ni recibir, y una apertura no se puede
-- preparar sin decidir qué maneja la sucursal.
--
-- POR QUÉ ESTO NO CONTRADICE LA REGLA DE LOS SENSIBLES
--
-- La regla dice que una capacidad así se otorga a una persona POR UNA DECISIÓN
-- CON AUTOR Y FECHA, no que se otorgue siempre desde una pantalla. Esta es esa
-- decisión: Gisela la tomó el 18/12/2026, sabiendo que en producción el rol
-- Administrador son ella y Mathías, y sabiendo que un usuario tiene un solo rol
-- —así que un rol aparte con dos permisos los habría dejado sin Compras—.
--
-- Los otros NUEVE sensibles siguen sin otorgarse, y esta migración no los
-- toca: confirmar la apertura, encender el módulo, confirmar recepciones,
-- despachar y recibir traslados, excepciones históricas, mermas, ajustes y
-- reversiones. Esos entran cuando ella los decida, uno por uno.
--
-- Tampoco toca `ADMIN_PERMISSIONS` en el código: `PERMISOS_SENSIBLES_DE_STOCK_ERP`
-- sigue conteniendo los once, así que un rol NUEVO sigue naciendo sin ellos.
-- Lo que se amplía es la fila que ya existe en producción, que es lo que la
-- semilla nunca amplía (`update: {}`).
--
-- POR QUÉ NO SE LLAMA `..._stock_erp_...`
--
-- Porque escribe en `roles`, que es una tabla de Compras, y la guarda
-- `stock-erp-cadena-de-migraciones` exige que las del módulo no escriban datos
-- de Compras. Es una migración de permisos y se llama como las otras de
-- permisos.
--
-- Idempotente: `array_agg(DISTINCT ...)` deja cada permiso una sola vez.
--
-- Para volver atrás: `prisma/rollback/20261218040000_permisos_de_unidades_y_activacion.sql`.

UPDATE "roles"
   SET "permissions" = (
         SELECT array_agg(DISTINCT p)
         FROM unnest(
           "permissions" || ARRAY[
             'stockerp.unidades.configurar',
             'stockerp.activacion.habilitar'
           ]
         ) AS p
       ),
       "updatedAt" = now()
 WHERE "code" = 'ADMIN';
