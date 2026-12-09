# Conectar Compras con Contabilidad, en homologación

Todo lo de acá es **sólo homologación, con datos sintéticos**. Producción no se
toca: usa otro servicio, otra base, otros secretos y otro archivo de Render.

- **Rama:** `homologacion-contabilidad`
- **Receptor:** `https://contabilidad-don-gines-homologacion.onrender.com`
- **Contrato:** `contabilidad.compras` v1, sha256 `422f4f95…c39e3` — **sin cambios**

> **La conexión está verificada contra el servicio real.** Falta una sola cosa:
> el secreto compartido. Ver el punto 0.

## 0. Qué se midió contra el receptor

Probado el 2026-12-07 contra `https://contabilidad-don-gines-homologacion.onrender.com`.

El servicio vive y es el correcto:

```
GET /api/salud  ->  200  {"estado":"OK","ambiente":"homologacion","version":"7f8f57f"}
```

Y la ruta que usa el publicador existe y hace lo que tiene que hacer. Con un
sobre **sintético** bien formado, firmado con un secreto **inventado**:

```
POST /api/v1/integraciones/eventos
  ->  401  {"estado":"RECHAZADO","motivo":"Firma inválida para COMPRAS."}
```

Esa es la respuesta correcta y es la prueba que importa: el receptor **aceptó la
forma del contrato** —si no, habría contestado `400 «El sobre no tiene la forma
esperada.»`, que es lo que devuelve con un cuerpo vacío— y **verificó la firma
por sistema de origen**, nombrando `COMPRAS`. El circuito está armado de punta a
punta; lo único que falta es que las dos puntas tengan el mismo secreto.

Nuestro publicador trata el `401` como definitivo y **no lo reintenta**, que es
lo correcto: una firma que no valida no mejora reintentando.

### Una advertencia para no perder una tarde

`CONTABILIDAD_EVENTOS_URL` es el **origen desnudo**, sin ruta. El publicador le
agrega `/api/v1/integraciones/eventos` solo.

Y ojo con el `v1`, porque me hizo perder el rato: Contabilidad tiene **dos**
familias de rutas de integración y se parecen demasiado.

| Ruta | Qué es |
| --- | --- |
| `/api/v1/integraciones/eventos` | **la de publicar.** `POST`, firma HMAC en el cuerpo, sin sesión |
| `/api/integraciones/eventos` | la de la consola. `GET`, con sesión de usuario; en `POST` contesta `404` |

Sin el `v1` la respuesta es `404 «Ruta inexistente»`, que se lee igual que «la
integración no existe todavía» y no lo es.

## 1. El servicio

`deploy/homologacion.render.yaml` levanta dos recursos y ninguno más:
`compras-homologacion` y su base `compras-homologacion-db`. En Render:

1. **New → Blueprint**, este repositorio, rama `homologacion-contabilidad`.
2. En «Blueprint file» elegir **`compras-don-gines/deploy/homologacion.render.yaml`**.
3. Antes de sincronizar, **mirar la lista de recursos**: tienen que ser
   exactamente dos, `compras-homologacion` y `compras-homologacion-db`. Si
   aparece `compras-don-gines`, está leyendo el archivo de producción: borrar
   el Blueprint **sin sincronizar**.
4. Render pide los tres secretos marcados `sync: false`. Ver el punto 3.

Todo lo de este Blueprint es plan **free**: no contrata nada pago.

## 2. Requisitos de base de datos

| | |
| --- | --- |
| Motor | PostgreSQL 16 |
| Nombre | `compras_homologacion_test` — **tiene que contener «test», «e2e» o «demo»** |
| Quién la crea | el propio Blueprint, como recurso nuevo |
| Extensiones | ninguna obligatoria para Compras |
| Migraciones | `npx prisma migrate deploy`, en el `startCommand` |
| Datos | los de `tests/e2e/sembrar.ts`, en cada arranque, con **identidades sintéticas** (ver abajo) |

El nombre no es cosmético: el sembrador tiene una guarda que **se niega a
escribir una sola fila** si la base no se llama así. Es lo que impide que un
`DATABASE_URL` mal copiado vacíe la base equivocada.

