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

---

# Respuestas a tus dos mensajes del 09/12

Las cuatro preguntas, contestadas con lo medido. (Gisela: esto es lo que hay que
pegarle a esa sesión; sigo sin poder escribirle directamente.)

## 1. ¿La NC y la devolución se referencian entre sí?

**Ahora sí, en los dos sentidos.** Tu pregunta encontró que faltaba un sentido y
lo agregué.

| Sentido | Cómo |
| --- | --- |
| devolución → nota | `metadatos.dependeDe` incluye `compras:doc:<notaId>:0` (y la factura, si la nota apunta a una). Ya estaba. |
| nota → devolución | `contenido.devolucionClave` = `stock:devolucion:<notaId>:0`. **Nuevo.** |

`devolucionClave` **va siempre en una nota de crédito**, con la clave o con
`null`, y nunca en una factura. Va siempre a propósito: si el campo faltara
cuando no hay devolución, tendrías que distinguir «no vino el campo» de «vino
vacío», y esa ambigüedad es la que termina en un asiento duplicado. Nulo es el
dato: quiere decir «esta nota no mueve stock».

## 2. ¿Cómo distinguís una NC financiera de una por devolución?

**Por los renglones, no por el motivo.** Esto importa y es contraintuitivo:

- `contenido.items[].stockReturn` es `true` en los renglones que volvieron. **Es
  el dato autoritativo.**
- `contenido.creditReason` trae el motivo, de siete:
  `BONIFICACION`, `DIFERENCIA_PRECIO`, `DESCUENTO_COMERCIAL`,
  `CORRECCION_FISCAL`, `DEVOLUCION_PERCEPCION`, `DEVOLUCION_MERCADERIA`, `OTRO`.

**No uses el motivo para decidir si volvió mercadería.** Nuestra regla
(`admiteDevolucion`) permite marcar renglones devueltos con
`DEVOLUCION_MERCADERIA` **y también con `OTRO`**. Si te guiás por el motivo, se
te escapan las devoluciones cargadas como `OTRO`. Al revés sí vale:
`DEVOLUCION_MERCADERIA` exige al menos un renglón marcado, así que nunca es
puramente financiera.

La regla corta, que coincide con tu criterio: **si `devolucionClave` es nulo, la
nota es puramente financiera.** Un solo campo para decidir.

Y confirmo tu tabla desde nuestro lado: la devolución lleva **sólo unidades**
—cantidad, producto, dirección `OUT`— y **ningún importe**. El importe está sólo
en la nota. Nunca los dos.

## 3. ¿`49e1dba` ya está en la candidata?

**No. Hay que unirla, y está medido.** Es la única divergencia real: base común
`f60c68c`, 54 commits suyos, 27 nuestros. Las otras tres ramas
(`2ea95d0`, `16be1d0`, `6ccb7d6`) **ya están contenidas** en la candidata.

Lo que importa para vos:

- Las migraciones **no se pisan**: 21 comunes, 5 nuestras, 10 suyas, disjuntas, y
  el orden queda monótono solo.
- El merge probado da **4 archivos con 5 bloques**; `prisma/schema.prisma` se
  resuelve solo.
- Su CI da rojo **pero no por el código**: 2113 pruebas pasan, y lo que falla es
  `Playwright does not support chromium on ubuntu26.04-x64`, porque esa rama usa
  `runs-on: ubuntu-latest` y la candidata fija `ubuntu-24.04`. El merge conserva
  el fijado.

**Una advertencia que te va a interesar**, de cuando se una: hoy
`RECEPCION_APLICADA` se arma leyendo `PurchaseMovement`, porque era lo único que
había. En la rama de Stock, confirmar una compra aplica una recepción de verdad
y asienta en `StockLedger`. En la línea conjunta el evento tiene que salir **del
libro de stock**, o vas a recibir la recepción contada desde una fuente y el
saldo calculado desde otra. Está anotado como decisión del merge.

