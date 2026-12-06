-- La agenda admite un pago sin programar.
--
-- Hasta acá `dueDate` y `plannedPaymentMethod` eran obligatorios, así que para
-- guardar una factura había que decidir en el mismo acto cuándo y cómo pagarla.
-- El operador de sucursal no decide eso —no tiene el permiso— y para un
-- proveedor sin condición configurada nadie lo sabe todavía. Obligar a
-- completarlos convertía la falta de dato en un dato inventado.
--
-- Sólo se retira la obligatoriedad. NO se toca ninguna fila existente: las
-- facturas ya agendadas conservan su fecha, su forma de pago, su estado y sus
-- eventos tal como están.
ALTER TABLE "payment_schedules" ALTER COLUMN "dueDate" DROP NOT NULL;
ALTER TABLE "payment_schedules" ALTER COLUMN "plannedPaymentMethod" DROP NOT NULL;
