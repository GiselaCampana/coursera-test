-- Volver atrás los dos permisos de unidades y activación del rol administrador.
--
-- Se los saca al rol ADMIN y a nadie más. No toca ninguna tabla ni ningún dato
-- del libro: las unidades ya aprobadas siguen aprobadas y los artículos
-- activados siguen activados. Lo que se saca es la llave, no lo que se hizo
-- con ella —y lo que se hizo queda en la auditoría, con autor y fecha—.
--
-- Cuándo usarlo: si aparece un administrador más que no deba poder aprobar
-- unidades ni decidir qué maneja cada sucursal. En ese caso lo que corresponde
-- después es un rol aparte para los propietarios, con los permisos de Compras
-- copiados más los de Stock, porque un usuario tiene un solo rol.

UPDATE "roles"
   SET "permissions" = (
         SELECT COALESCE(array_agg(p), ARRAY[]::text[])
         FROM unnest("permissions") AS p
         WHERE p NOT IN (
           'stockerp.unidades.configurar',
           'stockerp.activacion.habilitar'
         )
       ),
       "updatedAt" = now()
 WHERE "code" = 'ADMIN';
