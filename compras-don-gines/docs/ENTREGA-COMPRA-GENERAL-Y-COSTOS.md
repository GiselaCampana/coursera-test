# Entrega acotada: compra general y publicación de costos

**Rama:** `entrega-compra-general-costos` · **Base:** `72838f1`, lo que Render sirve hoy
**Fecha:** 12/12/2026

Entrega acotada a dos cosas: **compra general** y **publicación de costos hacia Ventas y
Caja**, para las tres sucursales. La activación de Stock ERP y la recepción
multi-depósito quedan para el pase siguiente. **El envío real está apagado.**

---

## 1. La referencia del plan, corregida

Lo que decía el plan anterior estaba mal y así quedó corregido:

| | Decía | Es |
|---|---|---|
| Productivo | `2ea95d0` | **`72838f1`** — «Permitir carga manual de compras con artículos por proveedor» |

Medido:

- `72838f1` es `2ea95d0` **más un commit**, y ese commit **no trae ninguna migración**:
  toca sólo `nueva-compra/` y `tests/e2e/carga.spec.ts`.
- `git merge-base 72838f1 candidata-movil` da `2ea95d0`: o sea que la línea de la
  candidata **no contiene lo que está en producción**. Son 1 commit de ellos contra 94
  nuestros, y los cinco archivos que toca ese commit son los mismos cinco que toca la
  carga móvil de la candidata. Es el mismo trabajo hecho dos veces por caminos
  distintos, y converger va a exigir resolverlo a mano.
- Esta entrega sale **de `72838f1`**, no de la candidata, justamente para no arrastrar
  Stock ERP ni la carga móvil de la otra línea.

---

## 2. El contrato real, leído del código de Ventas

`PublicacionCostoV1`, en `apps/server/src/integraciones/contratos.ts`:

```ts
PublicacionCostoV1 = z.object({
  plu: z.number().int().min(1).max(99999),
  version: z.number().int().min(1),
  costo: z.string().regex(/^\d{1,14}(\.\d{1,4})?$/),
  marcaje_previsto: z.string().regex(/^\d{1,4}(\.\d{1,4})?$/).nullable(),
  vigente_desde: z.string(),
}).strict();
```

Lo que eso impone, y que el envío que había propuesto **no cumplía**:

| Regla de Ventas | Lo que teníamos | Lo que se hizo |
|---|---|---|
| `clave` es un UUID (`/^[0-9a-f-]{36}$/i`, columna `@db.Uuid`) | `compras:costo:<id>:1` | UUID v5 determinista de (artículo, versión) |
| Contenido `.strict()`, cinco claves | Un evento por factura con `renglones[]` | **Un evento por PLU**, con las cinco claves exactas |
| `plu` entero 1–99999 | El código interno, texto | Se convierte; lo que no es numérico queda pendiente |
| Sobre de ocho campos, sin `metadatos` | Nuestro sobre con `metadatos` | Sobre propio para Ventas, con sus ocho campos |
| Un costo por PLU y **versión** | No había versión | Versión por artículo, asignada en Compras |
| `emitidoEn` ≥ punto de corte de la conexión | Sellado al encolar | **Se vuelve a sellar al enviar** (ver §4) |

Y lo que dice el propio servicio de Ventas sobre sí mismo:

> «Hoy solo la envía el simulador de Compras: **no hay ruta pública ni conexión real**.»

Verificado: el único que llama a `compras.recibir` es `SimuladorCompras`; las rutas
expuestas son de lectura (`GET /api/v1/compras/publicaciones`, `GET
/api/v1/compras/costos/:plu`) y la de simulación, que sólo existe en desarrollo y
pruebas. **No hay a dónde enviar todavía.** Por eso el envío queda apagado, además de
porque así se pidió.

---

## 3. El costo que se publica es el comercial, y el neto va guardado

**La definición funcional, que es la que manda.** El costo comercial —el que mira un
propietario en la ficha para decidir un precio— es el **neto después de bonificaciones,
más el IVA, más las percepciones atribuibles**. En el ejemplo probado, una factura de
$9.200/kg al 21 %: la ficha muestra **$11.132/kg**. Es `DocumentItem.unitCost`, el costo
que el dominio de costeo ya arma con la política vigente, y es el que viaja en
`contenido.costo`. El mismo criterio rige para una factura nueva y para la carga inicial
de costos históricos: ahí el número sale de `CostHistory.unitCost`, que es el costo
comercial de aquella compra.

