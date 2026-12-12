-- Compra general y publicación de costos hacia Ventas y Caja.

-- Para qué se compró: la empresa o un local puntual.
CREATE TYPE "PurchaseMode" AS ENUM ('GENERAL', 'ENTREGA_DIRECTA');
ALTER TABLE "documents"
  ADD COLUMN "purchaseMode" "PurchaseMode" NOT NULL DEFAULT 'ENTREGA_DIRECTA';

-- El costo publicado por artículo, con su versión y su estado de envío.
CREATE TYPE "VentasPublicationStatus" AS ENUM ('PENDIENTE', 'ENVIADO', 'REVISION');
CREATE TYPE "VentasCostOrigin" AS ENUM ('COMPRA', 'CARGA_INICIAL');

CREATE TABLE "ventas_cost_publications" (
  "id"               TEXT NOT NULL,
  "productId"        TEXT NOT NULL,
  "plu"              INTEGER NOT NULL,
  "version"          INTEGER NOT NULL,
  "costo"            DECIMAL(18,4) NOT NULL,
  "marcajePrevisto"  DECIMAL(9,4),
  "vigenteDesde"     TIMESTAMP(3) NOT NULL,
  "publicacionId"    TEXT NOT NULL,
  "origen"           "VentasCostOrigin" NOT NULL,
  "documentId"       TEXT,
  "sobre"            JSONB NOT NULL,
  "sobreHash"        TEXT NOT NULL,
  "estado"           "VentasPublicationStatus" NOT NULL DEFAULT 'PENDIENTE',
  "intentos"         INTEGER NOT NULL DEFAULT 0,
  "proximoIntentoEn" TIMESTAMP(3),
  "ultimoError"      TEXT,
  "respuesta"        TEXT,
  "createdAt"        TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt"        TIMESTAMP(3) NOT NULL,
  "lastTriedAt"      TIMESTAMP(3),
  "enviadoEn"        TIMESTAMP(3),

  CONSTRAINT "ventas_cost_publications_pkey" PRIMARY KEY ("id")
);

-- Una publicación por artículo y versión, y una clave de sobre única.
CREATE UNIQUE INDEX "ventas_cost_publications_productId_version_key"
  ON "ventas_cost_publications" ("productId", "version");
CREATE UNIQUE INDEX "ventas_cost_publications_publicacionId_key"
  ON "ventas_cost_publications" ("publicacionId");
CREATE INDEX "ventas_cost_publications_estado_createdAt_idx"
  ON "ventas_cost_publications" ("estado", "createdAt");
CREATE INDEX "ventas_cost_publications_plu_idx"
  ON "ventas_cost_publications" ("plu");

ALTER TABLE "ventas_cost_publications"
  ADD CONSTRAINT "ventas_cost_publications_productId_fkey" FOREIGN KEY ("productId")
    REFERENCES "products" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
  ADD CONSTRAINT "ventas_cost_publications_documentId_fkey" FOREIGN KEY ("documentId")
    REFERENCES "documents" ("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- El costo sin impuestos, al lado del comercial. No viaja: el contrato de
-- Ventas tiene un solo campo de costo. Se guarda porque ese campo único
-- alimenta dos cosas que piden números distintos —la ficha del propietario y el
-- margen sobre venta neta— y hace falta tener los dos para poder separarlos.
ALTER TABLE "ventas_cost_publications" ADD COLUMN "costoNeto" DECIMAL(18,4);