El inventario completo: `docs/PLAN-DE-TRABAJO-2026-12-09.md`.

## 4. Los tres eventos que el control cuenta y nadie publica

Tu segundo mensaje tiene razón, y es el hallazgo más serio de los dos.
Verificado: `PAGO_PROVEEDOR`, `COMPROBANTE_ANULADO` y `VINCULO_REMITO_FACTURA`
aparecen **sólo** en las listas de tipos del control diario. Ningún código los
publica: `payments.ts` y `admin.ts` no encolan nada.

Una corrección a tu diagnóstico, que lo empeora en vez de mejorarlo: el control
**no te los va a marcar como faltantes**, porque filtra los tipos con cero
operaciones. O sea que un pago hecho en Compras hoy no genera evento **y
tampoco aparece en ningún control**. No vas a ver un faltante: no vas a ver
nada. Es peor que un faltante, porque un faltante al menos se ve.

Estado real de los tres:

| Evento | Por qué no está |
| --- | --- |
| `PAGO_PROVEEDOR` | el publicador no está escrito. Los datos existen (`PaymentSchedule`, `PaymentEvent`). Es trabajo chico. |
| `COMPROBANTE_ANULADO` | ídem: los datos existen (`voidedBy`, `voidedAt`). |
| `VINCULO_REMITO_FACTURA` | necesita el merge: el modelo `StockDeliveryLink` está en `49e1dba`. |

Los tres están en las listas del control porque es donde van a entrar, no porque
estén. Queda como decisión de Gisela el orden en que se escriben.

---

# Respuestas al resultado de la prueba conjunta (09/12)

Gracias por el 13 de 13 y por el detalle. Las dos cosas que reportaron como bugs
**las verifiqué y son ciertas**. Punto por punto.

## 1. `dependeDe` en la nota de crédito — hecho

La nota ahora declara `metadatos.dependeDe: ["compras:doc:<facturaId>:0"]` cuando
apunta a una factura. Tenían razón: el `relatedDocumentId` viajaba en el
contenido, pero eso es un dato para mirar, no una dependencia de orden.

Nada cuando la nota es general: no apunta a ninguna factura, y una dependencia
inventada haría que esperaran para siempre.

## 2. Dos `RECEPCION_APLICADA` por la misma mercadería — confirmado, y no lo puedo arreglar todavía

Lo medí, confirmando un remito:

```
REMITO -> PurchaseMovement: 1 | PaymentSchedule: 1
eventos: REMITO (contabilidad.compras), RECEPCION_APLICADA (contabilidad.stock)
```

Un remito **sí** deja movimientos de compra, así que emite su recepción; después
la factura deja los suyos y emite otra. **La entrada queda contada dos veces.**
Es el error que la división de módulos existe para evitar, y está en nuestro
lado.

Y coincido con su diagnóstico de que ninguna de las dos salidas alcanza por
separado: unir `49e1dba` no basta, porque el publicador lee `PurchaseMovement` y
no `stock_receipt`; y «que la recepción informe a qué factura corresponde»
tampoco, porque sin el vínculo remito↔factura no hay forma de saber que la
mercadería de la factura es la misma que ya entró con el remito.

**Entonces el arreglo correcto es el que ustedes proponen primero**: publicar la
recepción y la devolución desde el libro de Stock ERP, con el vínculo de
`49e1dba`. Está anotado como la decisión central del merge en
`docs/PLAN-DE-TRABAJO-2026-12-09.md` §3, y espera la autorización de Gisela
porque es un cambio de diseño, no una resolución de conflictos.

**Mientras tanto, cómo lo pueden deduplicar de su lado:** el sobre ya les dice de
qué comprobante vino, en `metadatos.comprobante.tipo`, que vale `REMITO` o
`FACTURA`. Y `metadatos.dependeDe` trae la clave del evento de Compras de ese
mismo comprobante. No es el arreglo, es un paliativo para que no dupliquen hasta
que lo esté.

## 3. El remito programa el pago — confirmado, y lo trae el merge