La base de producción está en Supabase y se carga a mano en el panel de
`compras-don-gines`. Este Blueprint **no la nombra** y no puede tocarla.

### Las identidades de los proveedores, que no son un detalle

El sembrado habitual da de alta tres proveedores, y **dos de ellos llevan un
CUIT con el dígito verificador correcto**: `30-71780890-4` y `30-71951960-8`.
Un CUIT estructuralmente válido puede ser el de una empresa de verdad, y uno de
esos dos está ahí —lo dice el comentario que lo acompaña— justamente «para que
la lectura reconozca la foto real».

En una base de prueba que sólo abre su dueña, eso es un costo acotado. Pero este
servicio **le manda eventos a Contabilidad**, y ahí la regla es que sólo entran
datos sintéticos. Un CUIT ajeno viajando a otro sistema ya no es un detalle del
banco de pruebas.

Por eso el Blueprint fija `SEMBRAR_IDENTIDADES_SINTETICAS=1`, y los tres
proveedores se siembran así:

| | Nombre | CUIT |
| --- | --- | --- |
| uno | Proveedor de Prueba Uno S.A. | `30-00000001-0` |
| dos | Proveedor de Prueba Dos S.A. | `30-00000002-0` |
| ezra | Proveedor de Prueba Tres S.A. | `30-00000003-0` |

Los tres CUIT tienen el **dígito verificador mal a propósito**, así que no
pueden pertenecer a nadie. `tests/unit/identidades-de-prueba.test.ts` lo
verifica: si alguien los cambia por otros «más realistas», ese test falla. La
garantía no depende de que alguien se acuerde.

Lo buscado al encenderla es que **acá el lector no reconozca una factura real**.
Para esa prueba está el otro entorno, el de lectura en Safari, que sigue
sembrando como siempre. La variable está apagada por omisión.

## 3. Variables de entorno

Las que fija el Blueprint:

| Variable | Valor | Por qué |
| --- | --- | --- |
| `CONTABILIDAD_EVENTOS_URL` | `https://contabilidad-don-gines-homologacion.onrender.com` — **el origen, sin ruta** (ver punto 0) | sin ella el publicador queda apagado y Compras funciona igual |
| `CONTABILIDAD_AMBIENTE` | `homologacion` | el código **verifica** este valor: con `produccion` se niega a publicar |
| `CONTABILIDAD_CUIT_COMPRADOR` | *(vacía)* | con dos entidades, un CUIT único manda San Martín a revisión |
| `CONTABILIDAD_ENVIO_INMEDIATO` | `1` | intenta enviar apenas se confirma, sin esperar la tarea |
| `DATABASE_URL`, `STORAGE_*`, `APP_URL` | del Blueprint | aislados de producción |

Las tres que se cargan **a mano** en el panel del servicio:

| Variable | Quién la define | Mínimo |
| --- | --- | --- |
| `CONTABILIDAD_SECRETO_COMPRAS` | compartido con Contabilidad | **32 caracteres** |
| `CONTABILIDAD_SECRETO_STOCK` | compartido con Contabilidad | **32 caracteres** |
| `CONTABILIDAD_CLAVE_DE_ENVIO` | nuestra, nueva y aleatoria | — |

Los secretos se copian **entre los dos paneles de Render**, nunca por chat ni
por el repositorio. El código rechaza un secreto de menos de 32 caracteres: no
es una recomendación, no arranca.

`CONTABILIDAD_CLAVE_DE_ENVIO` no la conoce Contabilidad: sólo autoriza a
disparar nuestra ruta de envío.

## 4. Publicar y conectar

1. Sincronizar el Blueprint y esperar el primer despliegue.
2. Cargar los tres secretos y **Manual Deploy → Clear build cache & deploy**,
   para que el servicio arranque con ellos. `CONTABILIDAD_SECRETO_COMPRAS` es
   el que falta para que el `401` del punto 0 pase a `200`: tiene que ser
   **idéntico** al que tiene cargado Contabilidad de homologación.
3. Comprobar que vive y qué versión corre:
   ```bash
   curl -s https://compras-homologacion.onrender.com/api/health
   curl -s https://compras-homologacion.onrender.com/api/version
   ```
