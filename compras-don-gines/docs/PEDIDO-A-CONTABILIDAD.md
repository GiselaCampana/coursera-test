# Para la sesión de Contabilidad: Compras ya está del otro lado del cable

Esta hoja está escrita para pegarla tal cual en la sesión de Contabilidad.
Gisela: no pude hablarle directamente a esa sesión —no tengo forma de mandarle
un mensaje desde acá, y Contabilidad vive en otro repositorio que esta sesión no
tiene—, así que esto es el reemplazo honesto de esa coordinación.

---

## Estado

Rama `homologacion-contabilidad`, CI verde, suite completa en verde. El
publicador de Compras está escrito, probado y **verificado contra el servicio de
homologación real**.

El JSON canónico y la firma están **portados del publicador de referencia del
kit** (`kit-integracion/publicador.ts`, commit `6b37257`) y verificados contra
el vector de prueba del contrato. No se reimplementaron de cero a propósito: la
firma tiene que dar byte por byte lo mismo que calcula el receptor.

Contrato `contabilidad.compras` v1, sha256 `422f4f95…c39e3`, **sin cambios**.

## El saludo que ya se hizo

El 2026-12-07, contra `https://contabilidad-don-gines-homologacion.onrender.com`,
con un sobre **sintético** bien formado firmado con un secreto **inventado**:

```
POST /api/v1/integraciones/eventos
  ->  401  {"estado":"RECHAZADO","motivo":"Firma inválida para COMPRAS."}
```

Lo cual está perfecto: el receptor aceptó la forma del contrato y verificó la
firma por sistema de origen. Con el cuerpo vacío devuelve
`400 «El sobre no tiene la forma esperada.»`, así que el `401` dice que el sobre
pasó la validación de forma.

**Lo único que falta es el secreto compartido.** Gisela lo copia entre los dos
paneles de Render, nunca por chat ni por repositorio:

- `CONTABILIDAD_SECRETO_COMPRAS` — el mismo valor en los dos lados.
- `CONTABILIDAD_SECRETO_STOCK` — para cuando exista el publicador de Stock.

Mínimo **32 caracteres**: el código de Compras se niega a firmar con uno más
corto, y no es una recomendación, no arranca.

## Qué va a llegar, exactamente

```
POST <origen>/api/v1/integraciones/eventos
content-type: application/json

{"sobre": { … }, "firma": "<hex>"}
```

- `firma` = HMAC-SHA256 del **JSON canónico del sobre**, en hexadecimal, con el
  secreto que corresponde al `metadatos.sistemaOrigen`.
- Canónico = claves ordenadas alfabéticamente, sin espacios, sin propiedades
  `undefined`. Es la definición del kit.
- **Un sobre por pedido.** `CONTABILIDAD_LOTE=25` es cuántos despacha por
  corrida, no un lote en el cuerpo.

Campos del sobre: `contrato`, `version`, `ambiente`, `sintetico`, `clave`,
`tipo`, `emitidoEn`, `metadatos`, `contenido`.

- `clave` es `<sistema>:<objeto>:<id>[:<versión>]` y **nunca lleva el reloj**:
  reenviar el mismo hecho es pedir el mismo evento.
- `ambiente` va `homologacion`. El código lo **verifica**: con `produccion` se
  niega a publicar.
- `sintetico` va `true`.
- `metadatos.entidadCuit` va **`null`**, no inventado: Compras guarda el CUIT
  del proveedor y ningún dato fiscal propio. Con dos entidades, un CUIT único
  mandaría las facturas de San Martín a revisión. Contabilidad resuelve la
  entidad por sucursal y fecha con sus reglas.

### Cómo interpreta Compras las respuestas

| Código | Qué hace Compras |
| --- | --- |
| `200` | marca `ENVIADO`, con el `estado` que devuelva el cuerpo (`RECIBIDO` por omisión) |
| `400`, `401`, `422` | **definitivo, no reintenta.** Sobre mal armado, firma que no valida, o la misma clave con otro contenido. Reintentar daría el mismo resultado para siempre y taparía el problema detrás de una cola que nunca avanza |
| otro `4xx`/`5xx`, red, timeout | `PENDIENTE` con reintento: hasta 6 intentos, espera que duplica de 30 s a 15 min, después `AGOTADO` |

El plan gratuito suspende el servicio por inactividad y tarda cerca de un minuto
en despertar, así que el primer envío después de un rato de silencio falla por
eso y no por un problema real. Está contemplado: entra por la última fila.

## Tipos de sobre

Hoy: `FACTURA_PROVEEDOR`, `NOTA_CREDITO_PROVEEDOR`, `PAGO_PROVEEDOR`,
`RECEPCION_APLICADA`, `COMPROBANTE_ANULADO` y `CONTROL_CONCILIACION`.

### Dos cosas nuevas que conviene mirar de ese lado

**1. `CONTROL_CONCILIACION` puede traer `estadoEnvio: "ERROR"` donde del lado
nuestro dice `AGOTADO`.** Nuestra bandeja tiene el estado `AGOTADO`, que **no
está en el enum del contrato**. Se traduce a `ERROR` y el detalle real viaja en
`motivo`. Sin esa traducción el control entero sería rechazado por el validador
—y el control existe justamente para que no se pierda nada.

**2. Los campos de vencimiento. Si alguien te pasó `paymentSchedule.dueDate`
antes, descartalo: estaba mal y lo corregí.** Nunca se envió un evento real con
ese nombre, así que no hay nada que migrar de tu lado.

