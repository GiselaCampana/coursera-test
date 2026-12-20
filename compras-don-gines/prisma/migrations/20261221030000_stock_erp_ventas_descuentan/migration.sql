-- ===========================================================================
--  Stock ERP, fase 9: **las ventas descuentan del libro.**
--
--  Los comentarios de los cuatro interruptores anteriores dicen todos la misma
--  frase: «mientras las ventas no descuenten no hay con qué verificar nada
--  contra la góndola». Ésta es la migración que la saca.
--
--  Qué trae:
--
--   1. El quinto interruptor, `realSalesEnabled`, apagado como los otros cuatro.
--   2. `stock_sale_event`: cada movimiento que manda Ventas y Caja, se aplique
--      o no. Es la bandeja que hace que «se vendieron 47 kilos que el libro no
--      tiene» sea una pregunta con respuesta en vez de un hueco.
--   3. Las garantías en la base: que un evento aplicado tenga su asiento, que
--      una venta no se asiente con el interruptor apagado y que ninguna venta
--      caiga antes del corte de la apertura.
--
--  Aditiva de punta a punta: una columna con valor por omisión, una tabla
--  nueva, un tipo nuevo y disparadores que sólo miran tablas del módulo. El
--  código que está corriendo hoy sigue funcionando con estas migraciones
--  aplicadas y sin el build nuevo.
-- ===========================================================================


-- CreateEnum
CREATE TYPE "StockSaleEventState" AS ENUM ('APLICADO', 'EN_ESPERA', 'SIN_EFECTO', 'RECHAZADO');

-- AlterTable
ALTER TABLE "stock_module_setting" ADD COLUMN     "realSalesEnabled" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "salesChangedAt" TIMESTAMP(3),
ADD COLUMN     "salesChangedById" TEXT,
ADD COLUMN     "salesReason" TEXT;

