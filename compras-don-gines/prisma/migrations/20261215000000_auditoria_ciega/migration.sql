-- Auditoría ciega de existencias: la solicitud, su lista de artículos y las
-- observaciones del que cuenta.
--
-- Es aditiva por completo: dos tablas nuevas, dos tipos nuevos y una columna
-- opcional en `stock_count_line`. No toca ninguna fila existente, no cambia
-- ninguna columna y no borra nada.
--
-- Por qué la lista de artículos va en su propia tabla y no en las líneas del
-- recuento: son dos cosas distintas. `stock_audit_request_item` es QUÉ HAY QUE
-- CONTAR y `stock_count_line` es QUÉ SE CONTÓ. Si la lista viviera en las
-- líneas, un artículo pedido y todavía no contado sería indistinguible de uno
-- que nadie pidió, y el avance del recuento no se podría mostrar.
-- CreateEnum
CREATE TYPE "StockAuditScope" AS ENUM ('ARTICULOS', 'FAMILIA', 'RUBRO', 'INVENTARIO_COMPLETO');

-- CreateEnum
CREATE TYPE "StockAuditRequestStatus" AS ENUM ('PENDIENTE', 'EN_CURSO', 'ENVIADA', 'CERRADA', 'ANULADA');

-- AlterTable
ALTER TABLE "stock_count_line" ADD COLUMN     "observations" TEXT;

-- CreateTable
CREATE TABLE "stock_audit_request" (
    "id" TEXT NOT NULL,
    "branchId" TEXT NOT NULL,
    "scope" "StockAuditScope" NOT NULL,
    "familyId" TEXT,
    "category" TEXT,
    "assignedToId" TEXT,
    "scheduledFor" TIMESTAMPTZ(3) NOT NULL,
    "dueAt" TIMESTAMPTZ(3),
    "status" "StockAuditRequestStatus" NOT NULL DEFAULT 'PENDIENTE',
    "note" TEXT,
    "requestedById" TEXT NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "sentAt" TIMESTAMPTZ(3),
    "sessionId" TEXT,

    CONSTRAINT "stock_audit_request_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "stock_audit_request_item" (
    "id" TEXT NOT NULL,
    "requestId" TEXT NOT NULL,
    "productId" TEXT NOT NULL,

    CONSTRAINT "stock_audit_request_item_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "stock_audit_request_sessionId_key" ON "stock_audit_request"("sessionId");

-- CreateIndex
CREATE INDEX "stock_audit_request_branchId_status_idx" ON "stock_audit_request"("branchId", "status");

-- CreateIndex
CREATE INDEX "stock_audit_request_assignedToId_status_idx" ON "stock_audit_request"("assignedToId", "status");

-- CreateIndex
CREATE INDEX "stock_audit_request_status_scheduledFor_idx" ON "stock_audit_request"("status", "scheduledFor");

-- CreateIndex
CREATE INDEX "stock_audit_request_item_requestId_idx" ON "stock_audit_request_item"("requestId");

-- CreateIndex
CREATE UNIQUE INDEX "stock_audit_request_item_requestId_productId_key" ON "stock_audit_request_item"("requestId", "productId");

-- AddForeignKey
ALTER TABLE "stock_audit_request" ADD CONSTRAINT "stock_audit_request_branchId_fkey" FOREIGN KEY ("branchId") REFERENCES "branches"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "stock_audit_request" ADD CONSTRAINT "stock_audit_request_assignedToId_fkey" FOREIGN KEY ("assignedToId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "stock_audit_request" ADD CONSTRAINT "stock_audit_request_requestedById_fkey" FOREIGN KEY ("requestedById") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "stock_audit_request" ADD CONSTRAINT "stock_audit_request_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES "stock_count_session"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "stock_audit_request_item" ADD CONSTRAINT "stock_audit_request_item_requestId_fkey" FOREIGN KEY ("requestId") REFERENCES "stock_audit_request"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "stock_audit_request_item" ADD CONSTRAINT "stock_audit_request_item_productId_fkey" FOREIGN KEY ("productId") REFERENCES "products"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- ---------------------------------------------------------------------------
-- La limpieza de las bases de PRUEBAS conoce las dos tablas nuevas.
--
-- Hace falta porque `stock_audit_request` apunta a `stock_count_session`: sin
-- agregarla, el TRUNCATE de la sesión falla con «cannot truncate a table
-- referenced in a foreign key constraint» y ninguna prueba de integración
-- arranca. Se reemplaza la función entera, que es como se viene haciendo desde
-- la fase 7, y la guarda por nombre de base sigue igual.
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

-- ---------------------------------------------------------------------------
-- Los permisos nuevos, sobre los roles QUE YA EXISTEN.
--
-- Misma razón que en la migración del perfil operativo: la semilla hace upsert
-- con update vacío y no toca un rol existente. Sin esto, en una base andando
-- nadie podría pedir una auditoría ni contarla, aunque el código ya lo permita.
--
-- Quién recibe qué, y por qué:
--   · Administrador  → `stockerp.recuento.solicitar`. Pedir una auditoría es
--     una decisión de los propietarios: elegir qué se cuenta y cuándo es lo que
--     hace que la auditoría sirva.
--   · Operador y Cajero → `stockerp.recuento.contar`. Sólo contar lo que les
--     pidieron. NO habilita abrir un recuento propio, ni ver el saldo esperado,
--     ni resolver nada: eso lo corta el servicio, no este permiso.
--
-- Idempotente: `array_agg(DISTINCT ...)` deja el permiso una sola vez y volver
-- a correrla no cambia nada.
-- ---------------------------------------------------------------------------

UPDATE "roles"
   SET "permissions" = (
         SELECT array_agg(DISTINCT p)
         FROM unnest("permissions" || ARRAY['stockerp.recuento.solicitar']) AS p
       ),
       "updatedAt" = now()
 WHERE "code" = 'ADMIN';

UPDATE "roles"
   SET "permissions" = (
         SELECT array_agg(DISTINCT p)
         FROM unnest("permissions" || ARRAY['stockerp.recuento.contar']) AS p
       ),
       "updatedAt" = now()
 WHERE "code" IN ('OPERADOR', 'CAJERO');
