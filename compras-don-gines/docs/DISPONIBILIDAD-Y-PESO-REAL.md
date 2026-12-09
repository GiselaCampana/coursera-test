# Disponibilidad de elaborados y ingredientes de peso variable

Evaluación de las dos funcionalidades nuevas, medida contra lo que hay hoy en la
candidata conjunta (`candidata-conjunta`). Cada afirmación sale de un comando
sobre el esquema o sobre el archivo del contrato.

---

## Lo primero, para no perder tiempo: no puedo coordinar con Ventas y Caja

Lo verifiqué otra vez: no tengo forma de mandarle un mensaje a esa sesión, y su
repositorio no está en esta sesión —`0f82e15` no existe acá—. Así que **no puedo
leer `STOCK-ERP-TRANSFORMACION-V1` ni el contrato de reservas**, y lo que sigue
es una propuesta para pegarles, no un acuerdo.

Lo que sí pude leer es el contrato común (`contabilidad.*`), que está en este
repositorio. Y ahí está la mitad de la respuesta.

---

## Punto 1 — Disponibilidad automática de elaborados

### De las cuatro cifras que pedís, existe una

`StockBalance` tiene **un solo número**:

```
model StockBalance {
  productId, branchId
  quantity   Decimal      <- esto es todo
  unit       StockUnit
  version    Int
  lastLedgerId, lastOperationId, openingSource, updatedAt
  @@unique([productId, branchId])
}
```

| Lo que pedís | Existe |
| --- | --- |
| vendible | **no** |
| reservada | **no** |
| bloqueada | **no** |
| disponible | **no** |
| *existencia física* | sí: `quantity` |

No es que estén mal calculadas: **no están**. Y «reservada» no puede existir
todavía por una razón de fondo: **no hay ningún modelo de reserva.** Busqué
`Recipe`, `Receta`, `Elabora`, `Reserv`, `Compos`, `Ingredient`, `Pieza`,
`Piece`: **ninguno**. Es el mismo hueco que el contrato de reservas que quedó
pendiente con Ventas y Caja; no son dos temas, es uno.

### Y hay una decisión de arquitectura antes del código

El menú quiere marcar agotado un producto **cuando falte un ingrediente
obligatorio**. Para contestar eso hace falta la receta. Y **Stock ERP no conoce
recetas**: no hay modelo, y no debería tenerlo si la receta la define el menú.

Si Stock calculara la disponibilidad por producto elaborado, tendría que conocer
todas las recetas y recalcular ante cada movimiento. Eso es justamente lo que
produce «consultas individuales excesivas por cada receta», y además pone la
receta en dos lados.

**La propuesta es al revés:** Stock publica la disponibilidad **por artículo**, y
quien conoce la receta —el menú— resuelve el mínimo. Un producto está agotado si
`min(disponible(ingrediente_i))` no alcanza para una unidad. La receta queda en
un solo lugar y Stock no necesita saber qué es un sándwich.

### La buena noticia: el cursor incremental ya existe

`StockLedger.seq` es un `BigInt @unique @default(autoincrement())`: **un orden
total y estable de todos los movimientos**. Eso da la interfaz incremental sin
inventar nada:

| Interfaz | Qué sería |
| --- | --- |
| consulta masiva | «dame la disponibilidad de todos los artículos de esta sucursal», una llamada, con el `seq` máximo como marca |
| consulta incremental | «dame lo que cambió desde el `seq` N» — el menú guarda su marca y pide sólo la diferencia |
| evento de cambio | se emite cuando una cifra **cruza un umbral** (pasa a cero, o baja de un mínimo), no en cada movimiento |

Lo del umbral importa: un evento por movimiento inundaría al menú con cambios
que no cambian ninguna decisión. Lo que el menú necesita saber es «esto pasó a
agotado» o «volvió a haber», no «quedan 9,7 kg en vez de 9,8».

### Los elaborados previamente hechos, disponibles para vender

Para que un elaborado tenga existencia propia tiene que ser **un artículo** con
su propio saldo en el mismo libro. No una tabla aparte: eso sería el inventario
paralelo que pediste no crear.

Y para que su existencia nazca, hace falta el movimiento de transformación, que
es el punto 2.

---

## Punto 2 — Ingredientes de peso variable

### ¿El contrato ya lo admite? Para el producto vendido sí, para el ingrediente no

Medido sobre `VENTA_CONFIRMADA.lines[]` del contrato `contabilidad.ventas`:

```
quantity       pattern ^\d+\.\d{3}$      <- tres decimales, sin signo
stock_out_key  requerido, uno por renglón
cost_total     admite null
```

Dos conclusiones:

1. **El peso real se puede expresar.** Tres decimales sobre el kilo es precisión
   de **1 gramo**: `0.187` son los 187 g de milanesa. No hace falta ampliar nada
   para eso.
