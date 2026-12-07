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

**2. `contenido.paymentSchedule` de `FACTURA_PROVEEDOR` trae dos campos más:**

| Campo | Qué es |
| --- | --- |
| `dueDate` | el vencimiento, `AAAA-MM-DD`, o **`null`** |
| `dueDateProvisional` | `true` si la fecha la dedujo el sistema de la condición del proveedor en vez de leerla del papel |

Son dos datos distintos y por eso viajan los dos: una fecha deducida presentada
como leída convertiría una estimación nuestra en un vencimiento suyo. Cuando la
factura se guardó sin programar el pago, `dueDate` va `null` y no una fecha
inventada.

El contrato v1 es abierto —no tiene `additionalProperties: false`— así que
agregarlos **no lo cambia ni mueve su hash**.

## Lo que NO va a llegar todavía

- **Stock ERP.** El publicador no existe. Su rama (`49e1dba`) está 54 commits
  divergente de la línea de Compras: no es un merge, es trabajo aparte, y va
  después de que este circuito funcione.
- `conceptoGasto` más allá de FLETE; el resto llega como OTRO.
- Remitos, notas de débito, anticipos y saldo.
