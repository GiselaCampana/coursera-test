-- Los tipos enumerados de la bandeja de salida hacia otros sistemas.
--
-- Van en su propia migración, separados de la tabla que los usa, por la misma
-- razón que el estado de pago: PostgreSQL no deja usar un valor de enum en la
-- misma transacción en que se lo crea. Acá los tipos son nuevos —no se agregan
-- valores a uno existente— así que el riesgo es menor, pero la convención del
-- proyecto (sufijo `_estados`) se respeta igual: separarlos nunca falla, y
-- juntarlos falla justo en producción.
CREATE TYPE "DestinoIntegracion" AS ENUM ('CONTABILIDAD');
CREATE TYPE "EstadoDeEnvio" AS ENUM ('PENDIENTE', 'ENVIADO', 'REVISION', 'AGOTADO');