4. Avisarle a Contabilidad la URL y el commit. Ellos repiten la prueba conjunta.
5. Probar el circuito de punta a punta: entrar como `admin@e2e.local` /
   `PruebasDonGines1`, cargar una factura sintética y confirmarla. Con
   `CONTABILIDAD_ENVIO_INMEDIATO=1` sale sola; si no, disparar el envío:
   ```bash
   curl -s -X POST https://compras-homologacion.onrender.com/api/integrations/contabilidad-enviar \
     -H "Authorization: Bearer $CONTABILIDAD_CLAVE_DE_ENVIO"
   ```
   La respuesta trae qué se envió, qué quedó pendiente, los controles diarios
   generados y el estado de la bandeja.

### El envío no depende de una persona

Hay dos mecanismos, y hacen falta los dos:

- **Inmediato** (`CONTABILIDAD_ENVIO_INMEDIATO=1`): al confirmar una factura se
  intenta enviar enseguida, **después** del commit y **sin** hacer esperar a
  quien guardó. Si falla, el evento queda PENDIENTE con su próximo intento: que
  Contabilidad esté caída nunca es un error al guardar una compra.
- **Red de seguridad**: la ruta `/api/integrations/contabilidad-enviar`, que
  reintenta lo que falló, manda lo que quedó pendiente mientras el servicio
  dormía y genera los controles diarios. **Hace falta algo que la llame.**

En plan gratuito el servicio se duerme, así que un temporizador interno no
sirve: el proceso no está. Hace falta algo de afuera, y **ya está escrito**:

`.github/workflows/contabilidad-envio-homologacion.yml` (en la raíz del
repositorio, no dentro de `compras-don-gines/`). Despierta el servicio, dispara
la ruta de envío y deja la respuesta en el resumen de la corrida.

Hay que cargar dos secretos en **Settings → Secrets and variables → Actions**:

| Secreto | Valor |
| --- | --- |
| `COMPRAS_HOMOLOGACION_URL` | `https://compras-homologacion.onrender.com` |
| `CONTABILIDAD_CLAVE_DE_ENVIO` | la misma que está en el panel del servicio |

Sin esos dos el trabajo termina **bien** y no hace nada, con un mensaje que lo
explica. Es a propósito: un trabajo que falla todos los días se vuelve ruido y
se aprende a ignorarlo, y entonces el día que falla de verdad nadie mira.

#### El límite que importa, y que no se puede programar para esquivar

**`schedule` sólo dispara en la rama por omisión del repositorio, que acá es
`master`.** Mientras este archivo viva sólo en `homologacion-contabilidad`, el
horario **no va a correr**.

Lo que sí funciona desde ya es dispararlo a mano, en esta rama:

```bash
gh workflow run contabilidad-envio-homologacion.yml --ref homologacion-contabilidad
```

o desde la pestaña **Actions**, eligiendo el workflow y la rama.

Así que, contestando derecho: hasta que esto entre a `master` —que es una
decisión tuya— **el control diario se dispara a mano**. No es un olvido ni algo
que yo pueda resolver desde la rama; es cómo funciona Actions. Preferí decirlo
acá antes que dejar un horario que parece andar y no anda.

Corre cada cuatro horas y no una vez al día porque la misma ruta reintenta lo
que falló, y la espera entre reintentos llega a 15 minutos. El control diario es
idempotente —su clave no lleva reloj— así que pedirlo de más no duplica nada.

Las otras opciones, y por qué no:

- **`pg_cron` + `pg_net`** sirve, pero la base gratuita de Render no trae esas
  extensiones.
- **Un servicio de cron de terceros** significa darle a un proveedor nuevo la URL
  del servicio y la clave de envío. Es tu decisión, no mía.
- **El Cron Job de Render es pago**: descartado salvo que lo autorices.

## 5. El control diario de conciliación

Un sobre `CONTROL_CONCILIACION` por **día económico y sucursal**, con las
operaciones que Compras generó ese día y **el estado real del envío de cada
una**, incluidas las que fallaron.

