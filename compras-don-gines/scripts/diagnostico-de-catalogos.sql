-- ===========================================================================
--  Diagnóstico de los catálogos: cuántos artículos hay y cómo están.
--
--  **Esto no escribe nada.** No hay un INSERT, un UPDATE, un DELETE ni un
--  ALTER en todo el archivo, y la transacción se abre de sólo lectura para que
--  la base lo impida aunque alguien pegue algo de más por error.
--
--  Para qué: antes de tocar un catálogo hay que saber qué tiene adentro.
--  Cuántos artículos están atados al maestro de Ventas, cuántos no, cuántos se
--  repiten, cuáles tienen la unidad en discusión y cuáles son insumos internos
--  que nunca van a tener PLU. Separando lo que es una discrepancia de lo que es
--  un artículo de prueba.
--
--  CÓMO CORRERLO (Render → la base de Compras → Connect → PSQL Command):
--
--      psql "<la cadena de conexión que da Render>" -f diagnostico-de-catalogos.sql
--
--  O pegando el contenido en la consola de Render. Si preferís guardarlo:
--
--      psql "<cadena>" -f diagnostico-de-catalogos.sql > diagnostico.txt
--
--  Lo que sale es texto: pasámelo y lo leo. **No incluye nombres de clientes,
--  importes ni datos de proveedores**: son cuentas de artículos y códigos.
--
--  LO QUE ESTE ARCHIVO *NO* PUEDE CONTESTAR, y por qué: cuántos artículos
--  vendibles tiene Caja y cuáles no tienen correspondencia acá. Ese dato no
--  vive en esta base —es el maestro de Ventas— y el cruce lo hace la pantalla
--  de vínculos, que lee el maestro firmado. Las cuentas de abajo son de este
--  lado.
-- ===========================================================================

BEGIN TRANSACTION READ ONLY;

\echo '== 0. Dónde estoy parada =================================================='
SELECT current_database() AS base,
       now()              AS momento,
       (SELECT count(*) FROM "_prisma_migrations" WHERE finished_at IS NOT NULL)
         AS migraciones_aplicadas,
       (SELECT "migration_name" FROM "_prisma_migrations"
         WHERE finished_at IS NOT NULL ORDER BY finished_at DESC LIMIT 1)
         AS ultima_migracion;

\echo ''
\echo '== 1. El estado del vínculo con el maestro de Ventas ======================'
\echo '-- VINCULADO: ata y publica. PENDIENTE: todavía nadie lo miró.'
\echo '-- EN_REVISION: hay un conflicto y lo mira una persona.'
\echo '-- SIN_CORRESPONDENCIA: no es un artículo de Ventas (puede ser un insumo).'
SELECT "ventasVinculo"                                   AS estado,
       count(*)                                          AS articulos,
       count(*) FILTER (WHERE "active")                  AS activos,
       count(*) FILTER (WHERE NOT "active")              AS inactivos,
       round(100.0 * count(*) / NULLIF(sum(count(*)) OVER (), 0), 1) AS porcentaje
  FROM "products"
 GROUP BY 1
 ORDER BY 2 DESC;

\echo ''
\echo '== 2. ¿El código interno coincide con el PLU que quedó vinculado? ========='
\echo '-- Esta es la cuenta que motivó todo: el código interno de Compras viene'
\echo '-- del Control de Stock anterior y puede ser OTRO número. Donde no'
\echo '-- coinciden, la pantalla vieja mostraba el equivocado.'
SELECT CASE
         WHEN "ventasPlu" IS NULL                              THEN 'sin PLU vinculado'
         WHEN "internalCode" !~ '^[0-9]{1,5}$'                 THEN 'el código interno no es un número'
         WHEN "internalCode"::int = "ventasPlu"                THEN 'coinciden'
         ELSE                                                       'DISTINTOS'
       END                      AS situacion,
       count(*)                 AS articulos
  FROM "products"
 GROUP BY 1
 ORDER BY 2 DESC;

\echo ''
\echo '-- Los veinte primeros que difieren, para mirarlos de a uno:'
SELECT "internalCode" AS codigo_interno,
       "ventasPlu"    AS plu_de_caja,
       "normalizedName" AS articulo,
       "ventasVinculo" AS estado
  FROM "products"
 WHERE "ventasPlu" IS NOT NULL
   AND "internalCode" ~ '^[0-9]{1,5}$'
   AND "internalCode"::int <> "ventasPlu"
 ORDER BY "internalCode"
 LIMIT 20;

