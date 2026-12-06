# Publicar hechos de Compras a Contabilidad

Estado al 06/12/2026. **Sólo homologación, datos sintéticos, apagado por
omisión y con freno para que no pueda encenderse en producción.**

## Contrato: qué versión se usa, y verificada

Repositorio `GiselaCampana/don-gines-contabilidad`.

| Archivo | sha256 |
| --- | --- |
| `contratos/contrato-eventos-v1.json` | `422f4f950477130774459df66ed694baec6b0baaf1e3a89bd8c87e60559c39e3` |
| `contratos/ejemplos-v1.json` | `1575d9ea032c3e0191aeab58c063de1c836c0e356930634353025c0206bd0b7c` |
| `docs/contrato-conciliacion.md` | `a0d08b04ad9df10cac98dc328b98079e0c162793d7b4bbc7cc61aab3ef2dd023` |

**Calculados acá sobre los archivos, no tomados de palabra.** Coinciden con los
que informó la sesión de Contabilidad, y son **idénticos en `914729f` y en
`6b37257`** (el head de `homologacion` al momento de leerlo), así que los dos
commits posteriores no tocaron el contrato.

El esquema está fijado en `tests/fixtures/contabilidad-contrato-v1.json` y el
vector de firma en `tests/fixtures/contabilidad-vector-de-firma.json`. Si el
contrato cambia allá, acá no cambia solo: eso es deliberado.

## La firma, verificada contra su vector

`src/lib/services/contabilidad/sobre.ts` está **portado** del publicador de
referencia que ellos publican (`kit-integracion/publicador.ts`), que su propio
README llama «especificación ejecutable». No se reimplementó de cero: la firma
tiene que dar byte por byte lo mismo que calcula el receptor, y dos
implementaciones independientes del mismo JSON canónico es justo lo que coincide
en las pruebas y difiere con el primer acento.

`tests/unit/contabilidad-firma.test.ts` compara **el JSON canónico y la firma**
contra el `vectorDeFirma` del contrato. Compara el canónico además de la firma a
propósito: si fallara sólo la firma habría que adivinar si el problema está en el
HMAC o en la serialización.

## Cómo está armado

```
confirmDocument (una transacción)
  ├─ comprobante, renglones, movimientos, costos, agenda
  └─ encolar()  → integration_outbox            ← misma transacción
                       │
                       │  (aparte, después)
                       ▼
            enviarPendientes() → POST /api/v1/integraciones/eventos
```

**La transacción no habla con la red.** Ni indirectamente: un `fetch` adentro la
mantendría abierta mientras un servicio ajeno piensa, y una transacción abierta
esperando una red es cómo se bloquea una base.

### La bandeja

Tabla nueva `integration_outbox`, no `stock_outbox` reutilizada. Tres razones y
cada una basta: aquélla es **una fila por renglón** y acá hace falta una por
comprobante; su `eventKey` es único **global**, así que el mismo hecho no podría
tener dos destinos; y sus columnas de stock —producto, PLU, cantidad, unidad— son
obligatorias, y un pago a proveedor no tiene PLU ni kilos.

Lo que sí se reutiliza es el mecanismo, que es lo que vale: fila en la misma
transacción, clave de idempotencia sin reloj adentro, unicidad impuesta por la
base, estado e intentos a la vista.

**«Un envío por evento y destino»** es `@@unique([destino, eventKey])`. El sobre
del contrato no tiene campo `destino` —su clave nombra el sistema de origen— así
que el destino es un dato nuestro, y vive en esa columna.

El sobre se guarda **armado**. No se reconstruye al enviar: si se reconstruyera,
un reintento de la semana que viene lo armaría con los datos de la semana que
viene, la firma cambiaría y el receptor lo rechazaría con 422 por ser la misma
clave con otro contenido. El sobre es el hecho tal como fue.

### Estados

| Estado | Cuándo | Qué sigue |
| --- | --- | --- |
| `PENDIENTE` | recién encolado, o esperando el próximo intento | sale solo |
| `ENVIADO` | 200, con lo que contestó el receptor | nada |
| `REVISION` | 400, 401 o 422: rechazo definitivo | lo mira una persona |
| `AGOTADO` | se gastaron los intentos | se reencola a mano |

400 / 401 / 422 son **nuestros**, no del receptor: sobre mal armado, firma que no
valida, misma clave con otro contenido. Reintentarlos daría el mismo resultado
para siempre y taparía el problema detrás de una cola que nunca avanza.

Reencolar es manual, con permiso (`stock.sincronizar`) y motivo, y queda en la
auditoría: entre el reintento y el arreglo tiene que haber una persona mirando.
**Nada se borra nunca.**

## Configuración

Todo por variables de ambiente. Sin `CONTABILIDAD_EVENTOS_URL` no se encola ni
se envía nada y la aplicación se comporta como antes de que esto existiera.

