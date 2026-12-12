-- El vínculo de cada artículo de Compras con el maestro de Ventas y Caja.
--
-- Agrega columnas y no toca ninguna: el id local, las facturas, los costos
-- históricos y los saldos quedan donde estaban. Vincular es agregar una
-- referencia, no reemplazar la identidad.

CREATE TYPE "VentasLinkState" AS ENUM (
  'PENDIENTE',
  'VINCULADO',
  'EN_REVISION',
  'SIN_CORRESPONDENCIA'
);

ALTER TABLE "products"
  ADD COLUMN "ventasArticuloId"   TEXT,
  ADD COLUMN "ventasPlu"          INTEGER,
  ADD COLUMN "ventasVinculo"      "VentasLinkState" NOT NULL DEFAULT 'PENDIENTE',
  ADD COLUMN "ventasVinculoPor"   TEXT,
  ADD COLUMN "ventasVinculoEn"    TIMESTAMP(3),
  ADD COLUMN "ventasVinculoPorId" TEXT,
  ADD COLUMN "ventasVinculoNota"  TEXT;

-- Un artículo de Ventas se vincula con un solo artículo de Compras. Dos fichas
-- locales apuntando al mismo maestro publicarían dos costos para el mismo PLU
-- y se pisarían entre ellas; la base lo impide en vez de confiar en el código.
CREATE UNIQUE INDEX "products_ventasArticuloId_key"
  ON "products" ("ventasArticuloId");
CREATE INDEX "products_ventasVinculo_idx" ON "products" ("ventasVinculo");

ALTER TABLE "products"
  ADD CONSTRAINT "products_ventasVinculoPorId_fkey" FOREIGN KEY ("ventasVinculoPorId")
    REFERENCES "users" ("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- A qué artículo de Ventas salió cada costo publicado. Copiado al publicar: si
-- mañana se corrige el vínculo, el registro tiene que decir hacia cuál salió.
ALTER TABLE "ventas_cost_publications" ADD COLUMN "ventasArticuloId" TEXT;
