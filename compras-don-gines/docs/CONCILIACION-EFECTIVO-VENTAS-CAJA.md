# Pagar en efectivo en el momento: qué falta para conciliarlo

Relevamiento pedido el 06/12/2026. **La integración no existe todavía.** Este
documento dice qué hay, qué falta y en qué orden conviene hacerlo.

Revisado contra:

- Compras — rama `compras-guardar-sin-agendar` (sobre `2ea95d0`).
- Ventas y Caja — repositorio `don-gines-ventas-caja`, `main` en `cbd0f40`.

---

## 1. Lo que sí existe, y está bien

**En Ventas y Caja, la salida de efectivo se registra completa.** Cuando el
operador paga en el momento, `TurnosServicio.registrarGasto`
(`apps/server/src/servicios/turnos.ts:1217`) escribe, en una sola transacción:

| Dato | Dónde | Comentario |
| --- | --- | --- |
| Importe, destinatario, concepto | `gastos_caja` | `destinatario` y `concepto` son texto libre |
| Foto del comprobante | `evidencias`, tipo `COMPROBANTE_GASTO` | obligatoria salvo explicación escrita |
| El egreso de caja | `movimientos_caja`, `tipo = GASTO`, `sentido = EGRESO` | |
| Clave estable | `movimientos_caja.clave = gasto:<id>` | **sin reloj**: reintentar no duplica |
| Auditoría | `GASTO_REGISTRADO` | con turno, caja, sucursal y usuario |

Y `registrarGasto` es idempotente por el `id` que manda el cliente: repetir la
llamada con el mismo `id` devuelve `{ repetido: true }`, y con el mismo `id` y
otro importe falla con conflicto.

Esa clave `gasto:<id>` es exactamente la forma que Compras necesita para aplicar
el pago una sola vez. **El dato de origen ya está y ya es idempotente.** Lo que
no hay es por dónde viaje ni dónde se aplique.

## 2. Lo que falta

### 2.1 No hay canal de Ventas y Caja hacia Compras

La bandeja de salida existe y funciona, pero sólo apunta a dos destinos:

```ts
// apps/server/src/integraciones/contratos.ts
/** Destinos que reciben eventos de la bandeja de salida (Compras publica hacia Ventas). */
export const DESTINOS_SALIDA = ['STOCK_ERP', 'FINANZAS'] as const;
```

Y el enrutado es literalmente esos dos:

```ts
// apps/server/src/servicios/bandeja.ts:38
const destino: DestinoSalida = e.tipo.startsWith('STOCK_') ? 'STOCK_ERP' : 'FINANZAS';
```

El contrato `COMPRAS` existe, pero es **`compras.catalogo` v1 y va en el otro
sentido**: Compras publica productos, costos y sugerencias de precio *hacia*
Ventas (`publicaciones_compras`). Su propio simulador lo dice: *«No hay conexión
real con la aplicación de Compras»* (`apps/server/src/integraciones/compras.ts:5`).

No hay ningún tipo de evento para una salida de efectivo. `EventoSalida` tiene
columna `ventaId` y no tiene `gastoId`.

### 2.2 El gasto no sabe a qué factura corresponde

`gastos_caja.comprobante_id` **no apunta a una factura de Compras**: apunta a una
`Evidencia` de tipo `COMPROBANTE_GASTO`, que es la foto del papel guardada en
Ventas y Caja.

El proveedor viaja como texto libre en `destinatario` (120 caracteres). No hay
`proveedorId`, ni punto de venta, ni número de comprobante. Con eso solo, cruzar
el gasto con la factura correcta exige que alguien lo haga a ojo, y el cruce por
nombre y monto es justamente el que mete errores cuando hay dos facturas del
mismo proveedor por importes parecidos.

### 2.3 Compras no puede aplicar un pago de origen externo sin arriesgar duplicarlo

`confirmPayment` (`src/lib/services/payments.ts`) es hoy el único camino para
registrar un pago, y está pensado para que lo ejecute una persona. El evento que
deja, `PaymentEvent`, tiene `reference String?` —texto libre— y **ninguna
restricción de unicidad**:

```prisma
model PaymentEvent {
  kind          PaymentEventKind
  amount        Decimal?
  effectiveDate DateTime?
  paymentMethod String?
  reference     String?   // texto libre, sin unique
  ...
}
```

Si se llamara dos veces con el mismo gasto —un reintento, un reenvío del evento,
alguien apretando dos veces— se registrarían **dos pagos** y la factura quedaría
sobrepagada. La consigna pedía conciliar «a partir de ese mismo movimiento y sin
duplicar el pago»: hoy nada lo impide.

## 3. Qué habría que construir

En este orden, porque cada paso depende del anterior.

**1. Un contrato nuevo, de Ventas y Caja hacia Compras.** No sirve reusar
`compras.catalogo`: ese es de catálogo y va al revés. Sería algo como
`caja.egresos` v1, con un tipo `CAJA_GASTO`, agregando `'COMPRAS'` a
`DESTINOS_SALIDA` y una rama de enrutado para los tipos `CAJA_*` en
`BandejaSalida.registrar`. La bandeja, los intentos, el punto de corte y la
firma HMAC ya están hechos y se reusan tal cual.

**2. Que el gasto pueda nombrar la factura.** Sin esto el resto no cierra. Hace
falta que la pantalla de caja, al registrar un gasto contra una factura de
proveedor, pueda capturar proveedor, punto de venta y número —o el identificador
de la factura de Compras, si Compras le publica a Ventas las facturas pendientes
de pago—. Es una decisión de producto antes que de código: **¿el operador de caja
tiene delante la factura cuando paga?** Si la respuesta es «a veces», el circuito
tiene que admitir las dos cosas: el gasto que nombra la factura, y el que no y
queda para que Administración lo cruce a mano.

**3. En Compras, aplicar el pago por clave externa.** Dos cosas concretas:

- `PaymentEvent` necesita el origen y su clave —`origenExterno` (`CAJA`) y
  `claveExterna` (`gasto:<id>`)— con `@@unique([origenExterno, claveExterna])`.
  Esa restricción en la base es lo que hace que reintentar no duplique, y es la
  misma forma que ya se usó para los movimientos de Stock ERP.
- Un servicio nuevo, distinto de `confirmPayment`: uno que aplique un egreso de
  caja a una agenda de pago, verifique que el importe no supere el saldo, y sea
  idempotente por esa clave. Reusar `confirmPayment` agregándole un parámetro
  mezclaría «una persona confirma un pago» con «llegó un movimiento de caja», que
  son dos operaciones con responsables distintos.

**4. Una pantalla de conciliación.** Los gastos de caja que llegaron y todavía no
se aplicaron a ninguna factura, para que Administración los cruce. Es el espejo
de «pendiente de programación»: el movimiento existe, la factura existe, y falta
la decisión de que son el mismo pago.

## 4. Mientras no exista

El circuito sigue funcionando sin pérdida de información, con doble registro
manual: la salida de plata queda en Ventas y Caja (con su foto y su auditoría) y
el pago se confirma a mano en Compras, desde Pagos. Lo que no hay es cruce
automático, así que **el riesgo hoy es el inverso al de duplicar: que la factura
quede figurando impaga en Compras aunque la plata ya salió de la caja.**

Conviene decírselo a Administración mientras esto no esté: una factura pagada en
efectivo en la sucursal necesita que alguien la confirme también en Compras.

## 5. Lo que este relevamiento no hizo

No se escribió código de esta integración. La consigna pedía informar qué falta
si no existía, y no existe. El paso 2 tiene una decisión de producto adentro que
no me corresponde tomar.
