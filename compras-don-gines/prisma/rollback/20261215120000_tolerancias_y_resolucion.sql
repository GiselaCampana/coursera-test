-- Volver atrás las tolerancias y la resolución de auditorías.
--
-- Borra las dos tablas nuevas y la columna `closedAt`, y le saca al rol
-- administrador los dos permisos que la migración le dio. **No toca ningún
-- saldo ni ningún movimiento del libro.**
--
-- Lo que se pierde: las tolerancias configuradas y el registro de qué se
-- decidió sobre cada diferencia. Lo que NO se pierde, y por eso no se toca
-- acá: los ajustes que esas decisiones hayan confirmado ya están asentados en
-- `stock_ledger` con su operación y su línea de recuento, y eso es historia del
-- libro de existencias. Volver atrás esta entrega deja de poder explicar por
-- qué se aprobó cada ajuste, pero no deshace el ajuste: deshacerlo es una
-- reversión, que tiene su propio circuito y su propio permiso.
--
-- Queda constancia de todo en la auditoría del sistema igual: cada tolerancia
-- fijada y cada diferencia resuelta escribió su entrada en `audit_log`, y esta
-- vuelta atrás no borra el `audit_log`.

-- 1. Los permisos, como estaban.
UPDATE "roles"
   SET "permissions" = array_remove(
         array_remove("permissions", 'stockerp.tolerancia.configurar'),
         'stockerp.recuento.resolver'
       ),
       "updatedAt" = now()
 WHERE "code" = 'ADMIN';

-- 2. Las tablas, la columna y los tipos.
DROP TABLE IF EXISTS "stock_audit_resolution";
DROP TABLE IF EXISTS "stock_tolerance";
ALTER TABLE "stock_audit_request" DROP COLUMN IF EXISTS "closedAt";
DROP TYPE IF EXISTS "StockAuditDecision";
DROP TYPE IF EXISTS "StockAuditClassification";
DROP TYPE IF EXISTS "StockToleranceScope";

-- 3. La limpieza de las bases de pruebas, sin las tablas que ya no existen.
--
-- Hay que rehacerla: si la función siguiera nombrando `stock_tolerance` en su
-- TRUNCATE, toda prueba de integración fallaría con «relation does not exist».
-- Esto queda igual a como lo dejó la migración de la auditoría ciega.
CREATE OR REPLACE FUNCTION stock_erp_reset_para_pruebas() RETURNS void AS $$
BEGIN
  IF current_database() !~ '(^|[_-])(e2e|test|demo)([_-]|$)' THEN
    RAISE EXCEPTION
      'Esto borra el libro de stock y sólo corre contra una base de pruebas: '
      'el nombre tiene que contener "e2e", "test" o "demo". Base vista: %',
      current_database();
  END IF;

  ALTER TABLE "stock_ledger" DISABLE TRIGGER "stock_ledger_sin_truncate";
  ALTER TABLE "stock_ledger" DISABLE TRIGGER "stock_ledger_sin_delete";
  ALTER TABLE "stock_operation" DISABLE TRIGGER "stock_operation_inmutable";
  ALTER TABLE "stock_receipt" DISABLE TRIGGER "stock_recepcion_inmutable";
  ALTER TABLE "stock_transfer_line" DISABLE TRIGGER "stock_traslado_renglon_inmutable";
  ALTER TABLE "stock_transfer" DISABLE TRIGGER "stock_traslado_transicion";
  ALTER TABLE "stock_waste" DISABLE TRIGGER "stock_merma_inmutable";
  ALTER TABLE "stock_count_line" DISABLE TRIGGER "stock_recuento_inmutable";

  TRUNCATE TABLE
    "stock_audit_request_item",
    "stock_audit_request",
    "stock_supplier_return",
    "stock_delivery_link",
    "stock_waste",
    "stock_count_line",
    "stock_receipt",
    "stock_balance",
    "stock_ledger",
    "stock_transfer_line",
    "stock_transfer",
    "stock_operation",
    "product_stock_activation",
    "stock_count_session",
    "product_stock_config_history",
    "product_stock_config",
    "product_purchase_presentation";

  ALTER TABLE "stock_ledger" ENABLE TRIGGER "stock_ledger_sin_truncate";
  ALTER TABLE "stock_ledger" ENABLE TRIGGER "stock_ledger_sin_delete";
  ALTER TABLE "stock_operation" ENABLE TRIGGER "stock_operation_inmutable";
  ALTER TABLE "stock_receipt" ENABLE TRIGGER "stock_recepcion_inmutable";
  ALTER TABLE "stock_transfer_line" ENABLE TRIGGER "stock_traslado_renglon_inmutable";
  ALTER TABLE "stock_transfer" ENABLE TRIGGER "stock_traslado_transicion";
  ALTER TABLE "stock_waste" ENABLE TRIGGER "stock_merma_inmutable";
  ALTER TABLE "stock_count_line" ENABLE TRIGGER "stock_recuento_inmutable";
END;
$$ LANGUAGE plpgsql;
