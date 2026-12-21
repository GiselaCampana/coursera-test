-- ===========================================================================
--  Antes de conectar la lectura del maestro: qué hay esperando y qué está
--  encendido.
--
--  **Esto no escribe nada.** No hay un INSERT, un UPDATE, un DELETE ni un
--  ALTER en todo el archivo, y la transacción se abre de sólo lectura para que
--  la base lo impida aunque alguien pegue algo de más por error.
--
--  Para qué: la pantalla de la bandeja muestra las últimas 200 filas y no dice
--  cuántas hay en total. Antes de cargar las variables de conexión hace falta
--  el número entero, porque si alguna vez se encendiera el envío, lo que está
--  anotado como PENDIENTE sale solo: la bandeja se vacía sola cada minuto.
--
--  CÓMO CORRERLO (Render -> la base de Compras -> Connect -> PSQL Command):
--
--      psql "<la cadena de conexión que da Render>" -f antes-de-conectar-el-maestro.sql
--
--  O pegando el contenido en la consola. Si preferís guardarlo:
--
--      psql "<cadena>" -f antes-de-conectar-el-maestro.sql > antes-de-conectar.txt
--
--  Lo que sale son cuentas y fechas. **No incluye importes de comprobantes,
--  nombres de clientes ni ningún secreto.**
-- ===========================================================================

BEGIN TRANSACTION READ ONLY;

\echo '== 1. La bandeja de salida hacia Caja, COMPLETA ==========================='
\echo '-- PENDIENTE es lo que saldría solo si el envío llegara a encenderse.'
\echo '-- Este es el número que la pantalla no muestra: ella corta en 200.'

SELECT
  "estado",
  COUNT(*)                        AS filas,
  MIN("createdAt")::date          AS la_mas_vieja,
  MAX("createdAt")::date          AS la_mas_nueva,
  SUM(CASE WHEN "intentos" > 0 THEN 1 ELSE 0 END) AS con_intentos_previos
FROM "ventas_cost_publications"
GROUP BY "estado"
ORDER BY "estado";

\echo ''
\echo '-- Y el total, por si no hubiera ninguna fila agrupada:'
SELECT COUNT(*) AS total_de_publicaciones FROM "ventas_cost_publications";

\echo ''
\echo '== 2. Los interruptores del stock real ===================================='
\echo '-- Los cinco tienen que estar en false para que nada real se escriba.'
\echo '-- realSalesEnabled es el que decide si una venta de la Caja descuenta.'

SELECT
  "realOpeningEnabled"           AS aperturas_reales,
  "realPurchaseReceiptsEnabled"  AS recepciones_reales,
  "realTransfersEnabled"         AS traslados_reales,
  "realCorrectionsEnabled"       AS correcciones_reales,
  "realSalesEnabled"             AS ventas_reales
FROM "stock_module_setting";

\echo ''
\echo '-- Si la consulta anterior no devuelve ninguna fila, no hay configuración'
\echo '-- guardada todavía y los cinco valen false por omisión del esquema.'

\echo ''
\echo '== 3. Movimientos de venta que ya llegaron ================================'
\echo '-- Si la Caja nunca mandó nada, esto tiene que dar cero en todo.'

SELECT "estado", COUNT(*) AS filas, MAX("createdAt")::date AS el_mas_nuevo
FROM "stock_sale_event"
GROUP BY "estado"
ORDER BY "estado";

\echo ''
\echo '== 4. El libro de stock: ¿hay asientos reales? ============================'
\echo '-- Un libro vacío confirma que no se escribió ninguna existencia todavía.'

SELECT COUNT(*) AS asientos_en_el_libro FROM "stock_ledger";

COMMIT;
