-- La bandeja de salida hacia otros sistemas.
--
-- Tabla nueva: no modifica ni lee nada de lo que ya existe, así que un
-- comprobante, un pago o una agenda siguen exactamente como están. Mientras el
-- publicador esté apagado —lo está por omisión— esta tabla queda vacía y la
-- aplicación se comporta igual que antes.
CREATE TABLE "integration_outbox" (
    "id" TEXT NOT NULL,
    "destino" "DestinoIntegracion" NOT NULL,
    "eventKey" TEXT NOT NULL,
    "contrato" TEXT NOT NULL,
    "contratoVersion" INTEGER NOT NULL,
    "tipo" TEXT NOT NULL,
    "ambiente" TEXT NOT NULL,
    "sintetico" BOOLEAN NOT NULL DEFAULT true,
    "sobre" JSONB NOT NULL,
    "sobreHash" TEXT NOT NULL,
    "documentId" TEXT,
    "paymentEventId" TEXT,
    "estado" "EstadoDeEnvio" NOT NULL DEFAULT 'PENDIENTE',
    "intentos" INTEGER NOT NULL DEFAULT 0,
    "proximoIntentoEn" TIMESTAMP(3),
    "ultimoError" TEXT,
    "respuesta" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "lastTriedAt" TIMESTAMP(3),
    "enviadoEn" TIMESTAMP(3),

    CONSTRAINT "integration_outbox_pkey" PRIMARY KEY ("id")
);

-- «Un envío por evento y destino», garantizado por la base y no por el código.
-- Dos pedidos concurrentes que intenten encolar el mismo hecho chocan acá.
CREATE UNIQUE INDEX "integration_outbox_destino_eventKey_key"
    ON "integration_outbox"("destino", "eventKey");

-- La cola de envío: lo pendiente de un destino cuyo próximo intento ya venció.
CREATE INDEX "integration_outbox_destino_estado_proximoIntentoEn_idx"
    ON "integration_outbox"("destino", "estado", "proximoIntentoEn");
CREATE INDEX "integration_outbox_documentId_idx" ON "integration_outbox"("documentId");

-- Si se borra el comprobante se van sus eventos; si se borra un evento de pago
-- el envío queda, con la referencia en nulo: ya se mandó o se va a mandar, y
-- perder el rastro de lo que salió sería peor que conservarlo huérfano.
ALTER TABLE "integration_outbox" ADD CONSTRAINT "integration_outbox_documentId_fkey"
    FOREIGN KEY ("documentId") REFERENCES "documents"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "integration_outbox" ADD CONSTRAINT "integration_outbox_paymentEventId_fkey"
    FOREIGN KEY ("paymentEventId") REFERENCES "payment_events"("id") ON DELETE SET NULL ON UPDATE CASCADE;