Sin él, el control de integridad de Contabilidad queda `CON_ERRORES` por «nunca
envió su control», y con razón: una factura que nunca sale de nuestra bandeja
no deja un hueco visible del otro lado. El silencio y el «no hubo movimiento»
se ven idénticos.

- Lo **genera la ruta de envío**, sola, para los días ya cerrados (hasta ayer,
  hora argentina). Un control del día en curso diría que faltan operaciones que
  todavía no ocurrieron.
- La clave **no lleva reloj**: `compras:control-conciliacion:<fecha>|<sucursal>:<generación>`.
  Pedir dos veces el control del martes es pedir el mismo control.
- Para mandar una foto nueva del mismo día —después de reenviar lo pendiente—
  se usa una **generación mayor**.
- Un día sin operaciones **no genera control**.

Un detalle que se encontró probando y que importa: nuestra bandeja tiene el
estado `AGOTADO`, que **no está en el enum del contrato**. Se traduce a `ERROR`,
y el detalle real viaja en `motivo`. Sin esa traducción, el control entero
sería rechazado por el validador de Contabilidad — y el control existe
justamente para que no se pierda nada.

## 6. Vencimiento de las facturas

**Esta sección estaba mal y se corrigió.** Lo que sigue es lo que viaja hoy.

Son **dos fechas distintas**, y el sistema las tiene separadas a propósito:

| Dónde | Qué es |
| --- | --- |
| `Document.appliedDueDate` | el vencimiento **del comprobante** |
| `PaymentSchedule.dueDate` | cuándo **decidimos pagarlo** |

El comentario del esquema lo dice con todas las letras, porque confundirlas ya
fue un error una vez acá adentro: «acá se guardaba la fecha elegida al
confirmar, que pisaba el vencimiento real y dejaba sin forma de contestar ¿esta
factura está vencida? cuando se la había pospuesto».

El publicador mandaba **la segunda** bajo el nombre `dueDate`. Dos
consecuencias, las dos malas: Contabilidad calculaba la deuda vencida contra una
decisión nuestra, y una factura guardada **sin programar el pago** llegaba sin
vencimiento ninguno aunque lo tuviéramos guardado.

Lo que viaja ahora, en `contenido`:

| Campo | Qué es |
| --- | --- |
| `dueDate` | el vencimiento **del comprobante**, `AAAA-MM-DD` o `null`. Al nivel del documento, no dentro de la agenda: una factura vence aunque nadie haya programado su pago |
| `dueDateOrigin` | de dónde salió esa fecha: `PLAZO_DEL_PROVEEDOR`, o `null` si no hay fecha |
| `paymentSchedule.plannedPaymentDate` | la fecha que **decidimos** pagar, o `null` mientras nadie la programó |
| `paymentSchedule.plannedPaymentDateProvisional` | `true` sólo con «factura contra factura», donde hasta que llega la próxima factura la fecha es una estimación |

Los nombres viejos `paymentSchedule.dueDate` y `paymentSchedule.dueDateProvisional`
**ya no existen**. Nunca se envió un evento real con ellos, así que no hay nada
que migrar del otro lado.

### Una limitación que conviene saber

`dueDateOrigin` hoy vale siempre `PLAZO_DEL_PROVEEDOR`, porque **el lector no
extrae el vencimiento impreso**: no hay ningún campo para eso y el OCR no lo
busca. La fecha es emisión más el plazo configurado del proveedor.

O sea que «vencimiento impreso» todavía no existe en el sistema. Si hace falta
que Contabilidad reciba el vencimiento tal como está en el papel, hay que
enseñarle al lector a leerlo, y eso es trabajo aparte. El campo
`dueDateOrigin` está puesto para que ese día se sume `IMPRESO` y Contabilidad
pueda distinguirlos sin tocar el contrato.

Va `null` y no una fecha inventada cuando el proveedor no tiene plazo
configurado: entonces el comprobante no vence en ninguna fecha que el sistema
pueda afirmar, y afirmar la de emisión sería inventarse un acuerdo que no existe.

El contrato v1 es abierto —no tiene `additionalProperties: false`, y no define
ningún campo de vencimiento— así que agregarlos **no lo cambia ni mueve su hash**.

## 7. El publicador de Stock ERP

