-- Volver atrás el reparto de recepciones entre sucursales.
--
-- Borra la tabla del reparto y nada más. Lo que ya se recibió repartido NO se
-- toca: esos movimientos viven en el libro (`stock_ledger`), con su sucursal,
-- su renglón y su operación, y el libro es inmutable. Lo que se pierde es la
-- declaración previa —«de estos 40 kg, 18 van a Devoto»— de las recepciones
-- que todavía no se aplicaron; esas vuelven a entrar enteras en la sucursal
-- del comprobante, que es el comportamiento anterior.
--
-- Por eso el orden importa si alguna vez hay que usarlo: primero se vuelve el
-- código a la versión anterior, que no sabe repartir, y recién después esto.
-- Al revés, el código nuevo buscaría una tabla que ya no está.

DROP TABLE IF EXISTS "stock_receipt_split";