**Y el mismo campo tiene otro uso.** `costo` es también lo que Ventas congela en cada
renglón vendido (`costosVigentes` → `congelarRenglones`) y con lo que calcula

> «Ganancia bruta comercial = venta **neta** − costo de lo vendido»

Contra una venta neta, el término correcto de esa resta no es el costo comercial: el
margen saldría más chico del que es. Son **dos usos distintos del mismo número**, y el
contrato tiene un solo campo, `.strict()`, que no admite uno más.

**Lo que se hizo mientras tanto.** Esta aplicación calcula y guarda los dos valores en
`ventas_cost_publications` —`costo` (comercial) y `costoNeto`—, publica el comercial, que
es el que pidió la ficha de propietarios, y **el envío queda apagado hasta que Ventas
pueda recibir los dos por separado**. El día que el contrato los admita, el dato ya está.

### Lo que hay que acordar con Ventas antes de activar el envío

1. **Separar los dos valores.** La forma más chica es que `compras.catalogo` v1 admita un
   `costo_neto` nullable junto a `costo` —el esquema es `.strict()`, así que hoy lo
   rechaza—, o una v2 con los dos. Compras ya los manda a los dos en cuanto haya dónde.
2. **Qué usa cada cosa de su lado**: la ficha del artículo y el informe de decisiones
   tienen que leer el comercial; `congelarRenglones` y la ganancia bruta, el neto. Si no
   se separan, hay que elegir cuál de los dos queda mal, y eso no lo decide Compras.
3. **Las percepciones**, que no son recuperables como el IVA: confirmar que van dentro
   del comercial —hoy van, porque así las trata el costeo de Compras— y que no tienen que
   entrar también en el neto.
4. **El marcaje previsto** sigue viajando `null`: el contrato lo admite y no está
   acordado si es factor (1.45) o porcentaje (45.00). Inventarlo sería publicar un margen
   que nadie eligió.

Mientras tanto, lo que la ficha de propietarios muestra es el costo comercial, que es lo
pedido, y el margen de Ventas quedaría calculado con ese mismo número: **ése es
exactamente el motivo por el que el envío no se enciende todavía**.

## 4. Unidad, vigencia y reintentos

**Unidad.** El contrato del costo **no lleva unidad**: el costo se interpreta en la
unidad que el artículo tiene en el catálogo de Ventas. Acá se publica sólo cuando la
unidad de la factura coincide con la del artículo; si difieren, queda pendiente con su
motivo y no se convierte nada.

Y un acuerdo pendiente, dicho sin vueltas: `Product.purchaseUnit` es una columna de
procedencia mezclada —la escriben la sincronización del catálogo, el formulario de
precios y el backfill, con `?? 'KG'` por omisión—, así que **no se puede afirmar que sea
la unidad del catálogo de Ventas**. Antes de encender el envío hay que confirmar la
unidad por PLU contra ese catálogo. (La columna `catalogUnit`, que sí dice «esto es lo
que informa el catálogo», existe sólo en la línea de Stock ERP, no en producción.)

**Vigencia.** `vigente_desde` es la **fecha de emisión de la factura** para una compra, y
la fecha del costo histórico para la carga inicial. Ventas guarda todas las versiones y
las hace regir por su vigencia, incluso si llegan fuera de orden.

**El punto de corte, que es la trampa.** Ventas rechaza con `ANTERIOR_AL_PUNTO_DE_CORTE`
todo sobre cuyo `emitidoEn` sea anterior al punto de corte de la conexión, y ese punto
**no se puede modificar**: lo impide un disparador en su base («El punto de corte y la
activación de una conexión no se modifican»). Lo comprobé intentando correrlo hacia
atrás en su base de pruebas.

Consecuencias, las dos prácticas:

- `emitidoEn` se **vuelve a sellar al enviar**, no al encolar. La `clave` —que es la
  identidad del evento para la idempotencia— no cambia nunca, y la firma se calcula
  sobre lo que se manda, así que resellar y firmar son el mismo acto.
- En la activación, **el punto de corte se fija primero** y recién después se enciende el
  envío. Al revés, todo lo ya encolado nace irrecibible.

**Reintentos.** Cada respuesta decide, y está probado caso por caso:

