-- ===========================================================================
--  Auditoría de datos históricos · parte 2: STOCK ERP (solo lectura)
--
--  Sólo para bases que YA tienen las tablas de Stock ERP (homologación, demo,
--  pruebas). Producción en `f60c68c` no las tiene: ahí esta parte no aplica.
--  Transacción READ ONLY que termina en ROLLBACK; no usa las tablas nuevas de la
--  corrección, así que corre antes o después de migrar.
--
--  Uso:   psql "$DATABASE_URL" -f scripts/auditoria-recepciones/02-stock-erp.sql
-- ===========================================================================
BEGIN TRANSACTION READ ONLY;
\pset footer off
\pset null '—'

\echo
\echo '== E. Notas de crédito RECIBIDAS como compra (PURCHASE_IN): sumaron existencias =='
\echo 'exceso_stock: lo que entró de más; si el renglón era devolución, falta además su salida (doble efecto).'
SELECT d."fullNumber"   AS nota,
       b.code           AS sucursal,
       p."internalCode" AS plu,
       l.quantity       AS entro,
       i."stockReturn"  AS era_devolucion,
       CASE WHEN i."stockReturn" THEN l.quantity * 2 ELSE l.quantity END AS exceso_stock,
       l."effectiveAt"::date AS fecha,
       l.id             AS movimiento
  FROM stock_ledger l
  JOIN documents d ON d.id = l."documentId"
  JOIN document_items i ON i.id = l."documentItemId"
  JOIN branches b ON b.id = l."branchId"
  JOIN products p ON p.id = l."productId"
 WHERE d."docType" = 'NOTA_CREDITO' AND l.type = 'PURCHASE_IN' AND l.direction = 'IN' AND l."reversesId" IS NULL
   AND NOT EXISTS (SELECT 1 FROM stock_ledger r WHERE r."reversesId" = l.id)
 ORDER BY l."effectiveAt";

\echo
\echo '== F. Devoluciones físicas SIN salida en el libro (la mercadería sigue en el saldo) =='
SELECT d."fullNumber"   AS nota,
       rel."fullNumber" AS factura_original,
       b.code           AS sucursal_de_la_recepcion_original,
       p."internalCode" AS plu,
       i.quantity       AS cantidad_devuelta,
       i.unit           AS unidad,
       i.quantity       AS exceso_stock
  FROM documents d
  JOIN document_items i ON i."documentId" = d.id AND i."stockReturn"
  LEFT JOIN products p ON p.id = i."productId"
  LEFT JOIN documents rel ON rel.id = d."relatedDocumentId"
  LEFT JOIN stock_receipt rr ON rr."documentId" = rel.id
  LEFT JOIN branches b ON b.id = rr."branchId"
 WHERE d."docType" = 'NOTA_CREDITO' AND d.status = 'VALIDADO'
   AND NOT EXISTS (SELECT 1 FROM stock_ledger l WHERE l."documentItemId" = i.id AND l.type = 'SUPPLIER_RETURN_OUT')
 ORDER BY d."issueDate";

\echo
\echo '== G. Doble ingreso remito + factura, por proveedor y artículo =='
\echo 'exceso_stock = ingresado por remitos y facturas − máximo(remitido, facturado). Los pares, en G2.'
WITH papel AS (
  SELECT d."supplierId" prov, i."productId" prod,
         SUM(i.quantity) FILTER (WHERE d."docType" = 'REMITO')  AS remitido,
         SUM(i.quantity) FILTER (WHERE d."docType" = 'FACTURA') AS facturado
    FROM documents d JOIN document_items i ON i."documentId" = d.id
   WHERE d.status = 'VALIDADO' AND d."docType" IN ('REMITO','FACTURA') AND i."productId" IS NOT NULL AND i."expenseKind" IS NULL
   GROUP BY 1,2
), libro AS (
  SELECT d."supplierId" prov, l."productId" prod,
         SUM(l."invoicedQuantity") FILTER (WHERE d."docType" = 'REMITO')  AS entro_remitos,
         SUM(l."invoicedQuantity") FILTER (WHERE d."docType" = 'FACTURA') AS entro_facturas,
         string_agg(DISTINCT b.code, ', ') AS sucursales
    FROM stock_ledger l JOIN documents d ON d.id = l."documentId" JOIN branches b ON b.id = l."branchId"
   WHERE l.type = 'PURCHASE_IN' AND l.direction = 'IN' AND l."reversesId" IS NULL
     AND NOT EXISTS (SELECT 1 FROM stock_ledger r WHERE r."reversesId" = l.id)
     AND d."docType" IN ('REMITO','FACTURA')
   GROUP BY 1,2
)
SELECT s."tradeName" AS proveedor, p."internalCode" AS plu, libro.sucursales,
       COALESCE(papel.remitido,0) AS remitido, COALESCE(papel.facturado,0) AS facturado,
       COALESCE(libro.entro_remitos,0) AS entro_por_remitos, COALESCE(libro.entro_facturas,0) AS entro_por_facturas,
       COALESCE(libro.entro_remitos,0) + COALESCE(libro.entro_facturas,0)
         - GREATEST(COALESCE(papel.remitido,0), COALESCE(papel.facturado,0)) AS exceso_stock
  FROM libro JOIN papel USING (prov, prod)
  JOIN products p ON p.id = libro.prod
  LEFT JOIN suppliers s ON s.id = libro.prov
 WHERE COALESCE(libro.entro_remitos,0) > 0 AND COALESCE(libro.entro_facturas,0) > 0
   AND COALESCE(libro.entro_remitos,0) + COALESCE(libro.entro_facturas,0)
       > GREATEST(COALESCE(papel.remitido,0), COALESCE(papel.facturado,0))
 ORDER BY 1,2;

