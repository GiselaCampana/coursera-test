-- Alertas de auditoría: que una diferencia no se quede esperando a que alguien
-- entre a mirar.
--
-- Aditiva por completo: una tabla nueva, un tipo nuevo y dos columnas
-- opcionales en `stock_audit_request`. Cero DROP, cero TRUNCATE sobre datos
-- reales, ninguna fila existente tocada. Ningún permiso nuevo: el tablero de
-- alertas lo miran los mismos que resuelven, con `stockerp.recuento.resolver`,
-- que ya se otorgó en la migración anterior.
--
-- Las tres decisiones de este esquema, que no se leen en las columnas:
--
-- 1. **`lineId` es único.** Una línea contada no puede alertar dos veces. Es
--    el «sin duplicados» que se pidió, puesto en la base y no en el código que
--    recuerda chequear antes de insertar.
--
-- 2. **Los números van copiados, no referenciados.** `expectedQuantity`,
--    `difference`, `appliedTolerance`, `unitCost`, `valueAtCost` y los demás se
--    guardan en la alerta en vez de leerse de la línea y del costo vigente. Una
--    alerta es un mensaje que se emitió en un momento, y su contenido es lo que
--    se dijo entonces: si el costo del artículo cambia la semana que viene, el
--    aviso que salió seguía diciendo lo de antes. Es lo contrario de la
--    pantalla de resolución, que calcula al mirar a propósito, porque ahí hace
--    falta decidir con lo de hoy.
--
-- 3. **`alertedAt` y `alertSkipReason` viven en la solicitud, no en la alerta.**
--    Porque el aviso es uno por recuento y las alertas son una por artículo. Y
--    el motivo se guarda en vez de perderse en un log: «no me llegó nada» tiene
--    que poder contestarse con un dato, no con una hipótesis.
--
-- La alerta se escribe en la MISMA transacción que marca la auditoría como
-- enviada. La entrega del push es otra cosa: la hace Ventas y Caja desde la
-- bandeja de salida, que puede estar apagada o caída. Esa separación es el
-- requerimiento: las alertas quedan pendientes en el tablero aunque el push no
-- se entregue.

-- CreateEnum
CREATE TYPE "StockAuditAlertStatus" AS ENUM ('PENDIENTE', 'RESUELTA');

-- AlterTable
ALTER TABLE "stock_audit_request" ADD COLUMN     "alertSkipReason" TEXT,
ADD COLUMN     "alertedAt" TIMESTAMPTZ(3);

-- CreateTable
CREATE TABLE "stock_audit_alert" (
    "id" TEXT NOT NULL,
    "lineId" TEXT NOT NULL,
    "requestId" TEXT NOT NULL,
    "branchId" TEXT NOT NULL,
    "productId" TEXT NOT NULL,
    "plu" TEXT NOT NULL,
    "classification" "StockAuditClassification" NOT NULL,
    "expectedQuantity" DECIMAL NOT NULL,
    "countedQuantity" DECIMAL NOT NULL,
    "difference" DECIMAL NOT NULL,
    "differencePct" DECIMAL(12,6),
    "appliedTolerance" DECIMAL(14,4),
    "toleranceSourceScope" "StockToleranceScope",
    "unit" "StockUnit" NOT NULL,
    "countedById" TEXT,
    "countedAt" TIMESTAMPTZ(3),
    "unitCost" DECIMAL(18,4),
    "valueAtCost" DECIMAL(18,2),
    "salePrice" DECIMAL(18,4),
    "valueAtSalePrice" DECIMAL(18,2),
    "status" "StockAuditAlertStatus" NOT NULL DEFAULT 'PENDIENTE',
    "resolvedAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "stock_audit_alert_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "stock_audit_alert_lineId_key" ON "stock_audit_alert"("lineId");

-- CreateIndex
CREATE INDEX "stock_audit_alert_status_createdAt_idx" ON "stock_audit_alert"("status", "createdAt");

-- CreateIndex
CREATE INDEX "stock_audit_alert_branchId_status_idx" ON "stock_audit_alert"("branchId", "status");

-- CreateIndex
CREATE INDEX "stock_audit_alert_productId_idx" ON "stock_audit_alert"("productId");

-- AddForeignKey
ALTER TABLE "stock_audit_alert" ADD CONSTRAINT "stock_audit_alert_lineId_fkey" FOREIGN KEY ("lineId") REFERENCES "stock_count_line"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "stock_audit_alert" ADD CONSTRAINT "stock_audit_alert_requestId_fkey" FOREIGN KEY ("requestId") REFERENCES "stock_audit_request"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "stock_audit_alert" ADD CONSTRAINT "stock_audit_alert_branchId_fkey" FOREIGN KEY ("branchId") REFERENCES "branches"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "stock_audit_alert" ADD CONSTRAINT "stock_audit_alert_productId_fkey" FOREIGN KEY ("productId") REFERENCES "products"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "stock_audit_alert" ADD CONSTRAINT "stock_audit_alert_countedById_fkey" FOREIGN KEY ("countedById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;


-- ---------------------------------------------------------------------------
-- La limpieza de las bases de PRUEBAS conoce la tabla nueva.
--
-- Obligatorio: `stock_audit_alert` referencia `stock_count_line`,
-- `stock_audit_request`, `branches`, `products` y `users`, así que sin
-- agregarla el TRUNCATE de esas tablas falla con «cannot truncate a table
-- referenced in a foreign key constraint» y ninguna prueba de integración
-- arranca.
-- ---------------------------------------------------------------------------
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
