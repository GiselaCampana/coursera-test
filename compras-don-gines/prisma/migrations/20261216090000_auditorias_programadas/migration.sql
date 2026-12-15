-- Auditorías programadas, aleatorias y por riesgo, más los incumplimientos.
--
-- Aditiva por completo: cuatro tablas nuevas y cuatro tipos nuevos. Cero DROP,
-- cero TRUNCATE sobre datos reales, ninguna fila ni columna existente tocada.
--
-- Las tres decisiones que no se leen en las columnas:
--
-- 1. **`stock_audit_schedule_run` existe aparte del programa**, con
--    `(scheduleId, forDate)` único y la hora ya sorteada en `scheduledAt`.
--    Esa fila es lo que hace que el reloj se pueda llamar cien veces por día
--    sin generar cien auditorías, y lo que hace que la hora se sortee UNA vez:
--    si se sorteara al generar, cada disparo daría un número nuevo y la tarea
--    aparecería en el primer disparo que tuviera suerte, que es otra forma de
--    decir «siempre a la hora del primer disparo».
--
-- 2. **`stock_audit_incident` es otra tabla y no otra alerta.** Una alerta nace
--    de una diferencia contada y tiene cantidades, tolerancia y valor; un
--    incidente nace de que algo NO pasó —nadie contó, se contó tarde— y no
--    tiene ninguna de esas cosas. Meterlos juntos dejaría media fila en null,
--    que es la señal de que son dos tablas. Su `incidentKey` única es lo que
--    evita que una auditoría vencida genere veinticuatro avisos por día.
--
-- 3. **`branchId` nulo en el programa significa todas las sucursales.** No hay
--    tabla de unión para elegir dos de tres porque con tres locales un programa
--    por sucursal cubre cualquier combinación, y una tabla más —con su pantalla
--    de casillas— para un caso que todavía no existe es complejidad adelantada.
--
-- El permiso nuevo, `stockerp.auditoria.programar`, se otorga al final al rol
-- administrador que YA existe, por la misma razón de siempre: la semilla hace
-- upsert con `update: {}` y no amplía un rol existente.

-- CreateEnum
CREATE TYPE "StockAuditFrequency" AS ENUM ('DIARIA', 'SEMANAL', 'QUINCENAL', 'MENSUAL');

-- CreateEnum
CREATE TYPE "StockAuditSelection" AS ENUM ('FIJA', 'ALEATORIA', 'POR_RIESGO');

-- CreateEnum
CREATE TYPE "StockAuditRunStatus" AS ENUM ('PLANIFICADA', 'GENERADA', 'OMITIDA');

-- CreateEnum
CREATE TYPE "StockAuditIncidentKind" AS ENUM ('AUDITORIA_INCUMPLIDA', 'RECUENTO_FUERA_DE_PLAZO', 'DIFERENCIA_RECURRENTE');

-- CreateTable
CREATE TABLE "stock_audit_schedule" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "branchId" TEXT,
    "scope" "StockAuditScope" NOT NULL,
    "familyId" TEXT,
    "category" TEXT,
    "selection" "StockAuditSelection" NOT NULL,
    "articlesPerAudit" INTEGER,
    "frequency" "StockAuditFrequency" NOT NULL,
    "daysOfWeek" INTEGER[],
    "windowStartMinute" INTEGER NOT NULL DEFAULT 540,
    "windowEndMinute" INTEGER NOT NULL DEFAULT 1080,
    "dueHours" INTEGER,
    "assignedToId" TEXT,
    "note" TEXT,
    "createdById" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "stock_audit_schedule_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "stock_audit_schedule_item" (
    "id" TEXT NOT NULL,
    "scheduleId" TEXT NOT NULL,
    "productId" TEXT NOT NULL,

    CONSTRAINT "stock_audit_schedule_item_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "stock_audit_schedule_run" (
    "id" TEXT NOT NULL,
    "scheduleId" TEXT NOT NULL,
    "forDate" TEXT NOT NULL,
    "scheduledAt" TIMESTAMPTZ(3) NOT NULL,
    "status" "StockAuditRunStatus" NOT NULL DEFAULT 'PLANIFICADA',
    "skipReason" TEXT,
    "requestId" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "generatedAt" TIMESTAMPTZ(3),

    CONSTRAINT "stock_audit_schedule_run_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "stock_audit_incident" (
    "id" TEXT NOT NULL,
    "kind" "StockAuditIncidentKind" NOT NULL,
    "incidentKey" TEXT NOT NULL,
    "requestId" TEXT,
    "branchId" TEXT,
    "productId" TEXT,
    "detail" TEXT NOT NULL,
    "occurrences" INTEGER NOT NULL DEFAULT 1,
    "acknowledgedAt" TIMESTAMPTZ(3),
    "acknowledgedById" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "stock_audit_incident_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "stock_audit_schedule_active_idx" ON "stock_audit_schedule"("active");

