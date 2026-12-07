# Conectar Compras con Contabilidad, en homologación

Todo lo de acá es **sólo homologación, con datos sintéticos**. Producción no se
toca: usa otro servicio, otra base, otros secretos y otro archivo de Render.

- **Rama:** `homologacion-contabilidad`
- **Receptor:** `https://contabilidad-don-gines-homologacion.onrender.com`
- **Contrato:** `contabilidad.compras` v1, sha256 `422f4f95…c39e3` — **sin cambios**

> **Falta una pieza del lado de Contabilidad.** Ver el punto 0: el servicio está
> vivo, pero **todavía no expone la ruta que recibe los eventos**. Todo lo que
> sigue está listo y probado; el circuito no cierra hasta que exista esa ruta.

## 0. Qué se midió contra el receptor

Probado el 2026-12-07 contra `https://contabilidad-don-gines-homologacion.onrender.com`:

| Pedido | Respuesta |
| --- | --- |
| `GET /api/salud` | `200` — `{"estado":"OK","ambiente":"homologacion","version":"7f8f57f"}` |
| `GET /api/integraciones/eventos` | `401 NO_AUTENTICADO` — «Sesión inexistente o vencida» |
| `GET /api/integraciones/conciliacion` | `401 NO_AUTENTICADO` |
| `GET /api/integraciones/catalogo` | `401 NO_AUTENTICADO` |
| `POST /api/integraciones/eventos` | **`404` — «Ruta inexistente»** |

El servicio es el correcto —se identifica como `homologacion`— y su consola de
integraciones existe: lista eventos, conciliación, catálogo y rechazados. Pero
esas rutas son **de lectura y con sesión de usuario**. Un publicador
servidor-a-servidor no tiene sesión: firma con HMAC-SHA256 y no usa cookies.

Se probaron además, con cuerpo vacío, nueve rutas plausibles de ingreso
(`…/ingresar`, `…/recibir`, `…/entrada`, `…/publicar`, `…/lotes`,
`…/eventos/lote`, `…/compras`, `…/webhook`, `/api/integraciones`). **Las nueve
contestaron `404`.**

Conclusión, sin adornos: **no hay dónde publicar todavía.** No invento una ruta
ni la dejo escrita como si existiera. Lo que Contabilidad tiene que definir son
tres cosas:

1. La **ruta** que recibe el sobre (`POST`), para ponerla en `CONTABILIDAD_EVENTOS_URL`.
2. El **encabezado de la firma** HMAC-SHA256 y cómo espera el prefijo.
3. Si acepta **un sobre por pedido o un lote**.

Con esas tres, la conexión es cargar una variable y desplegar: del lado de
Compras no queda código por escribir.

## 1. El servicio

`deploy/homologacion.render.yaml` levanta dos recursos y ninguno más:
`compras-homologacion` y su base `compras-homologacion-db`. En Render:

1. **New → Blueprint**, este repositorio, rama `homologacion-contabilidad`.
2. En «Blueprint file» elegir **`compras-don-gines/deploy/homologacion.render.yaml`**.
3. Antes de sincronizar, **mirar la lista de recursos**: tienen que ser
   exactamente dos, `compras-homologacion` y `compras-homologacion-db`. Si
   aparece `compras-don-gines`, está leyendo el archivo de producción: borrar
   el Blueprint **sin sincronizar**.
4. Render pide los cuatro valores marcados `sync: false`: los tres secretos y
   `CONTABILIDAD_EVENTOS_URL`. Ver el punto 3. **La URL se deja vacía** hasta
   que Contabilidad defina la ruta (punto 0); con ella vacía el servicio
   arranca y funciona igual, sólo que sin publicar.

Todo lo de este Blueprint es plan **free**: no contrata nada pago.

## 2. Requisitos de base de datos

| | |
| --- | --- |
| Motor | PostgreSQL 16 |
| Nombre | `compras_homologacion_test` — **tiene que contener «test», «e2e» o «demo»** |
| Quién la crea | el propio Blueprint, como recurso nuevo |
| Extensiones | ninguna obligatoria para Compras |
| Migraciones | `npx prisma migrate deploy`, en el `startCommand` |
| Datos | los sintéticos de `tests/e2e/sembrar.ts`, en cada arranque |

El nombre no es cosmético: el sembrador tiene una guarda que **se niega a
escribir una sola fila** si la base no se llama así. Es lo que impide que un
`DATABASE_URL` mal copiado vacíe la base equivocada.

La base de producción está en Supabase y se carga a mano en el panel de
`compras-don-gines`. Este Blueprint **no la nombra** y no puede tocarla.

## 3. Variables de entorno

Las que fija el Blueprint:

| Variable | Valor | Por qué |
| --- | --- | --- |
| `CONTABILIDAD_EVENTOS_URL` | **pendiente** — el origen más la ruta que Contabilidad defina (ver punto 0) | sin ella el publicador queda apagado y Compras funciona igual |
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
2. Cargar los tres secretos, dejar `CONTABILIDAD_EVENTOS_URL` **vacía** por
   ahora, y **Manual Deploy → Clear build cache & deploy**, para que el
   servicio arranque con ellos.
2b. Cuando Contabilidad informe la ruta (punto 0): cargarla completa en
   `CONTABILIDAD_EVENTOS_URL` y volver a desplegar. Recién ahí se enciende el
   publicador. Es el único cambio que falta del lado de Compras.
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
