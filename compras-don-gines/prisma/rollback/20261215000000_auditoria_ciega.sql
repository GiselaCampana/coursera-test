-- Volver atrás la auditoría ciega.
--
-- Borra las dos tablas nuevas y la columna de observaciones, y les saca a los
-- roles los dos permisos que la migración les dio. No toca ningún saldo, ningún
-- movimiento del libro ni ninguna línea de recuento que no sea de una auditoría.
--
-- Se pierde lo que se haya contado en auditorías: es lo que significa volver
-- atrás esta entrega. Las líneas de recuento que esas auditorías hayan creado
-- en `stock_count_line` NO se borran acá a propósito: pueden tener un ajuste
-- confirmado colgando, y eso es historia del libro.

-- 1. Los permisos, como estaban.
UPDATE "roles"
   SET "permissions" = array_remove("permissions", 'stockerp.recuento.solicitar'),
       "updatedAt" = now()
 WHERE "code" = 'ADMIN';

UPDATE "roles"
   SET "permissions" = array_remove("permissions", 'stockerp.recuento.contar'),
       "updatedAt" = now()
 WHERE "code" IN ('OPERADOR', 'CAJERO');

-- 2. Las tablas y la columna.
DROP TABLE IF EXISTS "stock_audit_request_item";
DROP TABLE IF EXISTS "stock_audit_request";
ALTER TABLE "stock_count_line" DROP COLUMN IF EXISTS "observations";
DROP TYPE IF EXISTS "StockAuditRequestStatus";
DROP TYPE IF EXISTS "StockAuditScope";
