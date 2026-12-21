-- ---------------------------------------------------------------------------
-- Stock progresivo por artículo y sucursal (22/12/2026)
--
-- El control de existencias ya no empieza con una apertura completa de la
-- sucursal. Empieza artículo por artículo: hoy se pesan diez, mañana veinte. Lo
-- que impide contar dos veces es el CORTE DE CADA ARTÍCULO —el instante en que
-- se lo pesó—, guardado desde la fase 1 en `product_stock_activation.cutoffAt`.
--
-- Esta migración sólo reemplaza funciones: no toca datos, no agrega columnas y
-- no borra nada. Las reglas siguen en la base, con el mismo rigor:
--   * ningún movimiento de un artículo sin control en esa sucursal;
--   * ningún movimiento con fecha efectiva anterior o igual al corte DEL ARTÍCULO;
--   * datos de ensayo sólo en bases de pruebas, y los reales con su interruptor.
-- La sesión de la sucursal (la «apertura») queda como el inicio del control: dice
-- si los datos son reales o de ensayo, y se puede confirmar con un solo artículo.
-- ---------------------------------------------------------------------------

-- El corte del artículo en la sucursal, si tiene control. NULL = sin control.
CREATE OR REPLACE FUNCTION stock_corte_del_articulo(p_producto text, p_sucursal text)
RETURNS timestamptz AS $$
  SELECT a."cutoffAt"
    FROM "product_stock_activation" a
   WHERE a."productId" = p_producto
     AND a."branchId" = p_sucursal
     AND a."state" = 'ACTIVO'
$$ LANGUAGE sql STABLE;

-- Si el control de la sucursal es de ensayo. NULL = la sucursal no inició el control.
CREATE OR REPLACE FUNCTION stock_control_ficticio(p_sucursal text)
RETURNS boolean AS $$
  SELECT s."ficticia"
    FROM "stock_count_session" s
   WHERE s."branchId" = p_sucursal
     AND s."kind" = 'APERTURA' AND s."status" = 'CONFIRMADA'
   LIMIT 1
$$ LANGUAGE sql STABLE;

-- 1. Ingreso de compra: el corte es el del artículo.
CREATE OR REPLACE FUNCTION stock_ingreso_posterior_al_corte() RETURNS trigger AS $$
DECLARE corte timestamptz;
BEGIN
  IF NEW."type" <> 'PURCHASE_IN' THEN
    RETURN NEW;
  END IF;
  corte := stock_corte_del_articulo(NEW."productId", NEW."branchId");
  IF corte IS NULL THEN
    RAISE EXCEPTION
      'El artículo no tiene control de stock en esa sucursal: su ingreso se '
      'registra en la compra y no mueve el libro hasta que se lo pese.';
  END IF;
  IF NEW."effectiveAt" <= corte THEN
    RAISE EXCEPTION
      'Un ingreso de compra no puede tener fecha efectiva anterior o igual al '
      'corte del artículo (% <= %). Esa mercadería ya está en lo que se pesó: '
      'sumarla la duplicaría.',
      NEW."effectiveAt", corte;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- 2. Ventas, devoluciones y elaboraciones: el corte es el del artículo.
CREATE OR REPLACE FUNCTION stock_venta_permitida() RETURNS trigger AS $$
DECLARE
  ficticia boolean;
  habilitado boolean;
  corte timestamptz;
BEGIN
  IF NEW."type" NOT IN ('SALE_OUT', 'CUSTOMER_RETURN_IN', 'PRODUCTION_OUT', 'PRODUCTION_IN') THEN
    RETURN NEW;
  END IF;
  ficticia := stock_control_ficticio(NEW."branchId");
  corte := stock_corte_del_articulo(NEW."productId", NEW."branchId");
  IF ficticia IS NULL OR corte IS NULL THEN
    RAISE EXCEPTION
      'El artículo no tiene control de stock en esa sucursal: el movimiento '
      'queda registrado y no mueve el libro hasta que se lo pese.';
  END IF;
  IF ficticia THEN
    IF current_database() !~ '(^|[_-])(e2e|test|demo)([_-]|$)' THEN
      RAISE EXCEPTION
        'Una venta sobre un control de ensayo sólo se asienta contra una base '
        'de pruebas: el nombre tiene que contener "e2e", "test" o "demo". '
        'Base vista: %', current_database();
    END IF;
  ELSE
    SELECT "realSalesEnabled" INTO habilitado FROM "stock_module_setting" LIMIT 1;
    IF habilitado IS NOT TRUE THEN
      RAISE EXCEPTION
        'El interruptor de ventas reales de Stock ERP está apagado. Encenderlo '
        'es lo que hace que cada venta de cada caja mueva un saldo real.';
    END IF;
  END IF;
  IF NEW."effectiveAt" <= corte THEN
    RAISE EXCEPTION
      'Un movimiento no puede tener fecha efectiva anterior o igual al corte '
      'del artículo (% <= %). Lo ocurrido antes ya está en lo que se pesó: '
      'contarlo otra vez lo contaría dos veces.',
      NEW."effectiveAt", corte;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- 3. Traslados: cada artículo, con su corte en cada punta.
