-- Stock ERP: la elaboración de la Caja (una operación que consume insumos y produce productos).
--
-- Va sola por lo mismo que 20261221020000: PostgreSQL no deja usar un valor de enum recién
-- agregado en la misma transacción que lo agregó, y la migración que sigue los nombra.

ALTER TYPE "StockOperationKind" ADD VALUE IF NOT EXISTS 'ELABORACION';
ALTER TYPE "StockMovementType" ADD VALUE IF NOT EXISTS 'PRODUCTION_OUT';
ALTER TYPE "StockMovementType" ADD VALUE IF NOT EXISTS 'PRODUCTION_IN';
