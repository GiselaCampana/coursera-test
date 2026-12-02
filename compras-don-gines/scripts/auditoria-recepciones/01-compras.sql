-- ===========================================================================
--  Auditoría de datos históricos · parte 1: COMPRAS (solo lectura)
--
--  Corre sobre cualquier base de Compras, incluida PRODUCCIÓN (`f60c68c`): usa
--  solamente tablas que ya existen ahí. No escribe nada: la transacción es READ
--  ONLY y termina en ROLLBACK.
--
--  Uso:   psql "$DATABASE_URL" -f scripts/auditoria-recepciones/01-compras.sql
--
--  Cada consulta lista CASOS PARA REVISAR, no correcciones. El «efecto
--  estimado» es lo que el caso infla o desvía hoy; la decisión de corregirlo es
--  de una persona, caso por caso.
-- ===========================================================================
BEGIN TRANSACTION READ ONLY;
\pset footer off
\pset null '—'

\echo
\echo '== A. Remitos con pago programado (la deuda tiene que salir de la factura) =='
\echo 'efecto_deuda: lo que el remito suma hoy al saldo del proveedor y a la agenda.'
SELECT d.id                       AS documento,
       d."fullNumber"             AS remito,
       s."tradeName"              AS proveedor,
       b.code                     AS sucursal,
       d."issueDate"::date        AS fecha,
       ps."plannedAmount"         AS agendado,
       ps."paidAmount"            AS pagado,
       ps.status                  AS estado_pago,
       ps."plannedAmount" - ps."paidAmount" AS efecto_deuda,
       CASE WHEN ps."paidAmount" > 0
            THEN 'SE PAGÓ CONTRA EL REMITO: verificar que no se pagó también la factura'
            ELSE 'Cancelar la agenda del remito' END AS revisar
  FROM documents d
  JOIN payment_schedules ps ON ps."documentId" = d.id
  JOIN branches b ON b.id = d."branchId"
  LEFT JOIN suppliers s ON s.id = d."supplierId"
 WHERE d."docType" = 'REMITO' AND d.status = 'VALIDADO' AND ps.status <> 'CANCELADO'
 ORDER BY d."issueDate", d."fullNumber";

\echo
\echo '== B. Misma mercadería en remito y factura: estimación por proveedor y artículo =='
\echo 'Si cada remito termina facturado, la mercadería real es lo facturado; lo remitido se cuenta de más en'
\echo 'los informes de compras (kilos_contados_de_mas) y su agenda infla la deuda (deuda_inflada).'
WITH t AS (
  SELECT d."supplierId" prov, i."productId" prod, i.unit,
         SUM(i.quantity) FILTER (WHERE d."docType" = 'REMITO')  AS remitido,
         SUM(i.quantity) FILTER (WHERE d."docType" = 'FACTURA') AS facturado,
         COUNT(DISTINCT d.id) FILTER (WHERE d."docType" = 'REMITO')  AS remitos,
         COUNT(DISTINCT d.id) FILTER (WHERE d."docType" = 'FACTURA') AS facturas
    FROM documents d JOIN document_items i ON i."documentId" = d.id
   WHERE d.status = 'VALIDADO' AND d."docType" IN ('REMITO', 'FACTURA')
     AND i."productId" IS NOT NULL AND i."expenseKind" IS NULL
   GROUP BY 1,2,3
)
SELECT s."tradeName" AS proveedor, p."internalCode" AS plu, p."normalizedName" AS articulo, t.unit AS unidad,
       t.remitos, COALESCE(t.remitido, 0) AS remitido, t.facturas, COALESCE(t.facturado, 0) AS facturado,
       LEAST(COALESCE(t.remitido, 0), COALESCE(t.facturado, 0)) AS kilos_contados_de_mas,
       COALESCE((SELECT SUM(ps."plannedAmount" - ps."paidAmount")
                   FROM documents d2 JOIN payment_schedules ps ON ps."documentId" = d2.id
                  WHERE d2."docType" = 'REMITO' AND d2.status = 'VALIDADO' AND d2."supplierId" = t.prov
                    AND ps.status <> 'CANCELADO'
                    AND EXISTS (SELECT 1 FROM document_items i2 WHERE i2."documentId" = d2.id AND i2."productId" = t.prod)), 0) AS deuda_inflada
  FROM t
  JOIN products p ON p.id = t.prod
  LEFT JOIN suppliers s ON s.id = t.prov
 WHERE COALESCE(t.remitido, 0) > 0 AND COALESCE(t.facturado, 0) > 0
 ORDER BY 1, 2;

