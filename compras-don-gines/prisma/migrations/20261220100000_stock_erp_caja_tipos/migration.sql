-- Movimientos de Ventas y Caja en el libro (20/12/2026): tipos nuevos.
--
-- Va sola porque PostgreSQL no deja usar un valor de enum en la misma
-- transacción que lo agrega. Aditiva: los valores existentes no cambian.

ALTER TYPE "StockOperationKind" ADD VALUE IF NOT EXISTS 'MOVIMIENTO_CAJA';
ALTER TYPE "StockOperationKind" ADD VALUE IF NOT EXISTS 'ELABORACION';
ALTER TYPE "StockMovementType" ADD VALUE IF NOT EXISTS 'PRODUCTION_OUT';
ALTER TYPE "StockMovementType" ADD VALUE IF NOT EXISTS 'PRODUCTION_IN';
