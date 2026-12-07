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
sirve: el proceso no está. Hay dos opciones sin contratar nada:

- **GitHub Actions** con `schedule` — no agrega proveedor ni costo. La clave va
  como secreto del repositorio.
- **`pg_cron` + `pg_net` en Supabase**, si se usa un proyecto Supabase, con la
  clave en Vault.

El Cron Job de Render es **pago**: queda descartado salvo decisión expresa.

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

En `contenido.paymentSchedule` del evento `FACTURA_PROVEEDOR` viajan ahora dos
campos más:

| Campo | Qué es |
| --- | --- |
| `dueDate` | el vencimiento, `AAAA-MM-DD`, o **`null`** |
| `dueDateProvisional` | `true` si la fecha la dedujo el sistema de la condición del proveedor en vez de leerla del papel |

Son dos datos distintos y por eso viajan los dos: una fecha deducida presentada
como leída convertiría una estimación nuestra en un vencimiento suyo.

Cuando la factura se guardó **sin programar el pago**, `dueDate` va `null` y no
una fecha inventada. Del otro lado se muestra «sin vencimiento informado».

El contrato v1 es abierto —no tiene `additionalProperties: false`— así que
agregarlos **no lo cambia ni mueve su hash**.

## 7. Lo que NO entra todavía

- **El publicador de Stock ERP.** No existe. La rama de Stock ERP (`49e1dba`)
  está 54 commits divergente de la línea de Compras, así que no es un merge:
  es trabajo aparte, y va después de que este circuito funcione.
- **`conceptoGasto`** (FLETE / SEGURO / ACARREO / OTRO). Hoy sólo FLETE se
  distingue; el resto llega como OTRO.
- **Pagos, remitos, notas de débito, anticipos y saldo.**
