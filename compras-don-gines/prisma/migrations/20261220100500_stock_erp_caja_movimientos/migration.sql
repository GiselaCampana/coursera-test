-- Movimientos de Ventas y Caja en el libro (20/12/2026).
--
-- Aditiva: una tabla nueva (la bandeja de entrada de lo que manda la Caja),
-- columnas opcionales para el quinto interruptor y la regla tipo ↔ dirección
-- ampliada con la elaboración. No toca datos de Compras ni del libro.

-- 1. La elaboración: los insumos salen (PRODUCTION_OUT) y los productos entran
--    (PRODUCTION_IN). Mismo criterio que el resto: una reversión va al revés.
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

-- 2. Lo que llega de la Caja, una fila por sobre firmado (su clave es la de la
--    Caja). Guarda qué se hizo: asentado, ya contado en la apertura, sin
--    apertura del artículo, pendiente por saldo insuficiente o resuelto a mano.
--    Nunca se borra; un pendiente se resuelve con una decisión auditada.
CREATE TABLE "stock_caja_movimiento" (
  "id"            TEXT         NOT NULL,
  "clave"         TEXT         NOT NULL,
  "huella"        TEXT         NOT NULL,
  "tipo"          TEXT         NOT NULL,
  "ambiente"      TEXT         NOT NULL,
  "branchId"      TEXT         NOT NULL,
  "occurredAt"    TIMESTAMPTZ(3) NOT NULL,
  "motivo"        TEXT         NOT NULL,
  "saleId"        TEXT,
  "saleLineId"    TEXT,
  "renglonId"     TEXT,
  "returnId"      TEXT,
  "productionId"  TEXT,
  "productionNumber" TEXT,
  "destino"       TEXT,
  "lineas"        JSONB        NOT NULL,
  "estado"        TEXT         NOT NULL,
  "detalle"       TEXT,
  "operationId"   TEXT,
  "recibidoEn"    TIMESTAMPTZ(3) NOT NULL DEFAULT now(),
  "resueltoPorId" TEXT,
  "resueltoEn"    TIMESTAMPTZ(3),
  "resolucion"    TEXT,
  "motivoResolucion" TEXT,
  CONSTRAINT "stock_caja_movimiento_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "stock_caja_movimiento_estado" CHECK ("estado" IN (
    'ASENTADO', 'INCLUIDO_EN_APERTURA', 'SIN_APERTURA', 'SIN_EFECTO',
    'PENDIENTE_SALDO', 'RESUELTO')),
  CONSTRAINT "stock_caja_movimiento_resolucion" CHECK (
    ("estado" = 'RESUELTO') = ("resolucion" IS NOT NULL)),
  CONSTRAINT "stock_caja_movimiento_branch_fkey" FOREIGN KEY ("branchId")
    REFERENCES "branches"("id") ON DELETE RESTRICT,
  CONSTRAINT "stock_caja_movimiento_operation_fkey" FOREIGN KEY ("operationId")
    REFERENCES "stock_operation"("id") ON DELETE RESTRICT,
  CONSTRAINT "stock_caja_movimiento_resuelto_por_fkey" FOREIGN KEY ("resueltoPorId")
    REFERENCES "users"("id") ON DELETE SET NULL
);
CREATE UNIQUE INDEX "stock_caja_movimiento_clave_key" ON "stock_caja_movimiento"("clave");
CREATE INDEX "stock_caja_movimiento_estado_idx" ON "stock_caja_movimiento"("estado", "branchId");
CREATE INDEX "stock_caja_movimiento_venta_idx" ON "stock_caja_movimiento"("saleId");
CREATE INDEX "stock_caja_movimiento_devolucion_idx" ON "stock_caja_movimiento"("returnId");

-- 3. El quinto interruptor: los movimientos de la Caja escriben el libro.
--    Nace apagado; lo enciende una persona con permiso y motivo.
ALTER TABLE "stock_module_setting"
  ADD COLUMN "realCajaMovementsEnabled" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "cajaChangedById" TEXT,
  ADD COLUMN "cajaChangedAt" TIMESTAMP(3),
  ADD COLUMN "cajaReason" TEXT;
ALTER TABLE "stock_module_setting"
  ADD CONSTRAINT "stock_module_setting_caja_changed_by_fkey" FOREIGN KEY ("cajaChangedById")
    REFERENCES "users"("id") ON DELETE SET NULL;

-- 4. Como los otros cuatro: encendido exige autor, fecha y motivo.
ALTER TABLE "stock_module_setting"
  ADD CONSTRAINT "stock_module_setting_caja_con_motivo" CHECK (
    "realCajaMovementsEnabled" = false OR (
      "cajaChangedById" IS NOT NULL
      AND "cajaChangedAt" IS NOT NULL
      AND "cajaReason" IS NOT NULL));

-- 5. La defensa en la base, igual que la de recepciones, traslados y
--    correcciones: lo que manda la Caja sólo entra después del corte de una
--    apertura confirmada, sobre una apertura ficticia sólo en una base de
--    pruebas, y sobre una real sólo con el interruptor encendido.
CREATE OR REPLACE FUNCTION stock_caja_permitida() RETURNS trigger AS $$
DECLARE
  corte      timestamptz;
  ficticia   boolean;
  habilitado boolean;
BEGIN
  IF NEW."sourceSystem" <> 'ventas-y-caja' THEN
    RETURN NEW;
  END IF;

  SELECT s."cutoffAt", s."ficticia" INTO corte, ficticia
    FROM "stock_count_session" s
   WHERE s."branchId" = NEW."branchId"
     AND s."kind" = 'APERTURA' AND s."status" = 'CONFIRMADA'
   LIMIT 1;

  IF corte IS NULL THEN
    RAISE EXCEPTION
      'Un movimiento de la Caja no entra en una sucursal sin apertura confirmada.';
  END IF;

  IF NEW."effectiveAt" <= corte THEN
    RAISE EXCEPTION
      'Un movimiento de la Caja anterior o igual al corte (% <= %) ya está contado en la apertura.',
      NEW."effectiveAt", corte;
  END IF;

  IF ficticia THEN
    IF current_database() !~ '(^|[_-])(e2e|test|demo)([_-]|$)' THEN
      RAISE EXCEPTION
        'Un movimiento sobre una apertura ficticia sólo se aplica contra una base de pruebas. Base vista: %',
        current_database();
    END IF;
  ELSE
    SELECT "realCajaMovementsEnabled" INTO habilitado FROM "stock_module_setting" LIMIT 1;
    IF habilitado IS NOT TRUE THEN
      RAISE EXCEPTION
        'El interruptor de movimientos de la Caja de Stock ERP está apagado.';
    END IF;
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "stock_caja_permitida"
  AFTER INSERT ON "stock_ledger"
  FOR EACH ROW EXECUTE FUNCTION stock_caja_permitida();

-- 6. El vaciado de las bases de pruebas incluye la bandeja nueva (sólo corre en una base de pruebas).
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
    "stock_caja_movimiento",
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

