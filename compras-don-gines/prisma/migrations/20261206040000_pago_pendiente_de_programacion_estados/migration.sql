-- Un estado nuevo para la agenda: la factura existe y todavía no se decidió cuándo pagarla.
--
-- Va en su propia migración y no junto a la que usa el valor porque PostgreSQL
-- no deja usar un valor de enum en la misma transacción en que se lo agrega.
-- Separarlas es la convención del proyecto (sufijo `_estados`), no una
-- preferencia de estilo: juntas, el `migrate deploy` falla en producción.
ALTER TYPE "PaymentStatus" ADD VALUE IF NOT EXISTS 'PENDIENTE_DE_PROGRAMACION';
