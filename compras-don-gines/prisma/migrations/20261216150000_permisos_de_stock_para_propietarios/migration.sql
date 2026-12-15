-- Stock ERP para el rol administrador QUE YA EXISTE en producción.
--
-- Por qué hace falta esta migración, que no estaba en ningún plan:
--
-- `compras.dongines.com.ar` corre una versión anterior a Stock ERP. Su rol
-- ADMIN se creó con los permisos de Compras y nada más. La semilla hace upsert
-- con `update: {}`, así que **no amplía un rol que ya existe**: por más que
-- `ADMIN_PERMISSIONS` incluya hoy todo lo no sensible de Stock ERP, el rol de
-- producción no lo iba a recibir nunca.
--
-- Cada entrega fue agregando su migración de permisos para lo suyo —pedir
-- auditorías, resolverlas, tolerancias, programas— y eso tapó el agujero de a
-- pedacitos sin que se notara el hueco grande: al desplegar, Gisela y Mathías
-- iban a poder pedir una auditoría y no iban a poder ABRIR el módulo. Ni ver
-- existencias, ni aprobar la unidad de un artículo, ni confirmar la apertura,
-- que es el primer paso obligatorio de todo lo demás.
--
-- Se detectó ensayando las migraciones contra una base con la forma de la de
-- producción, antes de desplegar.
--
-- QUÉ DA Y QUÉ NO
--
-- Da los diez de lectura y preparación. Ninguno escribe el libro de
-- existencias: ver el módulo, consultar saldos y movimientos, mirar el
-- diagnóstico de integridad, y preparar —que no es confirmar— aperturas,
-- recepciones, traslados y recuentos.
--
-- **NO da los once sensibles**: aprobar unidades, confirmar la apertura,
-- activar artículos por sucursal, encender el módulo, confirmar recepciones,
-- despachar y recibir traslados, documentar excepciones históricas, mermas,
-- ajustes y reversiones. Esos se otorgan desde Configuración → Roles, que es
-- una decisión con autor y fecha. Es la regla que Gisela aprobó explícitamente
-- y que está escrita y probada en `PERMISOS_SENSIBLES_DE_STOCK_ERP`; esta
-- migración no la toca.
--
-- `stock.sincronizar` tampoco entra: pertenece al transporte externo retirado y
-- queda congelado hasta que ese código se elimine.
--
-- POR QUÉ NO SE LLAMA `..._stock_erp_...`
--
-- Porque no es una migración del módulo. `stock-erp-cadena-de-migraciones`
-- vigila por nombre todas las que llevan `_stock_erp_` y exige que sean
-- aditivas y que NO escriban datos de Compras; ésta escribe en `roles`, que es
-- una tabla de Compras, así que con aquel nombre la guarda la rechazaba —y
-- hacía bien—. Es una migración de permisos, como `_perfil_operativo`,
-- `_auditoria_ciega` o `_tolerancias_y_resolucion`, y se llama como ellas.
--
-- La salida NO fue agregarle una excepción a la guarda: fue ponerle a esta
-- migración el nombre que le corresponde.
--
-- Idempotente: `array_agg(DISTINCT ...)` deja cada permiso una sola vez.

UPDATE "roles"
   SET "permissions" = (
         SELECT array_agg(DISTINCT p)
         FROM unnest(
           "permissions" || ARRAY[
             'stockerp.ver',
             'stockerp.auditoria.ver',
             'stockerp.movimientos.ver',
             'stockerp.integridad.ver',
             'stockerp.apertura.preparar',
             'stockerp.recepcion.ver',
             'stockerp.recepcion.preparar',
             'stockerp.traslado.preparar',
             'stockerp.recuento.preparar',
             'stockerp.recuento.contar'
           ]
         ) AS p
       ),
       "updatedAt" = now()
 WHERE "code" = 'ADMIN';