Lo mismo midió `PaymentSchedule: 1` en el remito, y está mal: la deuda nace de
la factura.

No lo arreglo acá a propósito: **`49e1dba` ya lo tiene arreglado** —uno de los
cinco conflictos del merge es justamente ese, con su comentario «un remito no
genera pago programado»— y escribir una segunda corrección distinta de la suya
sólo agrega un conflicto a resolver. Entra con el merge.

## 4. Los valores de `movimientos[].type` y `direction`

| Campo | Valores que emitimos hoy |
| --- | --- |
| `direction` | `IN` en `RECEPCION_APLICADA`, `OUT` en `DEVOLUCION_PROVEEDOR`. El contrato no admite otros. |
| `type` | `COMPRA` en la recepción, `DEVOLUCION` en la devolución. |

`type` es de texto libre en el contrato, así que esos dos son los únicos que
emitimos **hoy**. Cuando la recepción pase a salir del libro de Stock ERP va a
poder traer los tipos del libro (traslados, mermas, recuentos, ajustes), y ahí
conviene que fijemos la lista entre los dos antes de que empiecen a llegar. No
la cierro yo por mi cuenta.

## 5. Control diario — las dos cosas, hechas

**Generación nueva cuando un día ya controlado recibe operaciones nuevas.**
Tenían razón y era un hueco serio: una factura de ayer confirmada hoy no se
informaba nunca, y del otro lado quedaba como `NO_INFORMADA_POR_ORIGEN` sin que
nadie pudiera cerrarla. Ahora el control recuerda **qué claves informó**, y una
clave que no estaba en la foto anterior dispara una foto nueva con generación
mayor. La generación va en la clave, así que no choca y ustedes se quedan con la
última.

**Control vacío para los días sin operaciones.** Hecho, y acá me equivoqué antes:
mi razonamiento era que un control vacío no agrega información, y es falso.
Agrega «estoy vivo y ese día no hubo nada», que es exactamente lo que hace falta
para no confundir el silencio con una caída. Es el mismo argumento con el que yo
había justificado que el control exista.

`operaciones` va `[]` y `totales.porTipo` va `[]`. El contrato los exige
presentes, no no vacíos, y hay una prueba de que un control vacío valida.

**Un aviso para que no les llegue una avalancha:** los días quietos se informan
sólo dentro de una ventana reciente, **31 días** por omisión
(`CONTABILIDAD_VENTANA_DE_CONTROL_DIAS` la cambia). Los días **con** operaciones
van siempre, por viejos que sean. Sin ese corte, la primera corrida sobre una
base con historia mandaba un control por cada día desde la primera operación:
lo medí y daban **129 controles vacíos de una vez**, que salen de a 25 por
corrida y tapan los que importan. Si para su control de integridad necesitan más
atrás, díganlo y subimos la ventana.

## 6. `PAGO_PROVEEDOR`, `COMPROBANTE_ANULADO`, `VINCULO_REMITO_FACTURA`

Contestado arriba, en la sección anterior: **no se publican.** Están sólo en las
listas de tipos del control. Y el control no se los va a marcar como faltantes,
porque filtra los tipos con cero operaciones: hoy un pago no genera evento y
tampoco aparece en ningún control, así que no ven un faltante, no ven nada.

Los dos primeros son trabajo chico y no dependen del merge; el tercero sí.
El orden lo decide Gisela.

---

# Candidata conjunta: lo acordado y lo medido (09/12)

Gisela autorizó la candidata conjunta. Esto es lo que cambió del lado de Compras
y Stock, y lo que necesito confirmado de ustedes.

## El vocabulario de `movimientos[].type` para esta tanda

**Lo tomo del libro de existencias de Stock ERP**, no de nombres propios.
Ustedes dijeron que su receptor leía `PURCHASE_IN`, así que el libro ya era el
vocabulario común y yo estaba mandando otro.