| Respuesta de Ventas | Qué hacemos |
|---|---|
| `APLICADA`, `YA_RECIBIDA` | Enviado. Las dos son el final feliz de un envío idempotente. |
| `EN_REVISION` (PLU inexistente), `IGNORADA_VERSION_ANTERIOR` | A revisión: llegó, reintentarlo no cambia nada. |
| `RECHAZADA` con `SIN_CONEXION_ACTIVA` | Reintentar: es lo único transitorio. |
| `RECHAZADA` con firma, contrato, ambiente, identificador o punto de corte | A revisión: son errores nuestros, se arreglan, no se reintentan. |

---

## 5. Probado contra el receptor real de Ventas

No contra una maqueta: contra su base de pruebas, su esquema de integración y su
`ServicioCompras.recibir`, con los sobres **tal como los deja esta aplicación en su
bandeja**.

1. Una **factura nueva** (compra general, 10 kg a $9.200 + 21 %, PLU 9701).
2. Una **carga inicial** de un costo histórico del 15/03/2026 (PLU 9702).

Resultado, de la corrida:

```
COMPRA         → { resultado: "APLICADA" }     reenvío → { resultado: "YA_RECIBIDA" }
CARGA_INICIAL  → { resultado: "APLICADA" }     reenvío → { resultado: "YA_RECIBIDA" }
```

Y la **ficha del artículo como la ve una propietaria** (`GET /api/v1/compras/costos/:plu`,
capacidad `COSTOS_CONSULTAR`):

```json
{ "plu": 9701, "descripcion": "LONGANIZA CORTA (PRUEBA)", "familiaComercial": "Fiambres (PRUEBA)",
  "costos": [ { "version": 1, "costo": "11132.0000", "marcajePrevisto": null,
                "vigenteDesde": "2026-12-12T00:00:00.000Z" } ] }

{ "plu": 9702, "descripcion": "QUESO SARDO (PRUEBA)", "familiaComercial": "Fiambres (PRUEBA)",
  "costos": [ { "version": 1, "costo": "8470.0000", "marcajePrevisto": null,
                "vigenteDesde": "2026-03-15T12:00:00.000Z" } ] }
```

**$11.132/kg**, que es el costo comercial pedido. El neto de ese mismo renglón
—$9.200/kg— quedó guardado en Compras, sin publicar, esperando que el contrato pueda
llevar los dos.

Ventas **no tiene todavía una pantalla** para esta ficha: hoy es ese endpoint y su
capacidad. La imagen que acompaña la entrega es el contenido de esa respuesta, no una
captura de su aplicación.

La prueba que lo hizo fue **temporal y no quedó en el repositorio de Ventas**: ese
repositorio quedó sin cambios.

### La reapertura de la factura de Ezra

El CI `48993153762` falló en `carga-manual.spec.ts`: al reabrir la factura de Ezra con
«Completar o corregir a mano», la pantalla no mostraba «Revisar los datos». **Era el
flujo, no la expectativa de la prueba.**

`cargaManual` se decidía con `estado === 'BORRADOR' && paginas.length === 0`. La factura
de Ezra se siembra en borrador, con sus seis renglones leídos y **sin imágenes
guardadas**, así que caía del lado de «carga manual»: título «Carga manual» y la lista de
artículos del proveedor por delante, como si hubiera que cargarla desde cero. Lo mismo le
pasaría a cualquier borrador al que alguien le borrara las fotos.

Una carga manual es un comprobante que no tiene **nada**: ni imágenes ni renglones. Con
los renglones en la condición, la factura de Ezra abre otra vez en la revisión, con sus
seis renglones y sus clasificaciones. La prueba quedó **sin tocar**: lo que cambió es lo
que estaba mal.

### Las pruebas de esta rama

| Qué | Resultado |
|---|---|
| `npx tsc --noEmit` | limpio |
| `npx vitest run` (suite completa) | **1753 pruebas, 0 fallas**, 6 omitidas |
| Playwright, carga manual y carga móvil, iPhone y escritorio | **28 pasan, 0 fallan** |
| Receptor real de Ventas | 2 sobres `APLICADA`, 2 reenvíos `YA_RECIBIDA`, 2 fichas leídas |

## 6. El listado exacto de cambios

### Archivos nuevos