Ya está, y publica por **su propio contrato**: `contabilidad.stock`, firmado con
`CONTABILIDAD_SECRETO_STOCK`. El Blueprint ya pide ese secreto, así que no hay
nada nuevo que crear en Render.

### Qué publica

| Evento | De dónde sale | Cuándo |
| --- | --- | --- |
| `RECEPCION_APLICADA` | los `PurchaseMovement` del comprobante | al confirmar una compra, en la misma transacción |
| `SALIDA_VENTA` | un `SalesMovement` | al registrar la salida |
| `DEVOLUCION_PROVEEDOR` | los renglones `stockReturn` de una nota de crédito | al confirmar la nota, **sólo si volvió mercadería** |

### La devolución, y la regla que la gobierna

Una nota de crédito **no** implica que haya vuelto mercadería. Lo dice el
esquema en el comentario de `stockReturn`, y es lo que separa el efecto
financiero del efecto sobre la mercadería: una nota puede corregir un precio mal
facturado sin que se mueva una caja, y una misma nota puede corregir el precio
de un artículo y documentar la devolución de otro.

Por eso `DEVOLUCION_PROVEEDOR` se arma **sólo con los renglones marcados** y no
se emite si no hay ninguno —que es el caso más común—. Publicar una devolución
por cada nota de crédito sacaría del stock de Contabilidad mercadería que nunca
salió del negocio, y el error se vería recién cuando el inventario no cerrara.

El contrato pide sólo la cabecera, así que los renglones viajan en `movimientos`
como campo extra, con `direction: 'OUT'`. Sin ellos, Contabilidad sabría que
algo volvió pero no qué, y una devolución sin renglones no se puede contabilizar
ni conciliar contra nada.

`dependeDe` lleva la nota y, **si la nota apunta a una factura**, también esa
factura. Una nota general —una bonificación trimestral, una corrección de
cuenta— no apunta a ninguna, y declarar una dependencia inventada haría que
Contabilidad esperara para siempre un evento que nadie va a mandar.

### Y la nota de crédito del lado de Compras

Al conectar la devolución apareció que `NOTA_CREDITO_PROVEEDOR` **no se
publicaba**: `confirmarNotaDeCredito` no encolaba nada. Una devolución cuya nota
de crédito nunca llega es un evento que no se puede contabilizar, así que se
publica también, por `contabilidad.compras`.

Reusa el mapeador de factura, porque el contrato le da el mismo esquema de
contenido. Y ahí había una trampa: el mapeador deducía el tipo con la factura de
comodín, así que una nota de crédito salía rotulada `FACTURA_PROVEEDOR` —el
mismo contenido con el signo de la factura, sumando donde tiene que restar—. No
era alcanzable mientras las notas no se publicaran; conectarlas es exactamente
lo que la volvía alcanzable, así que se desarmó primero. Hay además una guarda
que verifica el rótulo antes de encolar, y una prueba de cada cosa.

Un evento de recepción **por comprobante**, no por renglón: la recepción de una
factura es un solo hecho aunque mueva veinte renglones. La clave es
`stock:recepcion:<documentId>:0` y no lleva reloj, así que reenviarla no agrega
un asiento.

### La frontera entre los dos módulos

La factura y la mercadería son **dos hechos distintos** y viajan por contratos
distintos: la obligación con el proveedor en `contabilidad.compras`, la entrada
de mercadería en `contabilidad.stock`. Es la división que pediste, y es lo que
evita que Contabilidad reciba la misma entrada informada dos veces.

Por eso la recepción la publica Stock aunque el hecho nazca al confirmar una
factura en Compras. Y por eso `RECEPCION_APLICADA` salió del control diario de
Compras: el contrato lo pone en `contabilidad.stock`.

La recepción declara `dependeDe: ["compras:doc:<id>:0"]`. Los dos eventos salen
de la misma transacción pero se envían por separado, y nada garantiza el orden:
sin eso, Contabilidad podría recibir la mercadería de una factura que todavía no
conoce.

### El costo va nulo, y es una decisión