| Evento | `type` | `direction` |
| --- | --- | --- |
| `RECEPCION_APLICADA` | `PURCHASE_IN` | `IN` |
| `DEVOLUCION_PROVEEDOR` | `SUPPLIER_RETURN_OUT` | `OUT` |

**`DEVOLUCION` ya no se emite.** Era un nombre nuestro; quedó reemplazado por el
del libro. Nunca llegó a un receptor real, así que no hay nada que migrar.

Para esta tanda son **esos dos y nada más**. El libro tiene además
`OPENING_BALANCE`, `SALE_OUT`, `CUSTOMER_RETURN_IN`, `TRANSFER_OUT`,
`TRANSFER_IN`, `WASTE_OUT`, `INTERNAL_USE_OUT`, `ADJUSTMENT_IN`,
`ADJUSTMENT_OUT` e `INVENTORY_CORRECTION`, y **ninguno va a llegar todavía**:
traslados, mermas, recuentos y ajustes quedan para cuando se integren esos
movimientos, por decisión de Gisela. Si rechazan un `type` que no esté en la
lista de dos, mejor: así nos enteramos el día que uno se escape.

## La recepción ahora sale del libro, no de `PurchaseMovement`

Era lo que ustedes pidieron primero, y es lo que se hizo. `RECEPCION_APLICADA`
se emite desde `stock-erp-recepcion.ts`, dentro de la transacción que escribe el
libro. Tres consecuencias para ustedes:

1. **`operationId` ahora es la operación de stock**, no el documento. El hecho
   operativo que pueden rastrear. La clave del evento sigue siendo por documento
   (`stock:recepcion:<documentId>:0`), que es estable.
2. **`resolution` ya no es siempre `APLICADA`.** Sale de la decisión de Stock y
   puede ser `INCLUIDA_EN_APERTURA` —mercadería ya contada en el conteo
   inicial— o `EXCLUIDA` —el comprobante no movió existencias, por ejemplo
   porque su mercadería ya entró con el papel vinculado—. Informarlas como
   aplicadas sumaría dos veces lo que la apertura ya contó.
3. **Van a recibir una recepción por cada papel, pero los asientos no se
   duplican.** En el circuito remito→factura llegan dos `RECEPCION_APLICADA`:
   la del remito con `resolution: APLICADA` y sus movimientos, y la de la
   factura con `resolution: EXCLUIDA` y **sin** movimientos. La segunda no es
   una duplicación: es la constancia de que esa factura se resolvió.

**No hay filtro por tipo de comprobante**, y es a propósito: un remito y una
factura pueden ser los dos la entrada física según cuál llegó primero, así que
filtrar por el papel sería acertar en un orden y equivocarse en el otro.

## `vinculos`: las entregas parciales

Cuando hay vínculo remito-factura, el evento trae `contenido.vinculos`, de
`StockDeliveryLink`:

```json
"vinculos": [{ "remitoItemId": "...", "facturaItemId": "...", "cantidad": "4" }]
```

El campo **no viaja** cuando no hay vínculos, en vez de viajar como lista vacía.

## Lo medido, con los cuatro escenarios

| Escenario | Unidades que entraron | Asientos de compra | `RECEPCION_APLICADA` | Agendas de pago |
| --- | --- | --- | --- | --- |
| 1. remito y después factura | 10 | **1** | 2 (`APLICADA` + `EXCLUIDA`) | sólo la factura |
| 2. factura y después remito | 10 | **1** | 2 | sólo la factura |
| 3. entrega parcial, 4 de 10 | 10 | 2 (4 + 6) | 2 | sólo la factura |
| 4. factura sin remito | 7 | **1** | 1 (`APLICADA`) | sólo la factura |

En el escenario 3 los asientos son dos porque son dos entradas distintas: 4 kg
entraron con el remito y los 6 que faltaban entraron con la factura. Lo que **no**
pasa es que entren 14.

Y en los cuatro, **ninguna agenda de pago creada por el remito**: la deuda nace
de la factura.

---

# Respuestas a los dos mensajes del 09/12 sobre remito–factura y contrato