\echo ''
\echo '== 3. Duplicados potenciales ============================================='
\echo '-- (a) Dos fichas distintas atadas al MISMO artículo de Ventas. Es el'
\echo '--     duplicado que más importa: dos fichas que son el mismo producto.'
SELECT "ventasArticuloId"                       AS articulo_de_ventas,
       count(*)                                 AS fichas,
       string_agg("internalCode", ', ' ORDER BY "internalCode") AS codigos_internos
  FROM "products"
 WHERE "ventasArticuloId" IS NOT NULL
 GROUP BY 1
HAVING count(*) > 1
 ORDER BY 2 DESC
 LIMIT 30;

\echo ''
\echo '-- (b) Dos fichas con el mismo nombre normalizado. Puede ser un duplicado'
\echo '--     o dos presentaciones distintas: hay que mirarlo, no fusionarlo.'
SELECT "normalizedName"                         AS nombre,
       count(*)                                 AS fichas,
       string_agg("internalCode", ', ' ORDER BY "internalCode") AS codigos_internos,
       count(*) FILTER (WHERE "active")         AS activos
  FROM "products"
 GROUP BY 1
HAVING count(*) > 1
 ORDER BY 2 DESC, 1
 LIMIT 30;

\echo ''
\echo '-- (c) El mismo código de barras en dos fichas.'
SELECT "barcode"                                AS codigo_de_barras,
       count(*)                                 AS fichas,
       string_agg("internalCode", ', ' ORDER BY "internalCode") AS codigos_internos
  FROM "products"
 WHERE "barcode" IS NOT NULL AND "barcode" <> ''
 GROUP BY 1
HAVING count(*) > 1
 ORDER BY 2 DESC
 LIMIT 30;

\echo ''
\echo '== 4. Unidades: dónde no cierran entre sí ================================='
\echo '-- Tres unidades conviven: la que dice el catálogo (catalogUnit), la que'
\echo '-- se aprobó para el libro (stockUnit) y la de compra (purchaseUnit).'
\echo '-- Que difieran puede ser legítimo —el proveedor factura cajas y el local'
\echo '-- cuenta kilos— o un error. Se informa, no se corrige.'
SELECT c."status"                        AS estado_de_la_unidad,
       c."stockUnit"                     AS unidad_de_existencia,
       p."catalogUnit"                   AS unidad_del_catalogo,
       p."purchaseUnit"                  AS unidad_de_compra,
       count(*)                          AS articulos
  FROM "products" p
  LEFT JOIN "product_stock_config" c ON c."productId" = p."id"
 GROUP BY 1, 2, 3, 4
 ORDER BY 5 DESC
 LIMIT 30;

\echo ''
\echo '-- Los que tienen unidad aprobada DISTINTA de la del catálogo:'
SELECT p."internalCode" AS codigo_interno,
       p."ventasPlu"    AS plu_de_caja,
       p."normalizedName" AS articulo,
       c."stockUnit"    AS aprobada,
       p."catalogUnit"  AS catalogo
  FROM "products" p
  JOIN "product_stock_config" c ON c."productId" = p."id"
 WHERE c."status" = 'APROBADA'
   AND p."catalogUnit" IS NOT NULL
   -- A texto los dos: son enums distintos y PostgreSQL no los compara directo.
   AND c."stockUnit"::text IS DISTINCT FROM p."catalogUnit"::text
 ORDER BY p."internalCode"
 LIMIT 30;

\echo ''
\echo '== 5. Artículos sin vincular que SÍ se mueven ============================='
\echo '-- Son los urgentes: tienen compras o existencias, así que un movimiento'
\echo '-- suyo no puede publicar su costo ni descontar en Caja. Los que no se'
\echo '-- mueven pueden esperar.'
SELECT count(*) FILTER (WHERE m.compras > 0)                      AS con_compras,
       count(*) FILTER (WHERE m.asientos > 0)                     AS con_asientos_de_stock,
       count(*) FILTER (WHERE m.compras = 0 AND m.asientos = 0)   AS sin_movimiento_ninguno
  FROM "products" p
  JOIN LATERAL (
        SELECT (SELECT count(*) FROM "purchase_movements" pm WHERE pm."productId" = p."id") AS compras,
               (SELECT count(*) FROM "stock_ledger" sl WHERE sl."productId" = p."id")       AS asientos
       ) m ON true
 WHERE p."ventasVinculo" <> 'VINCULADO';