2. **El consumo por ingrediente no se puede expresar, y el obstáculo es
   `stock_out_key`.** Es uno por renglón de venta, o sea **un renglón = una
   salida de stock**. Una receta de cinco ingredientes necesita cinco salidas
   desde un renglón, y el contrato da una clave.

Esa es la ampliación concreta que hace falta, y es más chica de lo que parece.

### Del lado de Stock, `SALIDA_VENTA` ya sirve

El contrato de stock tiene `saleId`, `lineId`, `productoId`, `cantidad`
(`^-?\d+(\.\d{1,4})?$`, cuatro decimales) y `costo` que admite null. **Varias
`SALIDA_VENTA` pueden compartir `saleId` y diferir en `lineId` y `productoId`.**

Propuesta, sin tocar el esquema del contrato:

- Una `SALIDA_VENTA` **por ingrediente consumido**.
- `lineId = "<line_id del renglón>:<ingredienteId>"`. Es único, estable, y **no
  lleva reloj**: es la ancla de idempotencia, igual que en todo el resto. Reenviar
  la venta no vuelve a descontar.
- `cantidad` con el peso real escaneado.
- `costo` en `null` mientras la valuación siga Pendiente, como hoy.

Y lo que la ampliación del lado de Ventas tendría que agregar es el puente: que
el renglón pueda declarar **qué consumió**, con una clave de salida por
ingrediente en vez de una sola.

### Un detalle del patrón que conviene mirar antes de firmar nada

`quantity` en el renglón de venta es `^\d+\.\d{3}$`: **no admite signo
negativo**. Así que una corrección o una anulación **no puede expresarse como
cantidad negativa** en un renglón de venta. Tiene que ser su propio evento
—`DEVOLUCION_VENTA` existe— y eso hay que decidirlo explícitamente para el
consumo por peso, o las correcciones de un pesaje mal tomado no van a tener por
dónde viajar.

### Las elaboraciones anticipadas: el doble descuento

Es el riesgo que marcás y tiene una sola salida limpia:

> Si un producto fue elaborado antes, **sus ingredientes ya se consumieron al
> elaborarlo**. Venderlo consume **el elaborado**, no los ingredientes.

Para que eso funcione, el elaborado tiene que ser un artículo con saldo propio, y
la elaboración tiene que ser **un movimiento**: salida de los ingredientes,
entrada del elaborado, en la misma operación. Que es exactamente la forma de la
transformación de recortes que ya tenés pendiente.

**O sea: el contrato de transformación no es un tema aparte del doble descuento.
Es el mecanismo que lo evita.** Son el mismo problema y conviene resolverlos
juntos.

Y falta una pieza de nuestro lado: **`StockMovementType` no tiene ningún valor de
transformación.** Tiene `OPENING_BALANCE`, `PURCHASE_IN`, `SALE_OUT`,
`CUSTOMER_RETURN_IN`, `SUPPLIER_RETURN_OUT`, `TRANSFER_OUT`, `TRANSFER_IN`,
`WASTE_OUT`, `INTERNAL_USE_OUT`, `ADJUSTMENT_IN`, `ADJUSTMENT_OUT` e
`INVENTORY_CORRECTION`. Hacen falta dos nuevos —una salida y una entrada de
transformación— y eso es una migración.

### Piezas individuales y su peso

Tampoco existe: no hay modelo de pieza. Pero el lugar donde entraría está
preparado: `StockLedger` ya tiene `documentItemId` y `operationId`, así que una
pieza podría colgarse de su movimiento de entrada con su peso inicial sin tocar
la forma del libro.

Lo dejo evaluado y no empezado: una pieza identificada individualmente cambia la
unidad de medida del inventario —de «kilos de un artículo» a «esta pieza de
3,42 kg»— y eso no se agrega de costado.

---

## Qué hace falta decidir, y de quién depende

| Decisión | De quién |
| --- | --- |
| Quién es dueño de la receta: el menú o Stock | **Gisela**, con Ventas y Caja |
| Si la disponibilidad se publica por artículo (propuesta) o por producto elaborado | **Gisela** |
| El umbral que dispara el evento de cambio | **Gisela** / Ventas y Caja |
| La ampliación de `VENTA_CONFIRMADA` para una clave de salida por ingrediente | **acuerdo con Ventas y Caja** |
| Cómo viaja una corrección de pesaje, dado que el patrón no admite negativos | **acuerdo con Ventas y Caja** |
| Los dos valores nuevos de `StockMovementType` para la transformación | mío, en cuanto la transformación esté acordada |
| El modelo de reserva, que hoy no existe | **Gisela**, y es el mismo pendiente que el contrato de reservas |

Nada de esto lo empecé: las cuatro cifras de disponibilidad, el modelo de
reserva y la transformación son cambios de modelo, y los tres dependen de
acuerdos que no puedo cerrar sin la otra sesión. Lo que sí está medido es
exactamente qué falta y dónde encaja.
