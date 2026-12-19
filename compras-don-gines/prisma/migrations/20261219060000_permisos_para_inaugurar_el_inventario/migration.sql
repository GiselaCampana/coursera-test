-- La tanda 2: encender el módulo y confirmar la apertura.
--
-- QUÉ DA
--
--   · `stockerp.modulo.configurar` — encender y apagar las cuatro partes del
--     módulo que escriben el libro: aperturas, recepciones, traslados y
--     correcciones. Cada cambio exige motivo escrito y queda auditado.
--   · `stockerp.apertura.confirmar` — confirmar el inventario con el que
--     arranca una sucursal.
--
-- Son los dos que hacen falta para inaugurar el inventario de verdad, y van
-- juntos porque separados no sirven: confirmar una apertura real exige el
-- interruptor encendido, y encender el interruptor sin poder confirmar deja el
-- módulo abierto sin que nadie lo use.
--
-- LO QUE ESTO SIGNIFICA, SIN ADORNOS
--
-- Una apertura confirmada **no se deshace**. Fija el punto cero de esa
-- sucursal, y de ahí en adelante toda diferencia se mide contra lo que se
-- contó ese día. Por eso conviene hacerlo con las tres sucursales contadas, y
-- apagar el interruptor cuando se termina.
--
-- Encender las RECEPCIONES es otra decisión y no entra acá: mientras las
-- ventas no descuenten, un inventario que sólo crece es peor que no tener
-- inventario. El permiso permite encenderlas; la decisión sigue siendo de
-- Gisela, delante de la pantalla, con el motivo escrito.
--
-- QUÉ SIGUE SIN DARSE
--
-- Los otros siete sensibles: confirmar recepciones, despachar y recibir
-- traslados, excepción histórica, merma, ajuste y reversión. Se otorgan cuando
-- haga falta, con su propia migración, igual que ésta.
--
-- Tampoco cambia `ADMIN_PERMISSIONS` ni `PERMISOS_SENSIBLES_DE_STOCK_ERP` en
-- el código: un rol NUEVO sigue naciendo sin ninguno de los once. Lo que se
-- amplía es la fila que ya existe en producción, que es la que la semilla
-- nunca amplía (`update: {}`).
--
-- No se llama `..._stock_erp_...` porque escribe en `roles`, que es una tabla
-- de Compras: la guarda de la cadena del módulo exige que las suyas no
-- escriban datos de Compras, y hace bien.
--
-- Idempotente: `array_agg(DISTINCT ...)` deja cada permiso una sola vez.
--
-- Para volver atrás: `prisma/rollback/20261219060000_permisos_para_inaugurar_el_inventario.sql`.

UPDATE "roles"
   SET "permissions" = (
         SELECT array_agg(DISTINCT p)
         FROM unnest(
           "permissions" || ARRAY[
             'stockerp.modulo.configurar',
             'stockerp.apertura.confirmar'
           ]
         ) AS p
       ),
       "updatedAt" = now()
 WHERE "code" = 'ADMIN';
