-- Stock ERP: la elaboración de la Caja y la resolución de las devoluciones en revisión.
--
-- Completa la puerta de las ventas (20261221030000) con los dos hechos de la Caja que todavía no
-- entraban:
--   * STOCK_TRANSFORMACION: una orden de elaboración resta sus insumos y suma sus productos en UNA
--     operación (o no la asienta). Su anulación (PRODUCTION_CANCEL) la invierte.
--   * STOCK_DESTINO: una devolución que quedó en revisión y después se declaró vendible entra al
--     saldo por el mismo camino que una devolución (CUSTOMER_RETURN_IN), en stock_sale_event.
-- Mismas puertas que una venta: apertura confirmada, corte, interruptor de ventas reales y
-- ninguna salida sin saldo (queda EN_ESPERA, visible y se reintenta).

-- 1. Las entradas y salidas de producción tienen su dirección canónica.
ALTER TABLE "stock_ledger" DROP CONSTRAINT "stock_ledger_tipo_direccion";
ALTER TABLE "stock_ledger"
  ADD CONSTRAINT "stock_ledger_tipo_direccion" CHECK (
    CASE
      WHEN "type" = 'INVENTORY_CORRECTION' THEN TRUE
      WHEN "reversesId" IS NULL THEN
        "direction" = CASE
          WHEN "type" IN ('OPENING_BALANCE','PURCHASE_IN','CUSTOMER_RETURN_IN',
                          'TRANSFER_IN','ADJUSTMENT_IN','PRODUCTION_IN')
            THEN 'IN'::"StockDirection"
          ELSE 'OUT'::"StockDirection"
        END
      ELSE
        "direction" = CASE
          WHEN "type" IN ('OPENING_BALANCE','PURCHASE_IN','CUSTOMER_RETURN_IN',
                          'TRANSFER_IN','ADJUSTMENT_IN','PRODUCTION_IN')
            THEN 'OUT'::"StockDirection"
          ELSE 'IN'::"StockDirection"
        END
    END
  );

-- 2. Las mismas puertas de la base que una venta, para la producción.
CREATE OR REPLACE FUNCTION stock_venta_permitida() RETURNS trigger AS $$
DECLARE
  ficticia boolean;
  habilitado boolean;
  corte timestamptz;
BEGIN
  IF NEW."type" NOT IN ('SALE_OUT', 'CUSTOMER_RETURN_IN', 'PRODUCTION_OUT', 'PRODUCTION_IN') THEN
    RETURN NEW;
  END IF;
  SELECT s."ficticia", s."cutoffAt" INTO ficticia, corte
    FROM "stock_count_session" s
   WHERE s."branchId" = NEW."branchId" AND s."status" = 'CONFIRMADA'
   LIMIT 1;
  IF ficticia IS NULL THEN
    RAISE EXCEPTION
      'La sucursal no tiene una apertura confirmada de Stock ERP. Sin apertura '
      'no hay saldo del cual descontar: sus artículos no están en cero, están '
      'sin contar.';
  END IF;
  IF ficticia THEN
    IF current_database() !~ '(^|[_-])(e2e|test|demo)([_-]|$)' THEN
      RAISE EXCEPTION
        'Una venta sobre una apertura ficticia sólo se asienta contra una base '
        'de pruebas: el nombre tiene que contener "e2e", "test" o "demo". '
        'Base vista: %', current_database();
    END IF;
  ELSE
    SELECT "realSalesEnabled" INTO habilitado FROM "stock_module_setting" LIMIT 1;
    IF habilitado IS NOT TRUE THEN
      RAISE EXCEPTION
        'El interruptor de ventas reales de Stock ERP está apagado. Encenderlo '
        'es lo que hace que cada venta de cada caja mueva un saldo real, y se '
        'enciende acá ANTES de activar la conexión del lado de Ventas.';
    END IF;
  END IF;
  IF NEW."effectiveAt" <= corte THEN
    RAISE EXCEPTION
      'Una venta no puede tener fecha efectiva anterior o igual al corte de la '
      'apertura (% <= %). Lo que se vendió antes del corte ya está descontado '
      'del conteo inicial: restarlo otra vez lo restaría dos veces.',
      NEW."effectiveAt", corte;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- 3. Las elaboraciones que llegan de la Caja: una fila por orden (o por su anulación).
CREATE TABLE "stock_production_event" (
  "id"               TEXT NOT NULL,
  "idempotencyKey"   TEXT NOT NULL,
  "contract"         TEXT NOT NULL,
  "contractVersion"  INTEGER NOT NULL,
  "ambiente"         TEXT NOT NULL,
  "sintetico"        BOOLEAN NOT NULL,
  "productionId"     TEXT NOT NULL,
  "productionNumber" TEXT,
  "reason"           TEXT NOT NULL,
  "branchCode"       TEXT NOT NULL,
  "branchId"         TEXT,
  "occurredAt"       TIMESTAMP(3) NOT NULL,
  "receivedAt"       TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "inputs"           JSONB NOT NULL,
  "outputs"          JSONB NOT NULL,
  "intentos"         INTEGER NOT NULL DEFAULT 1,
  "estado"           "StockSaleEventState" NOT NULL,
  "motivo"           TEXT,
  "operationId"      TEXT,
  "sobre"            JSONB NOT NULL,
  "createdAt"        TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt"        TIMESTAMP(3) NOT NULL,
  CONSTRAINT "stock_production_event_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "stock_production_event_branchId_fkey" FOREIGN KEY ("branchId")
    REFERENCES "branches"("id") ON DELETE SET NULL ON UPDATE CASCADE,
  CONSTRAINT "stock_production_event_operationId_fkey" FOREIGN KEY ("operationId")
    REFERENCES "stock_operation"("id") ON DELETE SET NULL ON UPDATE CASCADE,
  CONSTRAINT "stock_production_event_razon" CHECK ("reason" IN ('PRODUCTION', 'PRODUCTION_CANCEL')),
  CONSTRAINT "stock_production_event_aplicado_tiene_operacion"
    CHECK (("estado" = 'APLICADO') = ("operationId" IS NOT NULL)),
  CONSTRAINT "stock_production_event_sin_aplicar_tiene_motivo"
    CHECK ("estado" = 'APLICADO' OR "motivo" IS NOT NULL),
  CONSTRAINT "stock_production_event_intentos" CHECK ("intentos" >= 1)
);
CREATE UNIQUE INDEX "stock_production_event_idempotencyKey_key" ON "stock_production_event"("idempotencyKey");
CREATE UNIQUE INDEX "stock_production_event_operationId_key" ON "stock_production_event"("operationId");
CREATE INDEX "stock_production_event_estado_receivedAt_idx" ON "stock_production_event"("estado", "receivedAt");
CREATE INDEX "stock_production_event_productionId_idx" ON "stock_production_event"("productionId");

-- 4. El reinicio de las bases de prueba también vacía las elaboraciones.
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
    "stock_production_event",
    "stock_sale_event",
    "stock_audit_incident",
    "stock_audit_schedule_run",
    "stock_audit_schedule_item",
    "stock_audit_schedule",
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
