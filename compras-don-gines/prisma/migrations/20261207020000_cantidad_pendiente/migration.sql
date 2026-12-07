-- Una cantidad que no se leyó, distinguida de un cero impreso.
--
-- `quantity` no puede volverse nulo: media aplicación calcula con él, y
-- hacerlo opcional obligaría a revisar cada cuenta de costeo. Así que una
-- cantidad ilegible sigue entrando como cero y esta columna dice que ese cero
-- no se leyó del papel. Es el mismo recurso que `grossFromPrint`.
--
-- Las dos columnas son aditivas y no tocan ninguna fila existente: el default
-- deja todo lo ya cargado como «cantidad leída», que es lo que corresponde,
-- porque hasta ahora el analizador siempre ponía un número.
ALTER TABLE "document_items" ADD COLUMN "quantityFromPrint" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "document_items" ADD COLUMN "suggestedWeightKg" DECIMAL(14,4);
