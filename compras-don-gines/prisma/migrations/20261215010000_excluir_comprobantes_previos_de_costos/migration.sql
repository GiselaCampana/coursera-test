BEGIN;
-- Los comprobantes que ya existen, incluidos los borradores, eran de prueba.
ALTER TABLE "documents" ADD COLUMN "ventasCostosExcluidos" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "documents" ALTER COLUMN "ventasCostosExcluidos" SET DEFAULT false;
COMMIT;