-- CreateIndex
CREATE UNIQUE INDEX "stock_audit_schedule_item_scheduleId_productId_key" ON "stock_audit_schedule_item"("scheduleId", "productId");

-- CreateIndex
CREATE UNIQUE INDEX "stock_audit_schedule_run_requestId_key" ON "stock_audit_schedule_run"("requestId");

-- CreateIndex
CREATE INDEX "stock_audit_schedule_run_status_scheduledAt_idx" ON "stock_audit_schedule_run"("status", "scheduledAt");

-- CreateIndex
CREATE UNIQUE INDEX "stock_audit_schedule_run_scheduleId_forDate_key" ON "stock_audit_schedule_run"("scheduleId", "forDate");

-- CreateIndex
CREATE UNIQUE INDEX "stock_audit_incident_incidentKey_key" ON "stock_audit_incident"("incidentKey");

-- CreateIndex
CREATE INDEX "stock_audit_incident_acknowledgedAt_createdAt_idx" ON "stock_audit_incident"("acknowledgedAt", "createdAt");

-- CreateIndex
CREATE INDEX "stock_audit_incident_branchId_idx" ON "stock_audit_incident"("branchId");

-- AddForeignKey
ALTER TABLE "stock_audit_schedule" ADD CONSTRAINT "stock_audit_schedule_branchId_fkey" FOREIGN KEY ("branchId") REFERENCES "branches"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "stock_audit_schedule" ADD CONSTRAINT "stock_audit_schedule_assignedToId_fkey" FOREIGN KEY ("assignedToId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "stock_audit_schedule" ADD CONSTRAINT "stock_audit_schedule_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "stock_audit_schedule_item" ADD CONSTRAINT "stock_audit_schedule_item_scheduleId_fkey" FOREIGN KEY ("scheduleId") REFERENCES "stock_audit_schedule"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "stock_audit_schedule_item" ADD CONSTRAINT "stock_audit_schedule_item_productId_fkey" FOREIGN KEY ("productId") REFERENCES "products"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "stock_audit_schedule_run" ADD CONSTRAINT "stock_audit_schedule_run_scheduleId_fkey" FOREIGN KEY ("scheduleId") REFERENCES "stock_audit_schedule"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "stock_audit_schedule_run" ADD CONSTRAINT "stock_audit_schedule_run_requestId_fkey" FOREIGN KEY ("requestId") REFERENCES "stock_audit_request"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "stock_audit_incident" ADD CONSTRAINT "stock_audit_incident_requestId_fkey" FOREIGN KEY ("requestId") REFERENCES "stock_audit_request"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "stock_audit_incident" ADD CONSTRAINT "stock_audit_incident_branchId_fkey" FOREIGN KEY ("branchId") REFERENCES "branches"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "stock_audit_incident" ADD CONSTRAINT "stock_audit_incident_productId_fkey" FOREIGN KEY ("productId") REFERENCES "products"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "stock_audit_incident" ADD CONSTRAINT "stock_audit_incident_acknowledgedById_fkey" FOREIGN KEY ("acknowledgedById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;


-- ---------------------------------------------------------------------------
-- La limpieza de las bases de PRUEBAS conoce las cuatro tablas nuevas.
--
-- Obligatorio: las cuatro referencian tablas que el TRUNCATE ya tocaba
-- —`stock_audit_request`, `branches`, `products`, `users`—, así que sin
-- agregarlas falla con «cannot truncate a table referenced in a foreign key
-- constraint» y ninguna prueba de integración arranca. Van ANTES que las que
-- referencian, porque el TRUNCATE las vacía en el orden en que se nombran.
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

-- ---------------------------------------------------------------------------
-- El permiso nuevo, sobre el rol que YA existe.
--
-- `stockerp.auditoria.programar` sólo al administrador. Operador y Cajero no
-- reciben nada, y es el punto: **quien pudiera leer un programa sabría cuándo
-- le va a tocar**. Toda la programación está construida para que eso no se
-- pueda deducir —la hora se sortea dentro de la franja, el día de un semanal
-- cambia de una semana a la otra, la elección aleatoria se siembra con el
-- programa y el día—, y dejar que el que cuenta lea la configuración tiraría
-- todo eso abajo de una.
--
-- Idempotente: `array_agg(DISTINCT ...)` deja el permiso una sola vez.
-- ---------------------------------------------------------------------------

UPDATE "roles"
   SET "permissions" = (
         SELECT array_agg(DISTINCT p)
         FROM unnest("permissions" || ARRAY['stockerp.auditoria.programar']) AS p
       ),
       "updatedAt" = now()
 WHERE "code" = 'ADMIN';