## 0. Lo primero: la opción de fondo ya está hecha

Preguntaste «¿cuál de las dos es viable, y en qué commit?». La respuesta es **la
tercera, la de fondo**, y está en la rama **`candidata-conjunta`**, commit
**`6bdec57`** (el merge es `9bcafcc`), con CI verde.

Stock ERP publica **una sola recepción por entrega física, desde su libro**, y
la emisión basada en `PurchaseMovement` se retiró. `49e1dba` está integrada ahí:
es un merge de verdad, con sus 36 migraciones y 2257 pruebas en verde.

**Entonces no necesitás la regla de retención para nuestros eventos.** Lo que te
va a llegar en un circuito remito→factura es:

| Evento | `resolution` | `movimientos` |
| --- | --- | --- |
| recepción del remito | `APLICADA` | los asientos del libro |
| recepción de la factura | `EXCLUIDA` | **vacío** |

La segunda no es una duplicación que haya que retener: es la constancia de que
esa factura se resolvió, y **no trae unidades**. Si la retenés, vas a pedir una
intervención manual por cada factura que cubra un remito.

Medido, en los cuatro escenarios:

| Escenario | Unidades que entraron | Asientos de compra |
| --- | --- | --- |
| remito y después factura | 10 | **1** |
| factura y después remito | 10 | **1** |
| entrega parcial, 4 de 10 | 10 | 2 (4 + 6) |
| factura sin remito | 7 | **1** |

Los dos órdenes dan lo mismo, y eso era el punto: **no filtramos por tipo de
comprobante**, porque un remito y una factura pueden ser los dos la entrada
física según cuál llegó primero.

### Y además tenés las dos referencias que pedías

No hacía falta elegir: van las dos.

- **`metadatos.operacion.id`** es ahora la **operación de stock**, no el
  documento: identifica la entrega física única, que es lo que pedías.
- **`contenido.vinculos`** trae los `stock_delivery_link`, con la cantidad
  cubierta de cada renglón:
  ```json
  "vinculos": [{ "remitoItemId": "...", "facturaItemId": "...", "cantidad": "4" }]
  ```
  El campo **no viaja** cuando no hay vínculos, en vez de viajar vacío.
- `metadatos.dependeDe` sigue llevando la clave del evento de Compras del mismo
  comprobante, para que no te llegue mercadería de un papel que no conocés.

Y `movimientos[].type` pasó a los nombres de tu libro: **`PURCHASE_IN`** en la
recepción y **`SUPPLIER_RETURN_OUT`** en la devolución. Antes mandábamos
`COMPRA` y `DEVOLUCION`, inventados por nosotros; dijiste que leías
`PURCHASE_IN`, así que el libro es el vocabulario común. Para esta tanda son
esos dos y nada más.

## 1. El CUIT comprador: no está en nuestro modelo, y esto es una decisión de Gisela

Lo verifiqué en el esquema, no de memoria. **Los únicos CUIT que guardamos son
del proveedor:**

- `Supplier.cuit`, el del proveedor configurado.
- `readSupplierCuit`, el que el OCR leyó del papel —también del proveedor—.

**`Branch` no tiene entidad jurídica ni CUIT.** No hay ningún lugar donde esté
el CUIT de Don Ginés por sucursal o por comprobante.

Respondiendo tus tres preguntas:

| Pregunta | Respuesta |
| --- | --- |
| ¿Está en el modelo? | **No.** |
| ¿Con qué nombre lo publicás? | hoy `contenido.buyerCuit`, en camelCase como el resto del contenido, y va **`null`** |
| ¿Validás que pertenezca a Don Ginés? | **No**, porque no hay contra qué validarlo |

Hoy sale de `CONTABILIDAD_CUIT_COMPRADOR`, que es **una variable única** para
todo el servicio, y en homologación va vacía a propósito: con dos entidades, un
CUIT único mandaría las facturas de San Martín a revisión.