-- CreateTable
CREATE TABLE "stock_sale_event" (
    "id" TEXT NOT NULL,
    "idempotencyKey" TEXT NOT NULL,
    "contract" TEXT NOT NULL,
    "contractVersion" INTEGER NOT NULL,
    "eventType" TEXT NOT NULL,
    "ambiente" TEXT NOT NULL,
    "sintetico" BOOLEAN NOT NULL,
    "saleId" TEXT NOT NULL,
    "saleLineId" TEXT,
    "returnId" TEXT,
    "branchCode" TEXT NOT NULL,
    "branchId" TEXT,
    "pluRecibido" TEXT NOT NULL,
    "ventasArticuloId" TEXT,
    "productId" TEXT,
    "direction" "StockDirection" NOT NULL,
    "unit" "StockUnit" NOT NULL,
    "quantity" DECIMAL NOT NULL,
    "reason" TEXT NOT NULL,
    "occurredAt" TIMESTAMP(3) NOT NULL,
    "receivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "intentos" INTEGER NOT NULL DEFAULT 1,
    "estado" "StockSaleEventState" NOT NULL,
    "motivo" TEXT,
    "operationId" TEXT,
    "ledgerId" TEXT,
    "sobre" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "stock_sale_event_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "stock_sale_event_idempotencyKey_key" ON "stock_sale_event"("idempotencyKey");

-- CreateIndex
CREATE UNIQUE INDEX "stock_sale_event_operationId_key" ON "stock_sale_event"("operationId");

-- CreateIndex
CREATE UNIQUE INDEX "stock_sale_event_ledgerId_key" ON "stock_sale_event"("ledgerId");

-- CreateIndex
CREATE INDEX "stock_sale_event_estado_receivedAt_idx" ON "stock_sale_event"("estado", "receivedAt");

-- CreateIndex
CREATE INDEX "stock_sale_event_saleId_idx" ON "stock_sale_event"("saleId");

-- CreateIndex
CREATE INDEX "stock_sale_event_productId_branchId_idx" ON "stock_sale_event"("productId", "branchId");

-- CreateIndex
CREATE INDEX "stock_sale_event_branchId_occurredAt_idx" ON "stock_sale_event"("branchId", "occurredAt");

-- AddForeignKey
ALTER TABLE "stock_module_setting" ADD CONSTRAINT "stock_module_setting_salesChangedById_fkey" FOREIGN KEY ("salesChangedById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "stock_sale_event" ADD CONSTRAINT "stock_sale_event_branchId_fkey" FOREIGN KEY ("branchId") REFERENCES "branches"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "stock_sale_event" ADD CONSTRAINT "stock_sale_event_productId_fkey" FOREIGN KEY ("productId") REFERENCES "products"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "stock_sale_event" ADD CONSTRAINT "stock_sale_event_operationId_fkey" FOREIGN KEY ("operationId") REFERENCES "stock_operation"("id") ON DELETE SET NULL ON UPDATE CASCADE;


-- ---------------------------------------------------------------------------
--  El interruptor, con autor y motivo exigidos por la base
--
--  Los otros cuatro ya lo tienen, y por el mismo motivo: un interruptor
--  encendido sin autor ni motivo es un cambio del que nadie puede decir quién
--  lo hizo ni por qué. La CHECK lo impide desde la base, así que ningún camino
--  —ni un UPDATE a mano— lo puede saltear.
-- ---------------------------------------------------------------------------
ALTER TABLE "stock_module_setting"
  ADD CONSTRAINT "stock_module_setting_ventas_con_motivo" CHECK (
    "realSalesEnabled" = false OR (
      "salesChangedById" IS NOT NULL
      AND "salesChangedAt" IS NOT NULL
      AND "salesReason" IS NOT NULL));

-- ---------------------------------------------------------------------------
--  Las garantías del evento de venta
--
--  Lo que sigue existe por el mismo motivo que las de la fase 1: su ausencia
--  produce errores que no se ven en el momento y rompen el inventario semanas
--  después, cuando ya nadie sabe cuál de los números era el bueno.
-- ---------------------------------------------------------------------------

ALTER TABLE "stock_sale_event"
  -- Una venta de cero kilos no es un hecho. Y la escala de tres decimales es la
  -- misma del libro: si el evento admitiera cuatro, el asiento lo rechazaría
  -- después y el movimiento quedaría esperando para siempre por un decimal.
  ADD CONSTRAINT "stock_sale_event_cantidad"
    CHECK ("quantity" > 0 AND "quantity" = round("quantity", 3)
           AND "quantity" <= 1000000),
  -- Los dos tipos que manda el contrato, y su dirección.
  ADD CONSTRAINT "stock_sale_event_tipo"
    CHECK (("eventType" = 'STOCK_OUT' AND "direction" = 'OUT')
        OR ("eventType" = 'STOCK_IN'  AND "direction" = 'IN')),
  -- **Aplicado quiere decir asentado.** Sin esto, un error de programación
  -- podría dejar un evento en APLICADO sin asiento: Ventas lo daría por hecho,
  -- dejaría de reintentarlo y el saldo nunca se habría movido. Es exactamente
  -- la pérdida silenciosa que toda esta fase está para impedir.
  ADD CONSTRAINT "stock_sale_event_aplicado_tiene_asiento"
    CHECK (("estado" = 'APLICADO') = ("operationId" IS NOT NULL AND "ledgerId" IS NOT NULL)),
  -- Y el que no se aplicó tiene que decir por qué. «Esperando» sin motivo no
  -- se puede destrabar: nadie sabe qué falta cargar.
  ADD CONSTRAINT "stock_sale_event_sin_aplicar_tiene_motivo"
    CHECK ("estado" = 'APLICADO' OR "motivo" IS NOT NULL),
  ADD CONSTRAINT "stock_sale_event_intentos"
    CHECK ("intentos" >= 1);

-- ---------------------------------------------------------------------------
--  Ninguna venta se asienta con el interruptor apagado, ni antes del corte
--
--  Va en la base y no en la aplicación por lo mismo que las otras tres puertas
--  del módulo: la aplicación tiene una ruta pública que recibe de otra
--  aplicación, y una puerta que vive sólo en el código la saltea cualquier
--  camino nuevo que alguien escriba el mes que viene sin acordarse.
--
--  El corte importa tanto como el interruptor, y por la razón simétrica a la de
--  las compras: la mercadería vendida ANTES del corte ya está descontada del
--  conteo inicial —lo que se contó es lo que quedaba—, así que descontarla otra
--  vez la restaría dos veces. Es el mismo error que duplicar un ingreso, con el
--  signo cambiado, y no se ve hasta el siguiente recuento.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION stock_venta_permitida() RETURNS trigger AS $$
DECLARE
  ficticia boolean;
  habilitado boolean;
  corte timestamptz;
BEGIN
  IF NEW."type" NOT IN ('SALE_OUT', 'CUSTOMER_RETURN_IN') THEN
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

-- AFTER y no BEFORE, por lo mismo que los otros dos: un disparador BEFORE corre
-- antes de que PostgreSQL evalúe las CHECK y las claves foráneas de la fila, y
-- se comería sus mensajes. El rechazo sería el mismo y el que lo lee tardaría el
-- doble en entender qué hizo mal.
CREATE TRIGGER "stock_venta_permitida"
  AFTER INSERT ON "stock_ledger"
  FOR EACH ROW EXECUTE FUNCTION stock_venta_permitida();

-- ---------------------------------------------------------------------------
--  El reset de pruebas, con la tabla nueva adentro
--
--  La función existe desde la fase 1 y cada fase que agregó una tabla la
--  volvió a declarar con esa tabla incluida. Si no se hiciera, `limpiarBase`
--  fallaría con «cannot truncate a table referenced in a foreign key
--  constraint» en cuanto una prueba dejara un evento de venta.
--
--  Va primero en la lista, antes que `stock_operation`: es la que referencia.
--  Y sigue negándose a correr contra cualquier base cuyo nombre no diga e2e,
--  test o demo, que es lo que impide que esto borre el libro de producción.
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
