-- Stock ERP, fase 9: la clase de operación de una venta.
--
-- Va SOLA, en su propia migración, por lo mismo que la fase 3: PostgreSQL no
-- deja usar un valor de enum recién agregado dentro de la misma transacción que
-- lo agregó. La migración que sigue crea un disparador que nombra 'VENTA', y si
-- el ALTER TYPE viviera ahí fallaría con «unsafe use of new value of enum type».
--
-- Una venta y la devolución de un cliente son la misma clase de operación: las
-- dos nacen de un hecho de la caja, no de un papel de Compras.

ALTER TYPE "StockOperationKind" ADD VALUE IF NOT EXISTS 'VENTA';