\echo
\echo '== G2. Pares candidatos recibidos los dos (elegir el par real; puede haber repetidos) =='
WITH ing AS (
  SELECT d.id doc, d."docType" tipo, d."fullNumber" numero, d."supplierId" prov, d."issueDate" fecha,
         l."productId" prod, l."branchId" suc, SUM(l."invoicedQuantity") cant
    FROM stock_ledger l JOIN documents d ON d.id = l."documentId"
   WHERE l.type = 'PURCHASE_IN' AND l.direction = 'IN' AND l."reversesId" IS NULL
     AND NOT EXISTS (SELECT 1 FROM stock_ledger r WHERE r."reversesId" = l.id)
     AND d."docType" IN ('REMITO', 'FACTURA')
   GROUP BY 1,2,3,4,5,6,7
)
SELECT r.numero AS remito, f.numero AS factura, p."internalCode" AS plu,
       br.code AS sucursal_remito, bf.code AS sucursal_factura,
       r.cant AS entro_por_remito, f.cant AS entro_por_factura,
       CASE WHEN r.cant = f.cant THEN 'misma cantidad' ELSE 'parcial' END AS coincidencia
  FROM ing r
  JOIN ing f ON f.tipo = 'FACTURA' AND r.tipo = 'REMITO' AND f.prov = r.prov AND f.prod = r.prod
            AND f.fecha BETWEEN r.fecha - INTERVAL '30 days' AND r.fecha + INTERVAL '30 days'
  JOIN products p ON p.id = r.prod
  JOIN branches br ON br.id = r.suc
  JOIN branches bf ON bf.id = f.suc
 ORDER BY r.fecha, r.numero, (r.cant = f.cant) DESC;

\echo
\echo '== Resumen: exceso estimado de existencias por artículo y sucursal =='
WITH e AS (
  SELECT l."productId" prod, l."branchId" suc,
         CASE WHEN i."stockReturn" THEN l.quantity * 2 ELSE l.quantity END AS exceso, 'NC recibida como compra' AS causa
    FROM stock_ledger l JOIN documents d ON d.id = l."documentId" JOIN document_items i ON i.id = l."documentItemId"
   WHERE d."docType" = 'NOTA_CREDITO' AND l.type = 'PURCHASE_IN' AND l.direction = 'IN' AND l."reversesId" IS NULL
     AND NOT EXISTS (SELECT 1 FROM stock_ledger r WHERE r."reversesId" = l.id)
  UNION ALL
  SELECT i."productId", rr."branchId", i.quantity, 'devolución sin salida'
    FROM documents d JOIN document_items i ON i."documentId" = d.id AND i."stockReturn"
    LEFT JOIN stock_receipt rr ON rr."documentId" = d."relatedDocumentId"
   WHERE d."docType" = 'NOTA_CREDITO' AND d.status = 'VALIDADO'
     AND NOT EXISTS (SELECT 1 FROM stock_ledger l WHERE l."documentItemId" = i.id AND l.type IN ('SUPPLIER_RETURN_OUT', 'PURCHASE_IN'))
  UNION ALL
  -- Doble ingreso remito + factura (estimación agregada de G; se imputa a la sucursal de la factura).
  SELECT g.prod, g.suc, g.exceso, 'remito y factura recibidos los dos'
    FROM (
      SELECT l."productId" prod,
             (array_agg(l."branchId" ORDER BY (d."docType" = 'FACTURA') DESC))[1] AS suc,
             SUM(l."invoicedQuantity") - GREATEST(
               (SELECT COALESCE(SUM(i.quantity),0) FROM documents d2 JOIN document_items i ON i."documentId" = d2.id
                 WHERE d2.status = 'VALIDADO' AND d2."docType" = 'REMITO' AND d2."supplierId" = d."supplierId" AND i."productId" = l."productId"),
               (SELECT COALESCE(SUM(i.quantity),0) FROM documents d2 JOIN document_items i ON i."documentId" = d2.id
                 WHERE d2.status = 'VALIDADO' AND d2."docType" = 'FACTURA' AND d2."supplierId" = d."supplierId" AND i."productId" = l."productId")
             ) AS exceso
        FROM stock_ledger l JOIN documents d ON d.id = l."documentId"
       WHERE l.type = 'PURCHASE_IN' AND l.direction = 'IN' AND l."reversesId" IS NULL
         AND NOT EXISTS (SELECT 1 FROM stock_ledger r WHERE r."reversesId" = l.id)
         AND d."docType" IN ('REMITO','FACTURA')
       GROUP BY l."productId", d."supplierId"
      HAVING COUNT(*) FILTER (WHERE d."docType" = 'REMITO') > 0 AND COUNT(*) FILTER (WHERE d."docType" = 'FACTURA') > 0
    ) g
   WHERE g.exceso > 0
)
SELECT p."internalCode" AS plu, b.code AS sucursal, causa, SUM(exceso) AS exceso_estimado
  FROM e JOIN products p ON p.id = e.prod LEFT JOIN branches b ON b.id = e.suc
 GROUP BY 1,2,3 ORDER BY 1,2,3;

ROLLBACK;
