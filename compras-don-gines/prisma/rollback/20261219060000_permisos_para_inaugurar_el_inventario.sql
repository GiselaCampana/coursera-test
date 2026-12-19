-- Volver atrás los permisos de encender el módulo y confirmar aperturas.
--
-- Se los saca al rol ADMIN y a nadie más. No toca ningún dato: las aperturas
-- ya confirmadas siguen confirmadas —el libro es inmutable— y los
-- interruptores quedan como estén. Lo que se saca es la llave.
--
-- OJO con el orden si hace falta usarlo: si los interruptores quedaron
-- ENCENDIDOS, sacarle este permiso al único rol que puede apagarlos deja el
-- módulo escribiendo sin que nadie pueda frenarlo desde la aplicación. Apagá
-- primero lo que tenga que estar apagado, en Stock ERP → Interruptores, y
-- recién después corré esto.

UPDATE "roles"
   SET "permissions" = (
         SELECT COALESCE(array_agg(p), ARRAY[]::text[])
         FROM unnest("permissions") AS p
         WHERE p NOT IN (
           'stockerp.modulo.configurar',
           'stockerp.apertura.confirmar'
         )
       ),
       "updatedAt" = now()
 WHERE "code" = 'ADMIN';