| Archivo | Qué |
|---|---|
| `src/lib/services/ventas/contrato.ts` | El contrato real: sobre de ocho campos, canónico, firma, UUID v5 determinista, resello de salida y la decisión por cada respuesta. |
| `src/lib/services/ventas/costos.ts` | Un costo por PLU y versión: anotación al confirmar, vista previa y anotación de la carga inicial, y la bandeja. |
| `prisma/migrations/20261212200000_compra_general_y_costos_a_ventas/` | La migración. |
| `tests/unit/contrato-de-ventas.test.ts` | 9 casos: UUID, canónico, firma, resello, PLU e importe. |
| `tests/integration/costos-a-ventas.test.ts` | 16 casos: el sobre exacto, las versiones, lo que queda pendiente, la carga inicial, la compra general y la bandeja. |
| `docs/ENTREGA-COMPRA-GENERAL-Y-COSTOS.md` | Este documento. |

### Archivos modificados

| Archivo | Qué |
|---|---|
| `prisma/schema.prisma` | `Document.purchaseMode`; enums `PurchaseMode`, `VentasPublicationStatus`, `VentasCostOrigin`; modelo `VentasCostPublication`. |
| `src/lib/services/documents.ts` | `purchaseMode` en la confirmación, y la anotación del costo dentro de la misma transacción. |
| `src/app/(app)/nueva-compra/PasoRevision.tsx` | El selector «Destino de la compra» y su envío, y la condición de carga manual (ver §5). |
| `src/app/(app)/nueva-compra/tipos.ts` | `modalidadCompra` en el comprobante. |
| `src/app/api/comprobantes/[id]/route.ts` | Devuelve `modalidadCompra` para retomar un borrador. |

### La migración

`20261212200000_compra_general_y_costos_a_ventas`:

- `CREATE TYPE "PurchaseMode"`, `"VentasPublicationStatus"`, `"VentasCostOrigin"`.
- `ALTER TABLE "documents" ADD COLUMN "purchaseMode"` NOT NULL con valor por omisión
  `ENTREGA_DIRECTA`: ninguna fila existente cambia de comportamiento.
- `CREATE TABLE "ventas_cost_publications"` con su único `(productId, version)`, su único
  `publicacionId`, dos índices y dos claves foráneas.
- `ADD COLUMN "costoNeto"` en esa tabla: el costo sin impuestos al lado del comercial, que
  no viaja hasta que el contrato pueda llevar los dos.

Nada se reescribe y nada se borra. Con ella, la rama tiene **22** migraciones (las 21 de
producción más ésta).

**Para revertir**: borrar la tabla, los tres tipos y la columna, en ese orden. El código
viejo corre sobre la base migrada sin tocar nada.

---

## 7. Plan de activación

1. **CI en verde** sobre `entrega-compra-general-costos`.
2. **Desplegar con el envío apagado.** No hace falta ninguna variable nueva: la anotación
   está encendida y escribe en `ventas_cost_publications` lo que se enviaría. Nada sale a
   la red.
3. **Mirar la bandeja y la vista previa de la carga inicial**, que es lo que pediste
   revisar antes de mandar nada: cada fila dice el costo comercial, el neto cuando se
   puede establecer, la fecha, el comprobante y, si no se puede publicar, el motivo.
4. **Acordar con Ventas** las cuatro cosas de §3 —empezando por separar el costo
   comercial del neto— y la unidad por PLU de §4. Sin eso el envío no se enciende.
5. **Fijar el punto de corte** de la conexión en Ventas, antes de encender nada.
6. **Encender el envío**: `VENTAS_EVENTOS_URL`, `VENTAS_AMBIENTE`,
   `VENTAS_SECRETO_COMPRAS` y `VENTAS_CONTRATO_VERIFICADO=1` — y la ruta pública del lado
   de Ventas, que hoy no existe.

Para apagar la anotación: `VENTAS_PUBLICACION_COSTOS=0`.

---

## 8. Lo que queda para el pase siguiente

- **Activación de Stock ERP y recepción multi-depósito**, como pediste.
- **La ruta pública de Ventas** y su conexión real: sin eso no hay envío posible.
- **El marcaje previsto**, cuando esté acordado si es factor o porcentaje.
- **Converger las dos líneas**: producción tiene un commit de carga móvil que la
  candidata no tiene, y la candidata tiene otro que hace lo mismo. Eso se resuelve a mano
  y conviene hacerlo antes de que crezca.
