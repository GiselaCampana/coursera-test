-- Volver atrás los movimientos de la Caja en el libro.
--
-- Primero se vuelve el código a la versión anterior (que no conoce la ruta ni
-- la tabla) y recién después esto. Lo que la Caja ya asentó NO se toca: vive en
-- el libro (`stock_ledger`), que es inmutable. Se pierde la bandeja de entrada
-- (qué llegó, qué quedó pendiente y cómo se resolvió).
--
-- Los valores agregados a los enums (MOVIMIENTO_CAJA, ELABORACION,
-- PRODUCTION_OUT, PRODUCTION_IN) quedan: PostgreSQL no los quita y el código
-- anterior no los usa. La regla tipo ↔ dirección ampliada también queda: si ya
-- hay elaboraciones asentadas, volver a la anterior las rechazaría.

DROP TRIGGER IF EXISTS "stock_caja_permitida" ON "stock_ledger";
DROP FUNCTION IF EXISTS stock_caja_permitida();
ALTER TABLE "stock_module_setting" DROP CONSTRAINT IF EXISTS "stock_module_setting_caja_con_motivo";
ALTER TABLE "stock_module_setting" DROP CONSTRAINT IF EXISTS "stock_module_setting_caja_changed_by_fkey";
ALTER TABLE "stock_module_setting"
  DROP COLUMN IF EXISTS "realCajaMovementsEnabled",
  DROP COLUMN IF EXISTS "cajaChangedById",
  DROP COLUMN IF EXISTS "cajaChangedAt",
  DROP COLUMN IF EXISTS "cajaReason";
DROP TABLE IF EXISTS "stock_caja_movimiento";