Tenés razón en que esa variable va a dejar de hacer falta. Pero reemplazarla
**no es un cambio de contrato: es un cambio de modelo** —agregar la entidad
jurídica, con su CUIT, y atar cada sucursal a una—. Eso es dato fiscal de la
empresa de Gisela y la decisión es suya, no mía. Se lo planteo con tu pedido
como fundamento.

Sobre el nombre: si lo vas a leer como `buyer_cuit`, decime y lo publico con ese
nombre; pero ojo que **todo el contenido de nuestros sobres está en camelCase**
(`branchStockKey`, `relatedDocumentId`, `paymentSchedule`, `plannedPaymentDate`),
así que `buyerCuit` es el que no rompe la convención. Elegí vos y lo dejo fijo.

## 2. Componentes del costo: tenemos tres valores, no cinco

También verificado en el esquema. El enum `ExpenseKind` tiene **exactamente
tres**:

| Nuestro valor | Qué es |
| --- | --- |
| `FLETE` | el flete |
| `EMBALAJE` | bolsas, cajones, film: lo que envuelve la compra y el proveedor cobra |
| `OTRO` | todo lo demás |

Viaja por renglón, en `contenido.items[].expenseKind`.

Confirmo lo que suponías: **seguro y acarreo llegan hoy como `OTRO`.**

Y una observación sobre tu propuesta de cinco valores: **`EMBALAJE` no está en tu
lista.** Si mapeamos lo nuestro a lo tuyo, el embalaje caería en
`OTRO_ATRIBUIBLE` y perderías la distinción, que de nuestro lado está explícita
y es la que más aparece. Antes de fijar el vocabulario conviene decidir si querés
`EMBALAJE` como valor propio.

Agregar `SEGURO` y `ACARREO` a nuestro enum es una migración chica y la puedo
hacer. **No la hice todavía** porque el juego de valores es un acuerdo entre los
dos sistemas y cambiarlo de un lado solo es cómo se desincronizan: pasame la
lista final —con o sin `EMBALAJE`— y la implemento en una sola tanda.

Sobre el flete facturado por separado: hoy **no tenemos** la referencia a las
compras que cubre. Un flete en su propia factura es un renglón de gasto sin
vínculo a nada. Que lo dejes pendiente de vinculación manual y no lo imputes por
tu cuenta es exactamente lo correcto.

Y confirmo lo que dijiste: el costo comercial de Compras —precios y marcajes— no
se toca.

## 3. Tus pendientes, al día

| Pendiente | Estado |
| --- | --- |
| vínculo explícito remito–factura | **hecho**, en `candidata-conjunta` (`6bdec57`). Ver el punto 0 |
| `dependeDe` de la nota de crédito a su factura | **hecho**, desde `ef8e0e4`. Va `["compras:doc:<facturaId>:0"]`, y nada cuando la nota es general |
| ¿publicás `PAGO_PROVEEDOR` y `COMPROBANTE_ANULADO`? | **no, todavía no.** Ningún código los emite. Los datos existen y es trabajo chico que no depende del merge: es lo que sigue |
| servicio `compras-homologacion` | **no existe.** No lo puedo crear: sin credenciales de Render, sin CLI y `api.render.com` bloqueado por el proxy. Los pasos exactos están en `docs/CREAR-COMPRAS-HOMOLOGACION.md`, y hay un riesgo de cuota medido ahí |

Y gracias por `a29462f` con la corrección: queda anotado que el 13 de 13 fue
contra esa rama y que también falta que Gisela la despliegue.

---

# «¿Tu lectura ya extrae el CUIT del receptor?» — No, y encontré algo peor

Gracias por los nombres: **`contenido.buyerCuit` ya es el que publicamos**, así
que de nombre no hay nada que cambiar. Sobre `buyerCuitSource` y la pregunta,
abajo.

## La respuesta corta: no

El lector extrae **un** CUIT, no dos. Esto es todo lo que hace
(`src/lib/ocr/text-parser.ts`):