| Variable | Para qué |
| --- | --- |
| `CONTABILIDAD_EVENTOS_URL` | base del receptor. **Ausente = apagado** |
| `CONTABILIDAD_AMBIENTE` | `desarrollo`, `pruebas` u `homologacion`. Cualquier otro valor **falla** |
| `CONTABILIDAD_SECRETO_COMPRAS` | secreto de firma, mínimo 32 caracteres |
| `CONTABILIDAD_SECRETO_STOCK` | ídem, para cuando Stock ERP publique |
| `CONTABILIDAD_CLAVE_DE_ENVIO` | clave del endpoint que dispara los envíos |
| `CONTABILIDAD_INTENTOS_MAX` | 6 por omisión |
| `CONTABILIDAD_ESPERA_BASE_MS` | 30 s |
| `CONTABILIDAD_ESPERA_MAX_MS` | 15 min |
| `CONTABILIDAD_TIEMPO_MAX_MS` | 90 s. El receptor está en un plan que lo duerme y tarda cerca de un minuto en despertar |
| `CONTABILIDAD_CUIT_COMPRADOR` | opcional. El CUIT con el que Don Ginés compra, para que Contabilidad lo contraste con su propia regla. Sin definir, el evento viaja sin él y **igual se procesa** |

Los secretos **no van al repositorio ni por chat**: los pone Gisela en el panel.

Falla fuerte, en vez de apagarse en silencio, en tres casos: ambiente de
producción, URL sin secreto, y secreto más corto que 32. El segundo importa
porque un publicador sin secreto firmaría con una cadena vacía y el receptor
contestaría 401 a todo, lo que parece un problema del receptor y no lo es.

### Disparar los envíos

`GET`/`POST /api/integrations/contabilidad-enviar` con
`Authorization: Bearer <CONTABILIDAD_CLAVE_DE_ENVIO>`. Lo llama una tarea, no
una persona. **No hace falta llamarlo para que Compras funcione**: si nadie lo
llama, los eventos esperan y Compras opera igual.

## Qué está hecho y qué falta

| Evento | Estado |
| --- | --- |
| `FACTURA_PROVEEDOR` | **hecho y probado de punta a punta** contra Contabilidad corriendo |
| `REMITO` | el mapeador ya emite `tipo: 'REMITO'` para un remito; sin probar |
| `PAGO_PROVEEDOR` | falta |
| `NOTA_CREDITO_PROVEEDOR` / `NOTA_DEBITO_PROVEEDOR` | falta |
| `COMPROBANTE_ANULADO` | falta |
| `APLICACION_ANTICIPO`, `SALDO_PROVEEDOR` | falta |
| `CONTROL_CONCILIACION` | falta |
| Eventos de Stock ERP | falta |

## Lo que sigue abierto, y no se resuelve inventando

1. **El CUIT del comprador.** El sobre lleva `metadatos.entidadCuit` y
   `contenido.buyerCuit`, y los dos van **nulos**. Compras guarda el CUIT del
   *proveedor* y ningún dato fiscal propio: `Branch` tiene código, nombre,
   dirección y teléfono. Falta saber si los tres locales facturan bajo el mismo
   CUIT o cada uno con el suyo, y de eso depende el crédito fiscal. El contrato
   no exige el campo, así que el nulo valida: deja el faltante a la vista en vez
   de esconderlo en un asiento.
2. **La recepción física mientras Stock ERP esté apagado.** Su regla
   antidúplicado manda las recepciones sólo desde `stock_receipt`; en la versión
   productiva ese módulo no corre y esa tabla no se va a poblar. Queda
   **pendiente de definir**: no se resuelve eligiendo un emisor por nuestra
   cuenta.
3. **`OTRO` como forma de pago**: pedido de Gisela, que quede en revisión del
   lado de Contabilidad y **sin cuenta por omisión**.

## Pruebas

`tests/integration/contabilidad-publicador.test.ts`, con un `fetch` de prueba:
nada sale a la red y no hay un solo dato real.

- **El hito**: confirmar una factura deja el evento, con la clave
  `compras:doc:<id>:0`, y sale firmado y **válido contra el esquema del
  contrato**.
- El contenido es el de la factura, importe por importe. Los importes viajan
  como **cadena**: como número de punto flotante, 2196120.52 puede llegar como
  2196120.5200000001 y el asiento no cierra por un centavo que nadie puso.
- Las cinco que pidió Contabilidad: Contabilidad caída y la factura se guarda
  igual; recuperación y envío posterior (incluido que la espera se respete);
  agotamiento y reencolado manual con permiso, motivo y auditoría; reenvío con
  la misma clave y el mismo sobre; y un 422 que queda en revisión **sin frenar
  la cola del resto**.
- Apagado: no encola nada, y **no se puede encender en producción**.