CREATE OR REPLACE FUNCTION stock_traslado_posterior_al_corte() RETURNS trigger AS $$
DECLARE corte timestamptz;
BEGIN
  IF NEW."type" NOT IN ('TRANSFER_OUT', 'TRANSFER_IN') THEN
    RETURN NEW;
  END IF;
  corte := stock_corte_del_articulo(NEW."productId", NEW."branchId");
  IF corte IS NULL THEN
    RAISE EXCEPTION
      'El artículo no tiene control de stock en esa sucursal. Para trasladarlo '
      'con existencias hay que pesarlo antes en las dos sucursales.';
  END IF;
  IF NEW."effectiveAt" <= corte THEN
    RAISE EXCEPTION
      'Un traslado no puede tener fecha efectiva anterior o igual al corte del '
      'artículo en su sucursal (% <= %). Esa mercadería ya está en lo que se pesó.',
      NEW."effectiveAt", corte;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION stock_traslado_permitido() RETURNS trigger AS $$
DECLARE
  ficticia   boolean;
  habilitado boolean;
BEGIN
  IF NEW."status"::text NOT IN ('DESPACHADO', 'RECIBIDO', 'APLICADO') THEN
    RETURN NEW;
  END IF;
  ficticia := stock_control_ficticio(NEW."fromBranchId");
  IF ficticia IS NULL THEN
    RAISE EXCEPTION
      'La sucursal de origen todavía no inició el control de stock. Sin control '
      'no hay saldo del cual despachar.';
  END IF;
  IF ficticia THEN
    IF current_database() !~ '(^|[_-])(e2e|test|demo)([_-]|$)' THEN
      RAISE EXCEPTION
        'Un traslado sobre un control de ensayo sólo se aplica contra una base '
        'de pruebas: el nombre tiene que contener "e2e", "test" o "demo". Base '
        'vista: %', current_database();
    END IF;
  ELSE
    SELECT "realTransfersEnabled" INTO habilitado FROM "stock_module_setting" LIMIT 1;
    IF habilitado IS NOT TRUE THEN
      RAISE EXCEPTION
        'El interruptor de traslados reales de Stock ERP está apagado.';
    END IF;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- 4. Mermas, consumo interno y ajustes: el corte es el del artículo. Lo que manda
-- la Caja (Salidas: mermas habituales y consumo interno) se rige por el
-- interruptor de ventas reales, igual que las ventas; lo que se carga en Compras,
-- por el de correcciones.
CREATE OR REPLACE FUNCTION stock_correccion_permitida() RETURNS trigger AS $$
DECLARE
  corte      timestamptz;
  ficticia   boolean;
  habilitado boolean;
BEGIN
  IF NEW."type" NOT IN ('WASTE_OUT', 'INTERNAL_USE_OUT', 'ADJUSTMENT_IN',
                        'ADJUSTMENT_OUT', 'INVENTORY_CORRECTION') THEN
    RETURN NEW;
  END IF;
  ficticia := stock_control_ficticio(NEW."branchId");
  corte := stock_corte_del_articulo(NEW."productId", NEW."branchId");
  IF ficticia IS NULL OR corte IS NULL THEN
    RAISE EXCEPTION
      'El artículo no tiene control de stock en esa sucursal: no hay saldo que '
      'corregir. Se pesa primero.';
  END IF;
  IF NEW."effectiveAt" <= corte THEN
    RAISE EXCEPTION
      'Una corrección no puede tener fecha efectiva anterior o igual al corte del '
      'artículo (% <= %). Lo anterior ya está en lo que se pesó.',
      NEW."effectiveAt", corte;
  END IF;
  IF ficticia THEN
    IF current_database() !~ '(^|[_-])(e2e|test|demo)([_-]|$)' THEN
      RAISE EXCEPTION
        'Una corrección sobre un control de ensayo sólo se aplica contra una '
        'base de pruebas: el nombre tiene que contener "e2e", "test" o "demo". '
        'Base vista: %', current_database();
    END IF;
  ELSIF NEW."sourceSystem" = 'ventas-y-caja' THEN
    SELECT "realSalesEnabled" INTO habilitado FROM "stock_module_setting" LIMIT 1;
    IF habilitado IS NOT TRUE THEN
      RAISE EXCEPTION
        'El interruptor de ventas reales de Stock ERP está apagado: las mermas y '
        'el consumo interno de la Caja esperan a que se encienda.';
    END IF;
  ELSE
    SELECT "realCorrectionsEnabled" INTO habilitado FROM "stock_module_setting" LIMIT 1;
    IF habilitado IS NOT TRUE THEN
      RAISE EXCEPTION
        'El interruptor de correcciones reales de Stock ERP está apagado.';
    END IF;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
