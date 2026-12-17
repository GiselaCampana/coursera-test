-- El reparto de una recepción entre sucursales.
--
-- Una fila por renglón y sucursal, con la cantidad en unidad de existencia.
-- Sin filas, el renglón entra entero en la sucursal del comprobante, que es
-- como funcionó siempre: esta migración no cambia ninguna recepción existente.
--
-- Es aditiva. Crea una tabla nueva y cuatro claves foráneas que apuntan DESDE
-- ella hacia documentos, renglones, sucursales y usuarios. No agrega, borra ni
-- vuelve obligatoria ninguna columna de Compras, no escribe un solo dato y no
-- enciende ningún interruptor.

-- CreateTable
CREATE TABLE "stock_receipt_split" (
    "id" TEXT NOT NULL,
    "documentId" TEXT NOT NULL,
    "documentItemId" TEXT NOT NULL,
    "branchId" TEXT NOT NULL,
    "quantity" DECIMAL(14,3) NOT NULL,
    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "stock_receipt_split_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "stock_receipt_split_documentId_idx" ON "stock_receipt_split"("documentId");

-- CreateIndex
CREATE INDEX "stock_receipt_split_branchId_idx" ON "stock_receipt_split"("branchId");

-- CreateIndex
CREATE UNIQUE INDEX "stock_receipt_split_documentItemId_branchId_key" ON "stock_receipt_split"("documentItemId", "branchId");

-- AddForeignKey
ALTER TABLE "stock_receipt_split" ADD CONSTRAINT "stock_receipt_split_documentId_fkey" FOREIGN KEY ("documentId") REFERENCES "documents"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "stock_receipt_split" ADD CONSTRAINT "stock_receipt_split_documentItemId_fkey" FOREIGN KEY ("documentItemId") REFERENCES "document_items"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "stock_receipt_split" ADD CONSTRAINT "stock_receipt_split_branchId_fkey" FOREIGN KEY ("branchId") REFERENCES "branches"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "stock_receipt_split" ADD CONSTRAINT "stock_receipt_split_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