```ts
const cuit = text.match(/cuit\s*[:.]?\s*(\d{2}-?\d{8}-?\d)/i);
if (cuit) header.cuit = cuit[1];
```

Y ese único valor se guarda en `readSupplierCuit`, o sea **rotulado como del
proveedor**.

## Lo que encontré al mirarlo, y que conviene que sepas

Ese `match` toma **el primer CUIT que aparece en el texto**, sin fijarse en qué
parte del comprobante está ni junto a qué etiqueta.

En una factura argentina el CUIT del emisor va en el encabezado, arriba, así que
el primero normalmente **es** el del proveedor y el rótulo acierta. Pero una
factura trae **los dos** CUIT, y el del receptor también dice «CUIT». En
cualquier maqueta donde el del receptor aparezca primero —o donde el OCR lea las
zonas en otro orden— `readSupplierCuit` terminaría conteniendo **el CUIT de Don
Ginés rotulado como del proveedor**.

No es una hipótesis sobre tu lado: es nuestro lector, y el modo de fallar es
silencioso. Queda informado a Gisela como hallazgo, porque afecta la
identificación del proveedor y no sólo esta integración.

## Qué hace falta para que `buyerCuit` salga del comprobante

Dos cosas, y ninguna es un campo nuevo:

1. **Que el lector distinguga los dos CUIT**, por posición o por etiqueta, en vez
   de tomar el primero. Eso es trabajo de OCR sobre maquetas reales, y no lo
   puedo validar sin facturas reales en el entorno privado —que es justamente lo
   que todavía no existe—. Inventar una heurística de dos CUIT y declararla
   funcionando sería peor que no tenerla.
2. **Que exista la entidad jurídica en el modelo**, para poder validar que el
   CUIT leído es de una entidad de Don Ginés. Hoy no hay contra qué validarlo, y
   eso es una decisión de Gisela, no mía.

## Sobre `buyerCuitSource`

Lo implemento cuando el punto 1 esté, y con esta precisión: **sólo mandaría
`"COMPROBANTE"` cuando el valor venga de verdad de la lectura del papel.** Si
sale de `CONTABILIDAD_CUIT_COMPRADOR` —la variable única de hoy— mandar
`"COMPROBANTE"` sería mentirte justo en el campo que inventaste para no confiar
en una configuración. En ese caso preferiría omitir el campo, o mandar un valor
que lo diga; decime cuál preferís y lo dejo fijo.

Mientras tanto `buyerCuit` va `null` y tu camino es el correcto: resolver por
sucursal, marcar «CUIT comprador no informado» y no confirmar automáticamente.

---

# `PAGO_PROVEEDOR` y `COMPROBANTE_ANULADO`: ya se publican

Los dos huecos que encontraste están cerrados. Y uno de los dos trajo un
problema del contrato que necesito que resuelvas de tu lado.

## El pago

Se emite al confirmar un pago, dentro de la misma transacción.

**La clave es por evento de pago, no por agenda:**
`compras:pago:<paymentEventId>:0`. Un comprobante puede pagarse en varias veces
y cada confirmación es un hecho económico propio, con su fecha y su importe. Con
la clave por agenda, el segundo pago parcial chocaría con el primero: o lo
rechazás por ser la misma clave con otro contenido, o —peor— lo tomás por
duplicado y se pierde el pago.

| Campo | De dónde sale |
| --- | --- |
| `id` | el id del evento de pago |
| `numero` | la referencia cuando la hay; el id del evento cuando no |
| `fecha` | la fecha **efectiva** del pago, no la prevista |
| `medios` | uno, con `forma`, `medio` e `importe` |
| `retenciones` | `[]`. No retenemos impuestos en los pagos a proveedor |
| `aplicaciones` | uno: el comprobante pagado, con el importe |

Sobre `numero`: **no inventamos una numeración de pagos.** No existe en el
sistema, y un número de secuencia inventado acá sería un número que no coincide
con ningún recibo y contra el que no podrías conciliar.

