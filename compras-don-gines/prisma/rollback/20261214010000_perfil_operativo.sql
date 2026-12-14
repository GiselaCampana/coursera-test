-- Volver atrás el perfil operativo.
--
-- Deja el rol Operador como estaba antes de la migración —con pagos, precios e informes, y sin lo
-- operativo de Stock ERP— y borra el rol Cajero **sólo si todavía no tiene ningún usuario**.
--
-- Por qué esa condición y no un DELETE a secas: si alguien ya le asignó el Cajero a una persona,
-- borrarlo la dejaría sin rol y sin poder entrar. Volver atrás no puede romper más que lo que
-- arregla. Si quedó con usuarios, el guion lo dice y no lo toca; sacarlo es una decisión que se
-- toma a mano, después de moverles el rol.
--
-- No toca ningún usuario, ningún otro rol ni ninguna otra tabla.

-- 1. El operador, como estaba.
UPDATE "roles"
   SET "permissions" = (
         SELECT array_agg(DISTINCT p)
         FROM unnest(
           array_remove(
             array_remove(
               array_remove("permissions", 'stockerp.recepcion.ver'),
               'stockerp.recepcion.preparar'),
             'stockerp.recepcion.confirmar')
           || ARRAY['pagos.ver', 'precios.ver', 'reportes.ver']
         ) AS p
       ),
       "updatedAt" = now()
 WHERE "code" = 'OPERADOR';

-- 2. El cajero, sólo si nadie lo tiene puesto.
DO $$
DECLARE
  cuantos integer;
BEGIN
  SELECT count(*) INTO cuantos
    FROM "users" u JOIN "roles" r ON r."id" = u."roleId"
   WHERE r."code" = 'CAJERO';

  IF cuantos = 0 THEN
    DELETE FROM "roles" WHERE "code" = 'CAJERO';
    RAISE NOTICE 'Rol CAJERO borrado: no tenía usuarios.';
  ELSE
    RAISE NOTICE 'Rol CAJERO conservado: lo tienen % usuario(s). Moveles el rol antes de borrarlo.', cuantos;
  END IF;
END $$;
