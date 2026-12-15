-- Volver atrás las alertas de auditoría.
--
-- Borra la tabla de alertas, su tipo y las dos columnas de la solicitud. **No
-- toca ningún saldo, ningún movimiento del libro, ninguna tolerancia y ninguna
-- resolución.**
--
-- Lo que se pierde: el registro de qué se avisó y cuándo. Las diferencias en sí
-- NO se pierden —viven en `stock_count_line` y en `stock_audit_resolution`—, y
-- la pantalla de Diferencias las sigue mostrando: lo que deja de haber es el
-- aviso que empuja a mirarlas.
--
-- Lo que esta vuelta atrás NO deshace: los sobres que ya se hayan dejado en
-- `integration_outbox` hacia Ventas. Son un hecho emitido, con su clave
-- tomada; borrarlos haría que un reintento futuro volviera a avisar de algo que
-- ya se avisó. Si hace falta frenarlos, se los cancela por su estado, que es
-- una decisión aparte y con autor.

-- 1. La tabla, el tipo y las columnas.
DROP TABLE IF EXISTS "stock_audit_alert";
ALTER TABLE "stock_audit_request" DROP COLUMN IF EXISTS "alertedAt";
ALTER TABLE "stock_audit_request" DROP COLUMN IF EXISTS "alertSkipReason";
DROP TYPE IF EXISTS "StockAuditAlertStatus";

-- 2. La limpieza de las bases de pruebas, sin la tabla que ya no existe.
--
-- Hay que rehacerla: si la función siguiera nombrando `stock_audit_alert` en su
-- TRUNCATE, toda prueba de integración fallaría con «relation does not exist».
-- Esto queda igual a como lo dejó la migración de tolerancias y resolución.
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
    "stock_audit_resolution",
    "stock_tolerance",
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
