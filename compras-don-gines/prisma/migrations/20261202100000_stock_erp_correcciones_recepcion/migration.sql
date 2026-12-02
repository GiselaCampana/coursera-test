-- ===========================================================================
--  Stock ERP · correcciones de recepción (remito ↔ factura y devolución)
--
--  Aditiva, como toda la cadena: dos tablas nuevas y un valor de enum. No agrega
--  columnas a ninguna tabla de Compras, no pone disparadores sobre ellas y no
--  escribe un solo dato.
--
--  1. `stock_delivery_link`: qué cantidad de un renglón de FACTURA llega con qué
--     renglón de REMITO. Con eso cada unidad entra al libro una sola vez —por el
--     remito o por la factura, nunca por los dos— aunque lleguen en cualquier
--     orden, en entregas parciales o a sucursales distintas.
--  2. `stock_supplier_return`: la salida física de una nota de crédito por
--     devolución. Una por nota (UNIQUE), vinculada a la factura original.
-- ===========================================================================

-- El valor nuevo se usa recién en tiempo de ejecución: PostgreSQL no permite
-- usarlo dentro de la misma transacción que lo agrega, y esta migración no lo usa.
ALTER TYPE "StockOperationKind" ADD VALUE 'DEVOLUCION_PROVEEDOR';

CREATE TABLE "stock_delivery_link" (
    "id"               TEXT NOT NULL,
    "invoiceItemId"    TEXT NOT NULL,
    "deliveryItemId"   TEXT NOT NULL,
    "quantity"         DECIMAL(14,4) NOT NULL,
    "coveredByInvoice" DECIMAL(14,4) NOT NULL DEFAULT 0,
    "reason"           TEXT,
    "createdById"      TEXT,
    "createdAt"        TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "stock_delivery_link_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "stock_delivery_link_par_key" ON "stock_delivery_link"("invoiceItemId", "deliveryItemId");
CREATE INDEX "stock_delivery_link_deliveryItemId_idx" ON "stock_delivery_link"("deliveryItemId");

ALTER TABLE "stock_delivery_link"
  ADD CONSTRAINT "stock_delivery_link_invoiceItemId_fkey"
    FOREIGN KEY ("invoiceItemId") REFERENCES "document_items"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  ADD CONSTRAINT "stock_delivery_link_deliveryItemId_fkey"
    FOREIGN KEY ("deliveryItemId") REFERENCES "document_items"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  ADD CONSTRAINT "stock_delivery_link_createdById_fkey"
    FOREIGN KEY ("createdById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE,
  ADD CONSTRAINT "stock_delivery_link_distintos" CHECK ("invoiceItemId" <> "deliveryItemId"),
  ADD CONSTRAINT "stock_delivery_link_cantidad"
    CHECK ("quantity" > 0 AND "quantity" <= 1000000),
  -- Lo que ya había ingresado por la factura cuando se vinculó: nunca más que lo vinculado.
  ADD CONSTRAINT "stock_delivery_link_cubierto"
    CHECK ("coveredByInvoice" >= 0 AND "coveredByInvoice" <= "quantity");

CREATE TABLE "stock_supplier_return" (
    "id"                 TEXT NOT NULL,
    "creditNoteId"       TEXT NOT NULL,
    "originalDocumentId" TEXT NOT NULL,
    "branchId"           TEXT NOT NULL,
    "operationId"        TEXT NOT NULL,
    "returnedAt"         TIMESTAMPTZ(3) NOT NULL,
    "createdById"        TEXT,
    "createdAt"          TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "stock_supplier_return_pkey" PRIMARY KEY ("id")
);

-- Una sola salida por nota de crédito y una sola nota por operación.
CREATE UNIQUE INDEX "stock_supplier_return_creditNoteId_key" ON "stock_supplier_return"("creditNoteId");
CREATE UNIQUE INDEX "stock_supplier_return_operationId_key" ON "stock_supplier_return"("operationId");
CREATE INDEX "stock_supplier_return_originalDocumentId_idx" ON "stock_supplier_return"("originalDocumentId");

ALTER TABLE "stock_supplier_return"
  ADD CONSTRAINT "stock_supplier_return_creditNoteId_fkey"
    FOREIGN KEY ("creditNoteId") REFERENCES "documents"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  ADD CONSTRAINT "stock_supplier_return_originalDocumentId_fkey"
    FOREIGN KEY ("originalDocumentId") REFERENCES "documents"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  ADD CONSTRAINT "stock_supplier_return_branchId_fkey"
    FOREIGN KEY ("branchId") REFERENCES "branches"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  ADD CONSTRAINT "stock_supplier_return_operationId_fkey"
    FOREIGN KEY ("operationId") REFERENCES "stock_operation"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  ADD CONSTRAINT "stock_supplier_return_createdById_fkey"
    FOREIGN KEY ("createdById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE,
  ADD CONSTRAINT "stock_supplier_return_distintos" CHECK ("creditNoteId" <> "originalDocumentId");

-- ---------------------------------------------------------------------------
-- Inmutables, como el resto del libro: un vínculo o una devolución no se
-- editan ni se borran. Se corrigen con una operación nueva.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION stock_correccion_inmutable() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION '% es inmutable: no se edita ni se borra (%).', TG_TABLE_NAME, TG_OP;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "stock_vinculo_inmutable"
  BEFORE UPDATE OR DELETE ON "stock_delivery_link"
  FOR EACH ROW EXECUTE FUNCTION stock_correccion_inmutable();

CREATE TRIGGER "stock_devolucion_inmutable"
  BEFORE UPDATE OR DELETE ON "stock_supplier_return"
  FOR EACH ROW EXECUTE FUNCTION stock_correccion_inmutable();

-- ---------------------------------------------------------------------------
-- La limpieza de las bases de PRUEBAS conoce las tablas nuevas. Misma guarda
-- por nombre de base que la versión de la fase 7, a la que reemplaza.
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