\echo ''
\echo '-- Los veinte sin vincular con más compras encima:'
SELECT p."internalCode" AS codigo_interno,
       p."normalizedName" AS articulo,
       p."ventasVinculo" AS estado,
       (SELECT count(*) FROM "purchase_movements" pm WHERE pm."productId" = p."id") AS compras,
       (SELECT count(*) FROM "stock_ledger" sl WHERE sl."productId" = p."id")       AS asientos
  FROM "products" p
 WHERE p."ventasVinculo" <> 'VINCULADO'
 ORDER BY 4 DESC, 5 DESC
 LIMIT 20;

\echo ''
\echo '== 6. Candidatos a insumo interno ========================================'
\echo '-- Un insumo no vendible (pan rallado, bandejas, condimentos) NO tiene que'
\echo '-- tener PLU: no es una falla de vinculación, es otra cosa. La señal es un'
\echo '-- código interno que no es un número de PLU.'
SELECT count(*) FILTER (WHERE "internalCode" ~ '^[0-9]{1,5}$')  AS codigo_con_forma_de_plu,
       count(*) FILTER (WHERE "internalCode" !~ '^[0-9]{1,5}$') AS codigo_sin_forma_de_plu
  FROM "products"
 WHERE "ventasVinculo" <> 'VINCULADO';

\echo ''
SELECT "internalCode" AS codigo_interno, "normalizedName" AS articulo, "active" AS activo
  FROM "products"
 WHERE "ventasVinculo" <> 'VINCULADO'
   AND "internalCode" !~ '^[0-9]{1,5}$'
 ORDER BY "internalCode"
 LIMIT 30;

\echo ''
\echo '== 7. Códigos de proveedor: cuántos hay y a cuántos artículos apuntan ====='
\echo '-- Varios códigos de proveedores distintos pueden ser el mismo producto.'
\echo '-- Eso es correcto y se conserva: no se crea un PLU por proveedor.'
SELECT s."tradeName"                        AS proveedor,
       count(DISTINCT a."productId")        AS articulos_con_codigo,
       count(*)                             AS codigos,
       count(DISTINCT a."productId") FILTER (
         WHERE p."ventasVinculo" = 'VINCULADO')  AS ya_vinculados
  FROM "product_aliases" a
  JOIN "products" p  ON p."id" = a."productId"
  LEFT JOIN "suppliers" s ON s."id" = a."supplierId"
 WHERE a."supplierCode" IS NOT NULL
 GROUP BY 1
 ORDER BY 2 DESC;

\echo ''
\echo '== 8. Lo que es de prueba, separado ======================================='
\echo '-- Para que no se mezcle con las discrepancias de verdad. El criterio es'
\echo '-- el nombre: lo que se llama demo, prueba o test.'
SELECT count(*) FILTER (WHERE "normalizedName" ~* '(demo|prueba|test)') AS parecen_de_prueba,
       count(*) FILTER (WHERE "normalizedName" !~* '(demo|prueba|test)') AS el_resto
  FROM "products";

\echo ''
SELECT "internalCode" AS codigo_interno, "normalizedName" AS articulo,
       "active" AS activo, "ventasVinculo" AS estado
  FROM "products"
 WHERE "normalizedName" ~* '(demo|prueba|test)'
 ORDER BY "internalCode"
 LIMIT 30;

\echo ''
\echo '== 9. El libro, para saber contra qué estamos ============================='
SELECT (SELECT count(*) FROM "stock_ledger")                          AS asientos_en_el_libro,
       (SELECT count(*) FROM "stock_balance")                         AS saldos_vivos,
       (SELECT count(*) FROM "stock_count_session"
         WHERE "status" = 'CONFIRMADA')                               AS aperturas_confirmadas,
       (SELECT count(*) FROM "product_stock_activation"
         WHERE "state" = 'ACTIVO')                                    AS activaciones_activas;

COMMIT;

\echo ''
\echo '== Listo. Nada se escribió: la transacción era de sólo lectura. =========='
