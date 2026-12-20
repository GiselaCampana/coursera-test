-- Stock ERP: el PLU de Ventas, al lado del código interno, en cada asiento.
--
-- `pluHistorico` dice «PLU» y nunca lo fue: lo que guardó siempre es
-- `Product.internalCode`, que viene del catálogo del Control de Stock anterior y
-- puede ser un número distinto del que está en la balanza. El resultado era que
-- las pantallas mostraban un número con la etiqueta «PLU» que no servía para
-- buscar el artículo, y que la apertura lo grababa así en el libro.
--
-- No se renombra ni se reinterpreta la columna vieja: el libro es inmutable, y
-- cambiarle el significado a una columna con tres meses de asientos adentro es
-- reescribir la historia sin tocarla. El PLU de verdad va al lado, y nulo.
--
-- **Nulo a propósito, y no se rellena.** Nulo se lee «con qué PLU se registró
-- esto no se sabe», que es la verdad para todo lo anterior a esta columna.
-- Completarlo hoy con el PLU actual del artículo inventaría un dato histórico,
-- y el PLU es justamente lo que puede haber cambiado desde entonces.
--
-- Aditiva y opcional: el código que está corriendo hoy sigue funcionando con
-- esta migración aplicada y sin el build nuevo.
ALTER TABLE "stock_ledger" ADD COLUMN "pluOficialHistorico" TEXT;

-- ---------------------------------------------------------------------------
--  Quién llena la columna: un disparador, y no nueve lugares
--
--  Hay nueve sitios que escriben en el libro —apertura, recepción, ventas,
--  traslados (dos), correcciones (tres), devoluciones—. Poner la regla en los
--  nueve es tenerla escrita nueve veces, y el día que se agregue el décimo
--  nadie se va a acordar: ese asiento quedaría sin PLU y no lo diría nada.
--
--  Va en la base por la misma razón que las otras puertas del módulo: hay una
--  ruta pública que escribe el libro desde otra aplicación.
--
--  Sólo completa lo que viene nulo. Un asiento que ya trae su PLU —porque lo
--  mandó quien lo originó— se respeta tal cual.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION stock_ledger_plu_oficial() RETURNS trigger AS $$
DECLARE
  vinculo text;
  plu integer;
BEGIN
  IF NEW."pluOficialHistorico" IS NOT NULL THEN
    RETURN NEW;
  END IF;

  SELECT p."ventasVinculo"::text, p."ventasPlu" INTO vinculo, plu
    FROM "products" p WHERE p."id" = NEW."productId";

  -- **Sólo con el vínculo confirmado.** Un candidato a vincular es una
  -- hipótesis, no una identidad: grabar su PLU «probable» en el libro sería
  -- dejar escrito para siempre un número que nadie confirmó.
  IF vinculo = 'VINCULADO' AND plu IS NOT NULL THEN
    NEW."pluOficialHistorico" := plu::text;
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- BEFORE, y acá sí corresponde: no valida nada, sólo completa una columna. Las
-- CHECK y las claves foráneas se evalúan después, así que sus mensajes siguen
-- llegando enteros, que es lo que el disparador de recepciones cuidaba al
-- elegir AFTER.
CREATE TRIGGER "stock_ledger_plu_oficial"
  BEFORE INSERT ON "stock_ledger"
  FOR EACH ROW EXECUTE FUNCTION stock_ledger_plu_oficial();