`SALIDA_VENTA.costo` viaja **`null`**, con `valuacion: "PENDIENTE"` y el motivo
escrito dentro del propio evento. Es lo que pediste: si falta costo unitario,
valor u origen de valuación, esos campos van vacíos y la valuación queda
Pendiente, y **el último precio de compra no se usa como costo definitivo**.

Tenemos el precio de la última compra y sería fácil ponerlo ahí. Sería también
la peor clase de error: un número plausible, que nadie revisa porque parece
bien, decidiendo el resultado del período. Un nulo se ve; un costo inventado no.

Por la misma razón **no se publica `VALUACION_PERIODO`**: el contrato exige el
`valor` de cada existencia y no admite nulo, así que publicarlo obligaría a
inventar la valuación de todo el inventario. Queda afuera hasta que el promedio
ponderado móvil se valide en homologación.

### Su propio control diario

Stock lleva control diario aparte, con su contrato y su clave. Los dos sistemas
usan el mismo tipo `CONTROL_CONCILIACION` en la misma bandeja, así que había que
separarlos por contrato: sin eso, el control de Compras del martes contaba como
si Stock también lo hubiera hecho y el de Stock nunca se generaba. El síntoma
del otro lado habría sido «Stock nunca manda su control» — justo lo que el
control existe para detectar.

### Dos cosas que hubo que arreglar para que esto funcionara

1. **El publicador firmaba todo con el secreto de Compras.** Con un solo
   publicador no se notaba. Con el de Stock, cada evento suyo habría salido
   firmado con la clave equivocada y Contabilidad lo habría rechazado con 401
   —que el publicador trata como definitivo y no reintenta—. El síntoma habría
   sido «Stock no publica nada» y la causa habría estado a dos archivos de
   distancia. Ahora el secreto sale de `sistemaOrigen`, que es parte del sobre
   firmado y por lo tanto no se puede falsear.
2. **El verificador del contrato buscaba el evento sólo por tipo.** Con
   `CONTROL_CONCILIACION` tres veces en el catálogo, el control de Stock se
   habría validado contra el esquema de Compras. Un verificador que mira el
   esquema equivocado es peor que no tener verificador.

Si falta el secreto de Stock, **la compra se guarda igual**, su evento de
Compras sale, y lo único que no hay es el de Stock. Probado: que la integración
de stock no esté lista no puede dejar a una sucursal sin poder cargar una
compra.

### `VINCULO_REMITO_FACTURA`: no se puede publicar, y no es por falta de ganas

El evento existe en el contrato pero **no hay de dónde sacarlo**. Buscado a
fondo en el esquema:

- La **única** relación entre dos comprobantes es `NotaDeCreditoDe`, de una nota
  de crédito a su factura. No hay ninguna de remito a factura.
- No hay **ninguna** columna que una un renglón con otro renglón. Las dos
  `documentItemId` que existen son de `PurchaseMovement` y `StockOutbox`, y cada
  una apunta a su propio renglón.
- Un remito es, hoy, un `Document` con `docType: 'REMITO'` y nada más. No hay
  estado de «facturado», ni cantidad pendiente de facturar, ni nada que empareje
  un renglón entregado con el renglón que después lo factura.

El evento necesita `remitoDocId`, `facturaDocId`, `remitoItemId`,
`facturaItemId` y `cantidad`: los cinco salen de un emparejamiento que el
sistema no hace.

Así que publicarlo no es trabajo de integración: primero hay que **construir el
emparejamiento** —el modelo del vínculo, la lógica o la pantalla que empareja
renglones, y el seguimiento de la cantidad pendiente para las entregas
parciales—. Eso es una función del producto y es bastante más grande que este
publicador. Inventar los vínculos para que el evento salga sería mandarle a
Contabilidad correspondencias que nadie estableció.

Lo que sí quedó listo es el lugar: `VINCULO_REMITO_FACTURA` está en los tipos
del control diario de Stock, así que el día que el emparejamiento exista, sus
eventos entran al control sin tocar nada más.

## 8. Lo que NO entra todavía
- **`conceptoGasto`** (FLETE / SEGURO / ACARREO / OTRO). Hoy sólo FLETE se
  distingue; el resto llega como OTRO.
- **Pagos, remitos, notas de débito, anticipos y saldo.**