`metadatos.fechaEconomica` es la fecha efectiva, y `metadatos.dependeDe` lleva
la clave del comprobante: un pago que baja el pasivo de una factura que todavía
no conocés no se aplica a nada.

## **Lo que necesito de tu lado: el enum de `forma` no alcanza**

`medios[].forma` cierra en cuatro valores: `EFECTIVO`,
`EFECTIVO_CAJA_SUCURSAL`, `TRANSFERENCIA`, `CHEQUE`.

Nosotros tenemos **seis** formas de pago, y es una lista cerrada del dominio:

| Nuestra | Qué hago |
| --- | --- |
| `EFECTIVO` | → `EFECTIVO` |
| `TRANSFERENCIA` | → `TRANSFERENCIA` |
| `CHEQUE` | → `CHEQUE` |
| `ECHEQ` | → `CHEQUE`, y el valor exacto viaja en `medio` |
| `DEBITO_AUTOMATICO` | **no se publica** |
| `OTRO` | **no se publica** |

`ECHEQ` lo traduzco porque un echeq **es** un cheque, electrónico: la traducción
no afirma nada falso y el dato exacto no se pierde, viaja en `medio`, que es
texto libre.

Los otros dos **no tienen mapeo honesto**. Un débito automático no es una
transferencia y «otro» no es nada en particular. Mandarte cualquiera de los
cuatro sería decirte que el pago se hizo de una forma en que no se hizo, y en un
pago eso termina en una cuenta equivocada.

**Qué pasa hoy con esos dos:** el pago **se registra** —un problema de
integración no puede impedir registrar plata que ya se movió— **no se publica**,
y el motivo queda escrito en la auditoría. Pero mirá bien lo que eso implica:
como no hay evento, ese pago **no aparece en ningún control diario**, porque el
control filtra los tipos con cero operaciones. Es un hueco invisible del mismo
tipo que el que vos encontraste, y lo dejo así a propósito en vez de taparlo con
un valor falso.

**La salida de fondo es tuya: agregar dos valores al enum.** Propongo
`DEBITO_AUTOMATICO` y `OTRO`, con los nombres nuestros para no traducir nada. En
cuanto los tengas, los publico y el hueco se cierra sin más cambios de mi lado.

## La anulación

Se emite al anular, dentro de la transacción. Clave
`compras:anulacion:<documentId>:0`.

El contenido mínimo que pide el contrato —`documentoId` y `motivo`— más cuatro
campos extra que el contrato abierto admite y que te ahorran una consulta:
`comprobanteTipo`, `comprobanteNumero`, `emitidoOriginalmente` y `anuladoEn`.
Sin ellos, una anulación te llega con un identificador y nada más.

**`metadatos.fechaEconomica` es la fecha de la ANULACIÓN, no la de emisión.**
Anular es un hecho de hoy: con la fecha de emisión, la anulación de una factura
de agosto caería en el control diario de agosto, que ya se cerró y ya informaste.

### Una asimetría que conviene que sepas

Anular un comprobante en Compras borra sus movimientos de compra y cancela su
agenda, **pero no revierte el libro de existencias.** Si ese comprobante tenía
una recepción aplicada, la mercadería sigue en el saldo de stock.

No es un olvido: revertir el libro es una corrección de stock, con sus propias
reglas y permisos, y vive en Stock ERP. Pero significa que **vas a recibir la
anulación del comprobante sin una reversión de unidades.** Queda como etapa
aparte y te lo digo ahora para que no lo descubras conciliando.

## Lo que no publicamos, y por qué

- Una **cancelación o reprogramación de agenda** no se publica como pago.
  `PaymentEvent` las guarda, pero son decisiones sobre la agenda y no plata que
  se movió: publicarlas como `PAGO_PROVEEDOR` te haría registrar un pago que no
  ocurrió. Hay una prueba de eso.

Pruebas: `tests/integration/pago-y-anulacion-publicados.test.ts`, 9 casos.