`tests/ayudas/contrato-contabilidad.ts` verifica el sobre contra el esquema. No
es un validador de JSON Schema completo: cubre las palabras que el contrato usa
y **falla ruidosamente ante cualquier otra**, porque ignorar en silencio una
palabra desconocida es lo que convierte un verificador en un sello de goma.
Verificado rompiéndolo: detecta campo exigido ausente, tipo equivocado, valor
fuera de un enum, metadato ausente, fecha con otro formato y tipo de evento
fuera del catálogo; y acepta sin problemas el sobre del vector de ellos.

## Prueba de punta a punta REAL, con las dos aplicaciones corriendo

Hecha el 06/12/2026. Compras `9b591ef` → Contabilidad `6b37257`, dos procesos,
HTTP real, secretos efímeros generados en el momento, base propia de cada una.
Factura sintética de $121.000 **guardada por el operador sin programar el pago**
(`dueDate` y `plannedPaymentMethod` nulos, estado `PENDIENTE_DE_PROGRAMACION`).

| Caso | Compras | Contabilidad | Asiento |
| --- | --- | --- | --- |
| A — `buyerCuit` **nulo** | ENVIADO · PROCESADO | PROCESADO | `AS-000001` **BORRADOR**, sin observaciones |
| B1 — CUIT que coincide | ENVIADO · PROCESADO | PROCESADO | `AS-000002` **BORRADOR**, sin observaciones |
| B2 — CUIT que **no** coincide | ENVIADO · PROCESADO | PROCESADO | `AS-000003` **PENDIENTE_REVISION**, con la observación |
| C — sucursal sin entidad | ENVIADO · **EN_REVISION** | EN_REVISION | **ninguno** |
| Reenvío de la misma clave | ENVIADO · **DUPLICADO** | 1 registro | **1 solo asiento** |

Total: 5 eventos recibidos, 4 procesados, 1 en revisión, **4 asientos**. El
evento reenviado tiene exactamente 1 registro y 1 asiento.

El asiento del caso A, tal como lo ve Administración:

```
AS-000001 · BORRADOR · 2026-12-01 · Compra: factura A 0099-00000001
  1.1.4.02  MERCADERIA_EN_TRANSITO  debe 100000.00   «facturado sin recibir»
  1.1.3.02  IVA_CREDITO_FISCAL      debe  21000.00
  2.1.1.01  PROVEEDORES            haber 121000.00
  totales: 121000.00 = 121000.00
```

«Mercadería en tránsito» y no inventario porque **no llegó ninguna recepción**:
Stock ERP está apagado. Su motor lo modela bien solo.

### El hallazgo que cambia la pregunta del CUIT

**Contabilidad no necesita que Compras le mande el CUIT del comprador.**
Resuelve la entidad con sus propias reglas, por **sucursal y fecha**
(`AsignacionSucursal`), y el CUIT que informa el origen lo usa de **contraste**:
si no coincide con su regla, deja el asiento en `PENDIENTE_REVISION` con la
observación textual, en vez de rechazarlo.

Entonces lo que importa que Compras mande bien es la **sucursal**, no el CUIT. La
respuesta a «¿los tres locales facturan con el mismo CUIT?» sigue haciendo
falta, pero va en la tabla de Contabilidad, **no en un campo nuevo de Compras**.
En el sembrado sintético de ellos: devoto y pueyrredón → entidad A, san martín →
entidad B.

Informarlo igual cuando se sepa vale la pena, y para eso está
`CONTABILIDAD_CUIT_COMPRADOR`: es lo que hace que una sucursal mal asignada del
otro lado se note (caso B2) en vez de pasar inadvertida.

### Desajustes a resolver

1. **Compras marca `ENVIADO` aunque Contabilidad lo deje `EN_REVISION`** (caso
   C). Es correcto según el contrato —el origen entregó, el receptor decide— y
   es lo que hace el publicador de referencia. Pero quien mire sólo el estado en
   Compras va a creer que está todo bien. La `respuesta` guarda `EN_REVISION`,
   así que **hay que mostrarla donde se mire la bandeja**, no sólo el estado.
2. **No hay pantalla de la bandeja en Compras.** Hoy se ve por base o por el
   endpoint de envío. Administración necesita una lista con estado, respuesta,
   último error y el botón de reenviar.
3. **`origenSistema` y `origenTipo` llegan vacíos** en el detalle que devuelve
   `GET /api/asientos/:id` de Contabilidad, aunque en su tabla están cargados.
   Parece cosa de su serializador, no del contrato ni del mapeo. Avisado.

## Lo que todavía no se hizo, y por qué

**Coordinar directamente con esa sesión no se puede desde acá**: el transporte
rechaza la entrega («this cloud session's credential is accepted only for its
own work»). La coordinación pasa por Gisela.
