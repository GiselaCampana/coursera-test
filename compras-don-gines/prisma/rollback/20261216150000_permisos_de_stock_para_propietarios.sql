-- Volver atrás los permisos de lectura de Stock ERP del rol administrador.
--
-- No toca ninguna tabla ni ningún dato: sólo le saca al rol ADMIN los diez
-- permisos que la migración le dio. Los sensibles no se tocan porque la
-- migración tampoco se los dio.
--
-- Después de esto, quien tenga ese rol deja de ver el módulo Stock ERP. Las
-- existencias, los movimientos y las auditorías siguen donde estaban: lo que
-- se saca es la llave, no lo que hay adentro.

UPDATE "roles"
   SET "permissions" = (
         SELECT COALESCE(array_agg(p), ARRAY[]::text[])
         FROM unnest("permissions") AS p
         WHERE p NOT IN (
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
         )
       ),
       "updatedAt" = now()
 WHERE "code" = 'ADMIN';
