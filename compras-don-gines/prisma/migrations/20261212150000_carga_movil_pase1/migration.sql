-- Carga móvil, pase 1: compra general, pesos con tara y aviso de suba de costo.

-- Para qué se compró: la empresa o un local puntual.
CREATE TYPE "PurchaseMode" AS ENUM ('GENERAL', 'ENTREGA_DIRECTA');
ALTER TABLE "documents"
  ADD COLUMN "purchaseMode" "PurchaseMode" NOT NULL DEFAULT 'ENTREGA_DIRECTA';

-- Los pesos de la recepción, separados del peso que imprime el proveedor.
CREATE TYPE "WeightBasis" AS ENUM ('NETO', 'BRUTO');
CREATE TYPE "WeightOrigin" AS ENUM ('BRUTO_MENOS_TARA', 'NETO_MEDIDO', 'NETO_CORREGIDO', 'SIN_MEDICION');
ALTER TABLE "document_items"
  ADD COLUMN "invoicedWeightBasis"      "WeightBasis",
  ADD COLUMN "invoicedWeightIsMeasured" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "grossWeightKg"            DECIMAL(14,3),
  ADD COLUMN "tarePerPackageKg"         DECIMAL(14,3),
  ADD COLUMN "weightOrigin"             "WeightOrigin",
  ADD COLUMN "weightCorrectionReason"   TEXT;

-- Ventas y Caja como destino de la bandeja de integración.
ALTER TYPE "DestinoIntegracion" ADD VALUE 'VENTAS';

-- La suba de costo esperando que un propietario decida.
CREATE TYPE "PriceReviewDecision" AS ENUM ('PENDIENTE', 'REVISAR_VENTA', 'MANTENER_PRECIO');

CREATE TABLE "price_reviews" (
  "id"                   TEXT NOT NULL,
  "documentId"           TEXT NOT NULL,
  "productId"            TEXT NOT NULL,
  "supplierId"           TEXT,
  "unit"                 "PurchaseUnit" NOT NULL,
  "previousUnitNetPrice" DECIMAL(18,4),
  "currentUnitNetPrice"  DECIMAL(18,4) NOT NULL,
  "increasePct"          DECIMAL(12,6),
  "decision"             "PriceReviewDecision" NOT NULL DEFAULT 'PENDIENTE',
  "decidedById"          TEXT,
  "decidedAt"            TIMESTAMP(3),
  "requestedById"        TEXT NOT NULL,
  "createdAt"            TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "price_reviews_pkey" PRIMARY KEY ("id")
);

-- Un aviso por artículo, unidad y factura: reconfirmar no duplica el aviso.
CREATE UNIQUE INDEX "price_reviews_documentId_productId_unit_key"
  ON "price_reviews" ("documentId", "productId", "unit");
CREATE INDEX "price_reviews_decision_createdAt_idx"
  ON "price_reviews" ("decision", "createdAt");

ALTER TABLE "price_reviews"
  ADD CONSTRAINT "price_reviews_documentId_fkey" FOREIGN KEY ("documentId")
    REFERENCES "documents" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
  ADD CONSTRAINT "price_reviews_productId_fkey" FOREIGN KEY ("productId")
    REFERENCES "products" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
  ADD CONSTRAINT "price_reviews_supplierId_fkey" FOREIGN KEY ("supplierId")
    REFERENCES "suppliers" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
  ADD CONSTRAINT "price_reviews_decidedById_fkey" FOREIGN KEY ("decidedById")
    REFERENCES "users" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
  ADD CONSTRAINT "price_reviews_requestedById_fkey" FOREIGN KEY ("requestedById")
    REFERENCES "users" ("id") ON DELETE RESTRICT ON UPDATE CASCADE;