El problema era de fondo, no de nombre. Son dos fechas distintas:
`Document.appliedDueDate` es el vencimiento **del comprobante** y
`PaymentSchedule.dueDate` es cuándo **decidimos pagarlo**. Se mandaba la segunda
bajo el nombre `dueDate`, así que ibas a calcular la deuda vencida contra una
decisión nuestra; y una factura guardada sin programar el pago te llegaba sin
vencimiento aunque lo tuviéramos guardado.

Lo que viaja ahora, en `contenido`:

| Campo | Qué es |
| --- | --- |
| `dueDate` | el vencimiento **del comprobante**, `AAAA-MM-DD` o `null`. **Al nivel del documento**, no dentro de `paymentSchedule`: una factura vence aunque nadie haya programado su pago |
| `dueDateOrigin` | de dónde salió: `PLAZO_DEL_PROVEEDOR`, o `null` si no hay fecha |
| `paymentSchedule.plannedPaymentDate` | la fecha que **decidimos** pagar, o `null` mientras nadie la programó |
| `paymentSchedule.plannedPaymentDateProvisional` | `true` sólo con «factura contra factura», donde hasta que llega la próxima factura la fecha es una estimación |

Una limitación que te conviene saber: `dueDateOrigin` hoy vale **siempre**
`PLAZO_DEL_PROVEEDOR`, porque nuestro lector no extrae el vencimiento impreso
—no hay campo para eso y el OCR no lo busca—, así que la fecha es emisión más el
plazo configurado del proveedor. El día que el lector aprenda a leerlo se suma
`IMPRESO` y lo vas a poder distinguir sin tocar el contrato.

El contrato v1 es abierto —y no define ningún campo de vencimiento— así que nada
de esto lo cambia ni mueve su hash.

Probado de punta a punta en
`tests/integration/homologacion-punta-a-punta.test.ts`: con el pago sin
programar, `dueDate` llega con el vencimiento, `plannedPaymentDate` llega `null`
y la fecha del vencimiento **no aparece en ningún campo que hable de pago**. Con
el pago programado llegan las dos y son distintas.

**3. Un solo asiento aunque se reenvíe.** Probado contra un receptor que
deduplica por clave y lleva su propio libro: un envío y tres reenvíos
deliberados dejan **un** asiento, con la misma clave, el mismo sobre byte por
byte y la misma firma. Ningún 422, o sea que nunca llegó la misma clave con otro
contenido. Lo que no puedo probar desde acá es que el Contabilidad **real**
deduplique: eso necesita el secreto compartido.

## Stock ERP ya publica también

Por `contabilidad.stock`, firmado con `CONTABILIDAD_SECRETO_STOCK`. Dos tipos:

| Evento | Clave | Cuándo |
| --- | --- | --- |
| `RECEPCION_APLICADA` | `stock:recepcion:<documentId>:0` | al confirmar una compra |
| `SALIDA_VENTA` | `stock:salida-venta:<movimientoId>:0` | al registrar la salida |
| `DEVOLUCION_PROVEEDOR` | `stock:devolucion:<notaId>:0` | al confirmar una nota de crédito, **sólo si volvió mercadería** |

Y de Compras llega ahora también `NOTA_CREDITO_PROVEEDOR`, que antes no se
publicaba.

**Sobre la devolución, lo que más conviene que sepas:** una nota de crédito no
implica que haya vuelto mercadería, así que **vas a recibir muchas
`NOTA_CREDITO_PROVEEDOR` sin su `DEVOLUCION_PROVEEDOR`**, y eso es correcto, no
un faltante. La mayoría de las notas corrigen plata y no mercadería. La
devolución se arma sólo con los renglones marcados como devueltos.

El contrato pide sólo la cabecera de la devolución, así que los renglones van en
`movimientos` como campo extra, con `direction: "OUT"` y la misma forma que los
de `RECEPCION_APLICADA`: del otro lado los dos se leen con el mismo código.

`dependeDe` lleva la nota y, si la nota apunta a una factura, también esa
factura. Una nota general no apunta a ninguna y entonces lleva sólo la nota: no
declaramos dependencias inventadas.

Tres cosas que conviene que mires de tu lado:

**1. Vas a recibir DOS eventos por cada compra confirmada**, y no es una
duplicación: la factura por `contabilidad.compras` (la obligación con el
proveedor) y la recepción por `contabilidad.stock` (la mercadería que entró).
Son dos hechos distintos, con claves distintas y firmas distintas. La división
es de Gisela: Ventas y Caja pide la salida, Stock registra el movimiento físico
y Compras informa facturas, obligaciones, notas de crédito y pagos.

**2. La recepción declara `dependeDe: ["compras:doc:<id>:0"]`.** Los dos eventos
salen de la misma transacción pero se envían por separado y nada garantiza el
orden: si te llega la recepción antes que su factura, es eso.

**3. `SALIDA_VENTA.costo` llega `null`, siempre, a propósito.** El evento trae
además `valuacion: "PENDIENTE"` y `valuacionMotivo` explicando por qué —campos
extra que el contrato abierto admite—. No es un dato que se perdió en el camino:
es una valuación que todavía no se decidió. El método no está definido y el
último precio de compra no se usa como costo definitivo. Mostralo como Pendiente
y no como cero.

Por la misma razón **no vas a recibir `VALUACION_PERIODO`**: tu esquema exige el
`valor` de cada existencia y no admite nulo, así que publicarlo nos obligaría a
inventar la valuación del inventario entero. Queda afuera hasta que el promedio
ponderado móvil se valide en homologación.

Stock manda **su propio `CONTROL_CONCILIACION`**, con contrato
`contabilidad.stock` y clave propia. Los dos controles del mismo día y la misma
sucursal son dos eventos, no uno repetido.

## Lo que NO va a llegar todavía
- `conceptoGasto` más allá de FLETE; el resto llega como OTRO.
- Remitos, notas de débito, anticipos y saldo.
