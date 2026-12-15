-- Volver atrás las auditorías programadas y los incumplimientos.
--
-- Borra las cuatro tablas nuevas y sus tipos, y le saca al rol administrador el
-- permiso que la migración le dio. **No toca ningún saldo, ningún movimiento
-- del libro, ninguna tolerancia, ninguna resolución y ninguna alerta.**
--
-- Lo que se pierde: los programas configurados, el calendario de lo que ya
-- estaba planificado y el registro de incumplimientos. Lo que NO se pierde: las
-- auditorías que esos programas hayan generado, que son `stock_audit_request`
-- como cualquier otra y siguen ahí con sus recuentos, sus alertas y sus
-- resoluciones. Lo que deja de haber es la automatización, no las auditorías.
--
-- Las dependencias se borran en orden: `stock_audit_schedule_run` apunta a
-- `stock_audit_schedule`, así que va primero.

-- 1. El permiso, como estaba.
UPDATE "roles"
   SET "permissions" = array_remove("permissions", 'stockerp.auditoria.programar'),
       "updatedAt" = now()
 WHERE "code" = 'ADMIN';

-- 2. Las tablas y los tipos.
DROP TABLE IF EXISTS "stock_audit_incident";
DROP TABLE IF EXISTS "stock_audit_schedule_run";
DROP TABLE IF EXISTS "stock_audit_schedule_item";
DROP TABLE IF EXISTS "stock_audit_schedule";
DROP TYPE IF EXISTS "StockAuditIncidentKind";
DROP TYPE IF EXISTS "StockAuditRunStatus";
DROP TYPE IF EXISTS "StockAuditSelection";
DROP TYPE IF EXISTS "StockAuditFrequency";

-- 3. La limpieza de las bases de pruebas, sin las tablas que ya no existen.
--
-- Hay que rehacerla: si la función siguiera nombrándolas en su TRUNCATE, toda
-- prueba de integración fallaría con «relation does not exist». Esto queda
-- igual a como lo dejó la migración de las alertas.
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
    "stock_audit_alert",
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
