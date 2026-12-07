# Si hay que volver atrás el código de Compras

Qué migraciones trae esta rama sobre `2ea95d0`, cuáles se pueden deshacer y
cuáles no, y cómo recuperar el servicio **sin perder facturas ni historial de
pagos y sin inventar fechas ni medios de pago**.

Todo lo que dice este documento está ejecutado sobre una base de prueba, no
deducido. Los errores que se citan son los que devolvió PostgreSQL.

## Las tres migraciones

| # | Migración | Qué hace | Viene de |
| --- | --- | --- | --- |
| 1 | `…_pago_pendiente_de_programacion_estados` | agrega el valor `PENDIENTE_DE_PROGRAMACION` al enum `PaymentStatus` | Guardar factura sin agendar |
| 2 | `…_pago_sin_programar` | `dueDate` y `plannedPaymentMethod` dejan de ser `NOT NULL` | Guardar factura sin agendar |
| 3 | `…_cantidad_pendiente` | agrega `quantityFromPrint` (default `true`) y `suggestedWeightKg` (nulable) a `document_items` | Cantidad pendiente |

Cuáles se aplican depende del **estado de la base**, no del commit desplegado:

```bash
npx prisma migrate status   # con el entorno de producción cargado
```

- Base anterior a «Guardar factura sin agendar» → se aplican las tres, en orden.
- Base que ya tiene esas dos → se aplica sólo la 3.
- La 1 lleva `IF NOT EXISTS`: reaplicarla no hace nada.

## Qué se puede deshacer

| Migración | ¿Reversible? | Lo que devolvió PostgreSQL |
| --- | --- | --- |
| 1 enum | **No** | `ERROR: syntax error at or near "VALUE"` — PostgreSQL no tiene `ALTER TYPE … DROP VALUE` |
| 2 nullable | Sólo si no hay filas nulas | con una fila sin fecha: `Null constraint failed: (dueDate)` |
| 3 columnas | Sí, pero **no hace falta** | el código viejo lee y escribe sobre el esquema nuevo; el default cubre los INSERT |

El valor del enum queda en el tipo para siempre. Es inofensivo mientras ninguna
fila lo use.

## Qué rompe de verdad, y qué no

Medido con el cliente Prisma de `2ea95d0` contra una base migrada:

| | |
| --- | --- |
| leer comprobantes | OK |
| leer renglones, con las dos columnas nuevas en la tabla | OK |
| escribir un renglón (`quantityFromPrint` toma el default) | OK |
| **leer la agenda de pagos con una factura guardada sin programar** | **falla**: `Error converting field "dueDate" of expected non-nullable type "DateTime", found incompatible value of "null"` |

`count()` sigue funcionando porque no lee columnas: por eso las pantallas dan
500 al **listar**, no antes. Y por eso la migración 3 no entra en este plan: no
hay que revertirla.

## El plan

Respaldo primero, siempre:

```bash
pg_dump "$DATABASE_URL" > respaldo-antes-de-volver-atras.sql
```

### Caso A — no hay ninguna factura guardada sin programar

```sql
select count(*) from payment_schedules
 where "dueDate" is null
    or "plannedPaymentMethod" is null
    or status = 'PENDIENTE_DE_PROGRAMACION';
```

Si da **0**, volver atrás el código es seguro y no hay que tocar el esquema.

### Caso B — ya hay facturas guardadas sin programar

Se apartan esos pagos para poder restaurar el `NOT NULL`. **Las facturas no se
tocan** y **no se inventa ninguna fecha ni medio de pago**.

> **El historial de pagos va primero, y no es un detalle de orden.**
> `PaymentEvent` cuelga de `PaymentSchedule` con `onDelete: Cascade`. Borrar un
> pago se lleva puesto su historial, en silencio y sin aviso. Medido: un pago
> con dos eventos borrado directamente deja **0 de 2**. Por eso los eventos se
> copian antes de tocar los pagos.

```sql
BEGIN;

CREATE TABLE IF NOT EXISTS payment_schedules_sin_programar
  (LIKE payment_schedules INCLUDING DEFAULTS);
CREATE TABLE IF NOT EXISTS payment_events_sin_programar
  (LIKE payment_events INCLUDING DEFAULTS);

-- 1. El historial, ANTES que nada: si se borra el pago, la cascada se lo lleva.
INSERT INTO payment_events_sin_programar
SELECT e.* FROM payment_events e
JOIN payment_schedules p ON p.id = e."scheduleId"
WHERE p."dueDate" IS NULL
   OR p."plannedPaymentMethod" IS NULL
   OR p.status = 'PENDIENTE_DE_PROGRAMACION';

-- 2. Ahora sí los pagos.
WITH movidas AS (
  DELETE FROM payment_schedules p
   WHERE p."dueDate" IS NULL
      OR p."plannedPaymentMethod" IS NULL
      OR p.status = 'PENDIENTE_DE_PROGRAMACION'
  RETURNING p.*
) INSERT INTO payment_schedules_sin_programar SELECT * FROM movidas;

ALTER TABLE payment_schedules ALTER COLUMN "dueDate" SET NOT NULL;
ALTER TABLE payment_schedules ALTER COLUMN "plannedPaymentMethod" SET NOT NULL;

COMMIT;
```

Comprobación antes de dar por bueno el paso:

```sql
select count(*) from payment_events_sin_programar;      -- el historial está
select count(*) from payment_schedules_sin_programar;   -- los pagos están
select count(*) from documents;                         -- las facturas, intactas
```

### La vuelta, cuando se corrige hacia adelante

El orden se invierte: **primero los pagos, después el historial**, porque el
historial tiene una clave foránea al pago.

```sql
BEGIN;

ALTER TABLE payment_schedules ALTER COLUMN "dueDate" DROP NOT NULL;
ALTER TABLE payment_schedules ALTER COLUMN "plannedPaymentMethod" DROP NOT NULL;

INSERT INTO payment_schedules SELECT * FROM payment_schedules_sin_programar
  ON CONFLICT (id) DO NOTHING;
INSERT INTO payment_events SELECT * FROM payment_events_sin_programar
  ON CONFLICT (id) DO NOTHING;

DROP TABLE payment_events_sin_programar;
DROP TABLE payment_schedules_sin_programar;

COMMIT;
```

## Lo que se midió

Escenario: dos facturas guardadas sin programar, una de ellas con dos eventos
de pago.

| Paso | Resultado |
| --- | --- |
| con el código viejo, leer la agenda | falla, como se esperaba |
| plan anterior (borrar los pagos sin más) | **0 de 2 eventos** — la cascada se los llevó |
| plan corregido: apartar el historial y después los pagos | 2 eventos y 3 pagos apartados |
| con el código viejo, leer la agenda | 2 filas, OK |
| las dos facturas, con su renglón | enteras |
| la vuelta | 2 de 2 eventos restituidos, los pagos vuelven a estar pendientes de programación |

## Una advertencia según lo que haya desplegado

Si la base ya tiene la tabla `integration_outbox` de la integración con
Contabilidad, sus filas referencian `payment_events` con `onDelete: SetNull`.
Apartar el historial con el procedimiento de arriba **no** las borra, pero las
que apunten a un evento apartado quedan con la referencia en nulo hasta que el
historial vuelva. Conviene mirarlas antes y después:

```sql
select count(*) from integration_outbox where "paymentEventId" is null;
```
