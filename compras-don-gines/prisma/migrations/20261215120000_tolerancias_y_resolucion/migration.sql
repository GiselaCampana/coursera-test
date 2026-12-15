-- Tolerancias y resolución de auditorías ciegas.
--
-- Aditiva por completo: dos tablas nuevas, tres tipos nuevos y una columna
-- opcional (`stock_audit_request.closedAt`). Cero DROP, cero TRUNCATE sobre
-- datos reales, ninguna fila existente tocada.
--
-- Las dos cosas que decide este esquema, y que no son evidentes leyendo las
-- tablas:
--
-- 1. **`stock_tolerance.scopeKey`.** La identidad del alcance va en un solo
--    campo de texto (`ARTICULO:<id>`, `FAMILIA:<id>`, `RUBRO:<nombre>`) y no en
--    una clave compuesta sobre las cuatro columnas. En PostgreSQL un índice
--    único sobre columnas que admiten NULL no impide duplicados, porque NULL
--    nunca es igual a NULL: dos filas (RUBRO, null, null, 'Lácteos') no chocan
--    entre sí. Como según el alcance tres de esas cuatro columnas quedan en
--    null, la clave compuesta no garantizaba nada y se podían cargar dos
--    tolerancias del mismo rubro con números distintos; cuál ganaba habría
--    dependido del orden en que la base las devolviera.
--
-- 2. **`stock_audit_resolution` es una tabla aparte** y no unas columnas más en
--    `stock_count_line`. Son dos hechos con dos autores y dos momentos: el
--    colaborador contó, el propietario decidió. En una sola fila no se podría
--    decir quién hizo qué, y el historial completo de la resolución es parte de
--    lo que se pidió. Además guarda la tolerancia que se aplicó, copiada: si
--    mañana alguien la cambia, la decisión de hoy se tiene que seguir pudiendo
--    explicar.

-- CreateEnum
CREATE TYPE "StockToleranceScope" AS ENUM ('ARTICULO', 'FAMILIA', 'RUBRO');

-- CreateEnum
CREATE TYPE "StockAuditClassification" AS ENUM ('DENTRO_DE_TOLERANCIA', 'FALTANTE_FUERA_DE_TOLERANCIA', 'SOBRANTE_ANORMAL', 'SIN_TOLERANCIA');

-- CreateEnum
CREATE TYPE "StockAuditDecision" AS ENUM ('ACEPTADA', 'AJUSTE_APROBADO', 'RECUENTO_NUEVO', 'EN_INVESTIGACION');

-- AlterTable
ALTER TABLE "stock_audit_request" ADD COLUMN     "closedAt" TIMESTAMPTZ(3);

-- CreateTable
CREATE TABLE "stock_tolerance" (
    "id" TEXT NOT NULL,
    "scope" "StockToleranceScope" NOT NULL,
    "scopeKey" TEXT NOT NULL,
    "productId" TEXT,
    "familyId" TEXT,
    "category" TEXT,
    "percent" DECIMAL(9,6),
    "absolute" DECIMAL(14,4),
    "active" BOOLEAN NOT NULL DEFAULT true,
    "note" TEXT,
    "createdById" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "stock_tolerance_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "stock_audit_resolution" (
    "id" TEXT NOT NULL,
    "lineId" TEXT NOT NULL,
    "requestId" TEXT NOT NULL,
    "classification" "StockAuditClassification" NOT NULL,
    "appliedTolerance" DECIMAL(14,4),
    "toleranceSourceId" TEXT,
    "toleranceSourceScope" "StockToleranceScope",
    "decision" "StockAuditDecision" NOT NULL,
    "cause" "StockWasteCategory",
    "note" TEXT,
    "decidedById" TEXT NOT NULL,
    "decidedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "stock_audit_resolution_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "stock_tolerance_scopeKey_key" ON "stock_tolerance"("scopeKey");

-- CreateIndex
CREATE INDEX "stock_tolerance_scope_active_idx" ON "stock_tolerance"("scope", "active");

-- CreateIndex
CREATE UNIQUE INDEX "stock_audit_resolution_lineId_key" ON "stock_audit_resolution"("lineId");

-- CreateIndex
CREATE INDEX "stock_audit_resolution_requestId_idx" ON "stock_audit_resolution"("requestId");

-- CreateIndex
CREATE INDEX "stock_audit_resolution_classification_idx" ON "stock_audit_resolution"("classification");

-- AddForeignKey
ALTER TABLE "stock_tolerance" ADD CONSTRAINT "stock_tolerance_productId_fkey" FOREIGN KEY ("productId") REFERENCES "products"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "stock_tolerance" ADD CONSTRAINT "stock_tolerance_familyId_fkey" FOREIGN KEY ("familyId") REFERENCES "product_families"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "stock_tolerance" ADD CONSTRAINT "stock_tolerance_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "stock_audit_resolution" ADD CONSTRAINT "stock_audit_resolution_lineId_fkey" FOREIGN KEY ("lineId") REFERENCES "stock_count_line"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "stock_audit_resolution" ADD CONSTRAINT "stock_audit_resolution_requestId_fkey" FOREIGN KEY ("requestId") REFERENCES "stock_audit_request"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "stock_audit_resolution" ADD CONSTRAINT "stock_audit_resolution_decidedById_fkey" FOREIGN KEY ("decidedById") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- ---------------------------------------------------------------------------
-- La limpieza de las bases de PRUEBAS conoce las dos tablas nuevas.
--
-- Obligatorio, no cosmético: `stock_audit_resolution` referencia
-- `stock_count_line` y `stock_audit_request`, así que sin agregarla el TRUNCATE
-- de esas tablas falla con «cannot truncate a table referenced in a foreign key
-- constraint» y ninguna prueba de integración arranca. Se reemplaza la función
-- entera, que es como se viene haciendo desde la fase 7, y la guarda por nombre
-- de base sigue igual.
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

-- ---------------------------------------------------------------------------
-- Los dos permisos nuevos, sobre los roles QUE YA EXISTEN.
--
-- Misma razón de siempre: la semilla hace upsert con `update: {}` y no amplía
-- un rol que ya está. Sin esto, en una base andando nadie podría fijar una
-- tolerancia ni resolver una diferencia, aunque el código ya lo permita.
--
-- Los dos van al rol administrador y a ningún otro:
--   · `stockerp.tolerancia.configurar` → decidir qué desvío es normal. No puede
--     estar del lado del que cuenta: quien pudiera subir su propia tolerancia
--     tendría cómo hacer desaparecer un faltante sin tocar una sola existencia.
--   · `stockerp.recuento.resolver` → aceptar, mandar a contar de nuevo,
--     investigar o clasificar. Ninguna de esas cuatro mueve el saldo; **aprobar
--     el ajuste, que sí lo mueve, sigue exigiendo `stockerp.ajuste`**, que es
--     sensible y no se otorga acá.
--
-- Operador y Cajero NO reciben nada en esta migración, y es el punto: cuentan a
-- ciegas y la decisión no es suya.
--
-- Idempotente: `array_agg(DISTINCT ...)` deja cada permiso una sola vez y
-- volver a correrla no cambia nada.
-- ---------------------------------------------------------------------------

UPDATE "roles"
   SET "permissions" = (
         SELECT array_agg(DISTINCT p)
         FROM unnest("permissions" || ARRAY['stockerp.tolerancia.configurar', 'stockerp.recuento.resolver']) AS p
       ),
       "updatedAt" = now()
 WHERE "code" = 'ADMIN';
