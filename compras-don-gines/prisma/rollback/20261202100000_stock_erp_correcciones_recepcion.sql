-- Reversión de 20261202100000_stock_erp_correcciones_recepcion (solo desarrollo
-- y pruebas, o producción ANTES de registrar vínculos o devoluciones).
-- El valor de enum DEVOLUCION_PROVEEDOR no se puede quitar en PostgreSQL sin
-- recrear el tipo: queda, sin uso. La función de limpieza de pruebas queda con
-- las tablas nuevas en su lista; reaplicar la versión de la fase 7 si hiciera falta.
DROP TABLE IF EXISTS "stock_supplier_return";
DROP TABLE IF EXISTS "stock_delivery_link";
DROP FUNCTION IF EXISTS stock_correccion_inmutable();
DELETE FROM "_prisma_migrations" WHERE migration_name = '20261202100000_stock_erp_correcciones_recepcion';