\echo
\echo '== B2. Pares candidatos remito ↔ factura (±30 días). Un remito puede aparecer con varias facturas: elegir el par real. =='
WITH r AS (
  SELECT d.id doc, d."fullNumber" numero, d."supplierId" prov, d."branchId" suc, d."issueDate" fecha,
         i."productId" prod, SUM(i.quantity) cant, i.unit
    FROM documents d JOIN document_items i ON i."documentId" = d.id
   WHERE d."docType" = 'REMITO' AND d.status = 'VALIDADO' AND i."productId" IS NOT NULL AND i."expenseKind" IS NULL
   GROUP BY 1,2,3,4,5,6,8
), f AS (
  SELECT d.id doc, d."fullNumber" numero, d."supplierId" prov, d."branchId" suc, d."issueDate" fecha,
         i."productId" prod, SUM(i.quantity) cant, i.unit
    FROM documents d JOIN document_items i ON i."documentId" = d.id
   WHERE d."docType" = 'FACTURA' AND d.status = 'VALIDADO' AND i."productId" IS NOT NULL AND i."expenseKind" IS NULL
   GROUP BY 1,2,3,4,5,6,8
)
SELECT r.numero AS remito, f.numero AS factura, p."internalCode" AS plu,
       br.code AS sucursal_remito, bf.code AS sucursal_factura,
       r.cant AS cant_remito, f.cant AS cant_factura, r.unit AS unidad,
       (f.fecha::date - r.fecha::date) AS dias_entre,
       CASE WHEN r.cant = f.cant THEN 'misma cantidad' ELSE 'parcial' END AS coincidencia
  FROM r
  JOIN f ON f.prov = r.prov AND f.prod = r.prod AND f.unit = r.unit
        AND f.fecha BETWEEN r.fecha - INTERVAL '30 days' AND r.fecha + INTERVAL '30 days'
  JOIN products p ON p.id = r.prod
  JOIN branches br ON br.id = r.suc
  JOIN branches bf ON bf.id = f.suc
 ORDER BY r.fecha, r.numero, (r.cant = f.cant) DESC, abs(f.fecha::date - r.fecha::date);

\echo
\echo '== C. Notas de crédito con devolución física: estado del movimiento de mercadería en Compras =='
\echo 'En Compras la cantidad debe ser NEGATIVA en el renglón devuelto y CERO en el bonificado.'
SELECT d."fullNumber"            AS nota,
       rel."fullNumber"          AS factura_original,
       d."creditReason"          AS motivo,
       i."lineNumber"            AS renglon,
       i."stockReturn"           AS volvio_mercaderia,
       pm.quantity               AS cantidad_en_compras,
       CASE
         WHEN pm.id IS NULL THEN 'SIN MOVIMIENTO DE COMPRA'
         WHEN i."stockReturn" AND pm.quantity >= 0 THEN 'DEVOLUCIÓN SIN RESTAR KILOS'
         WHEN NOT i."stockReturn" AND pm.quantity <> 0 THEN 'BONIFICACIÓN QUE MOVIÓ KILOS'
         ELSE 'ok' END            AS revisar,
       d."relatedDocumentId" IS NULL AS sin_factura_relacionada
  FROM documents d
  JOIN document_items i ON i."documentId" = d.id
  LEFT JOIN purchase_movements pm ON pm."documentItemId" = i.id
  LEFT JOIN documents rel ON rel.id = d."relatedDocumentId"
 WHERE d."docType" = 'NOTA_CREDITO' AND d.status = 'VALIDADO'
 ORDER BY d."issueDate", d."fullNumber", i."lineNumber";

\echo
\echo '== D. Notas de crédito enviadas como INGRESO a la bandeja de Control de Stock (integración retirada) =='
SELECT o."eventKey", d."fullNumber" AS nota, o.plu, o.quantity, o.direction, o.status, o."createdAt"
  FROM stock_outbox o JOIN documents d ON d.id = o."documentId"
 WHERE d."docType" = 'NOTA_CREDITO'
 ORDER BY o."createdAt";

\echo
\echo '== Resumen por proveedor: efecto estimado en la deuda =='
SELECT s."tradeName" AS proveedor,
       COUNT(*)      AS remitos_con_agenda,
       SUM(ps."plannedAmount" - ps."paidAmount") AS deuda_inflada,
       SUM(ps."paidAmount")                      AS pagado_contra_remitos
  FROM documents d
  JOIN payment_schedules ps ON ps."documentId" = d.id
  LEFT JOIN suppliers s ON s.id = d."supplierId"
 WHERE d."docType" = 'REMITO' AND d.status = 'VALIDADO' AND ps.status <> 'CANCELADO'
 GROUP BY s."tradeName"
 ORDER BY deuda_inflada DESC;

ROLLBACK;
