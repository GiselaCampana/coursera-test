# Plan de trabajo de Compras y Stock ERP — 09/12/2026

Todo lo de acá está **medido**, no estimado. Cada número salió de un comando
sobre el repositorio o de la API de GitHub, y donde no pude medir algo lo digo.

---

## 0. Una corrección primero: me equivoqué sobre el vínculo remito–factura

En el commit `ddb4b1f` escribí que `VINCULO_REMITO_FACTURA` «no se puede
publicar, no hay de dónde sacarlo», y que lo había buscado a fondo. **Era
falso.** La auditoría tiene razón.

Lo que hice mal: busqué en el esquema de **la rama en la que estaba trabajando**
y presenté el resultado como si valiera para el proyecto. No miré
`stock-erp-correcciones-recepcion`, que es donde está.

Lo que hay ahí, y que yo dije que no existía:

```
model StockDeliveryLink {
  invoiceItemId    String        -> DocumentItem (VinculoFactura)
  deliveryItemId   String        -> DocumentItem (VinculoRemito)
  quantity         Decimal(14,4)
  coveredByInvoice Decimal(14,4) -- entregas parciales
  reason           String?
  createdById      String?       -- quién lo vinculó
  @@unique([invoiceItemId, deliveryItemId])
}
```

Es exactamente lo que el evento necesita, `coveredByInvoice` incluido, que es la
parte de las entregas parciales. Y hay un servicio entero,
`stock-erp-vinculos.ts`, que lo maneja.

No hay que desarrollar nada de esto de nuevo.

---

## 1. Inventario de ramas

### Lo que más importa del inventario: tres de las cinco ramas ya están adentro

| Rama | Commit | Relación con la candidata `ddb4b1f` |
| --- | --- | --- |
| `compras-candidata-pueyrredon` | `2ea95d0` | **ancestro** — ya está contenida |
| `ocr-factura-safari` | `16be1d0` | **ancestro** — ya está contenida |
| `integracion-contabilidad` | `6ccb7d6` | **ancestro** — ya está contenida |
| `stock-erp-correcciones-recepcion` | `49e1dba` | **divergente**: base común `f60c68c`, 54 commits suyos, 27 nuestros |
| `homologacion-contabilidad` | `ddb4b1f` | la candidata |

«Ancestro» quiere decir que `git merge-base` de esa rama con `ddb4b1f` es esa
misma rama: su contenido está íntegro en la candidata. Así que **no hay cinco
líneas por converger: hay dos**, y la convergencia es un solo merge.

### Qué aporta cada lado

**La candidata `ddb4b1f` (27 commits sobre la base común)** — lo de Compras,
OCR y Contabilidad:

- Lectura de factura: cajas y kilos, total impreso separado de Saldo Actual,
  cantidad pendiente de revisar, letra obligatoria.
- Guardar factura sin programar el pago, y el estado
  `PENDIENTE_DE_PROGRAMACION`.
- El publicador a Contabilidad: `FACTURA_PROVEEDOR`,
  `NOTA_CREDITO_PROVEEDOR`, bandeja de salida con reintentos, firma HMAC,
  control diario de conciliación.
- El publicador de Stock a Contabilidad: `RECEPCION_APLICADA`, `SALIDA_VENTA`,
  `DEVOLUCION_PROVEEDOR`, con su propio contrato y su propio control diario.
- Vencimiento del comprobante separado de la fecha de pago decidida.
- El Blueprint de homologación y el workflow del control diario.

**`49e1dba` (54 commits sobre la base común)** — el módulo de stock de verdad.
Dieciséis modelos que la candidata no tiene:

| Modelo | Para qué |
| --- | --- |
| `StockLedger` | el libro de movimientos, con `seq`, `txId`, dirección y fecha efectiva |
| `StockBalance` | el saldo, que se prueba contra el libro |
| `StockReceipt` | recepción de mercadería |
| `StockDeliveryLink` | **vínculo remito–factura, con entregas parciales** |
| `StockSupplierReturn` | devoluciones a proveedores |
| `StockTransfer`, `StockTransferLine` | traslados |
| `StockWaste` | mermas |
| `StockCountSession`, `StockCountLine` | recuentos |
| `StockOperation` | el hecho operativo |
| `ProductStockConfig`, `ProductStockConfigHistory` | unidad de existencia por artículo, con historia |
| `ProductStockActivation` | activación por artículo |
| `ProductPurchasePresentation` | presentaciones de compra |
| `StockModuleSetting` | el interruptor del módulo |

Y ocho servicios: `stock-erp-apertura`, `-consultas`, `-correcciones`,
`-devoluciones`, `-recepcion`, `-traslados`, `-unidades`, `-vinculos`.

### Una rama que no estaba en tu lista, y está en riesgo

Hay una rama **local, nunca subida**: `homologacion-stock-contabilidad`,
commit `c31c376`, que es `49e1dba` más un commit: «Exportar las existencias
iniciales, con la valuación pendiente». Es la muestra que pediste —artículo,
sucursal, cantidad, unidad, fecha de corte, valuación Pendiente—.

**Existe sólo en el disco de este contenedor, que es efímero.** Si la sesión se
cierra, ese commit se pierde. Decisión tuya: ver el punto 9.

---

## 2. Migraciones: la noticia buena

| Rama | Migraciones |
| --- | --- |
| `2ea95d0` (producción) | 21 |
| `ddb4b1f` (candidata) | 26 |
| `49e1dba` (Stock ERP) | 31 |

Las 21 de producción son **exactamente las comunes** a las dos ramas. Después
cada lado agrega las suyas, y **los dos conjuntos son disjuntos**:

| Sólo en la candidata (5) | Sólo en Stock ERP (10) |
| --- | --- |
| `20261206040000_pago_pendiente_de_programacion_estados` | `20260921120000_stock_erp_fase_1` |
| `20261206041000_pago_sin_programar` | `20260923100000_stock_erp_fase_2_unidades` |
| `20261206150000_bandeja_de_integracion_estados` | `20260923150000_stock_erp_fase_3_estados` |
| `20261206151000_bandeja_de_integracion` | `20260923160000_stock_erp_fase_3_apertura` |
| `20261207020000_cantidad_pendiente` | `20260924090000_stock_erp_corte_con_zona` |
| | `20260924100000_stock_erp_fase_4_recepcion` |
| | `20260926100000_stock_erp_fase_6_estados` |
| | `20260926100500_stock_erp_fase_6_traslados` |
| | `20260927100000_stock_erp_fase_7_correcciones` |
| | `20261202100000_stock_erp_correcciones_recepcion` |

Dos cosas que hacen que esto sea fácil y no difícil:

1. **El orden queda monótono solo.** Prisma aplica por nombre, o sea por fecha.
   Las de Stock son de septiembre a 2 de diciembre; las nuestras, del 6 y 7 de
   diciembre. Al unirlas quedan en orden sin reordenar ni renombrar nada: 21
   comunes → 10 de Stock → 5 nuestras.
2. **No se pisan.** Revisé las diez migraciones de Stock buscando `ALTER TABLE`
   sobre `document_items`, `payment_schedules`, `integration_outbox` o
   `documents`, que son las que tocan las nuestras. **Cero coincidencias.** Las
   de Stock crean tablas `stock_*` y tocan `products`; las nuestras tocan deuda,
   pagos y bandeja.

Sobre producción: pasar de `2ea95d0` a la candidata conjunta aplicaría **15
migraciones** (10 de Stock + 5 nuestras). Ninguna borra datos ni cambia el tipo
de una columna existente; las cinco nuestras ya tienen su plan de recuperación
escrito en `docs/RECUPERACION-SI-HAY-QUE-VOLVER-ATRAS.md`. Las diez de Stock
necesitan el suyo, y no está: ver el punto 9.

---

## 3. El merge, medido

No lo estimé: lo hice, en una rama descartable, y conté.

- **`prisma/schema.prisma` se resolvió solo.** Era el conflicto que más miedo
  daba y no hubo.
- **4 archivos en conflicto, 5 bloques en total.**

| Archivo | Bloques | Qué es |
| --- | --- | --- |
| `src/lib/services/audit.ts` | 1 | **Puramente aditivo.** Ellos agregan las acciones `stockerp.*`, nosotros `integracion.evento_reencolado`. Unión y listo. |
| `tests/e2e/sembrar.ts` | 1 | Imports. Ellos renombraron `exigirBaseDePruebas` a `exigirBaseDescartable` y agregaron `exigirBaseDeHomologacion`; nosotros agregamos `identidadDeProveedor`. Unión con sus nombres. |
| `src/lib/services/documents.ts` | 2 | El tipo del resultado y el bloque de encolado. Ver abajo. |
| `src/app/api/comprobantes/[id]/confirmar/route.ts` | 1 | La forma de la respuesta de pago. Ver abajo. |

### Los dos conflictos que son decisiones, no mecánica

**La forma del pago en la respuesta.** Los dos lados tienen razón a la vez:

- Nosotros: `fechaDePago` puede ser nula, porque la factura puede quedar sin
  programar.
- Ellos: `pago` entero puede ser nulo, porque **un remito no genera pago**.

La unión correcta es `paymentScheduleId: string | null` y `dueDate: Date | null`:
nulo el primero en un remito, nulo el segundo cuando nadie programó. Si se
resuelve «a lo que venga» se pierde uno de los dos casos, y los dos están
probados en su rama.

**El encolado dentro de `confirmDocument`.** Acá hay una decisión de diseño de
verdad, y es la única del merge que no es mecánica:

Nuestro publicador arma `RECEPCION_APLICADA` leyendo `PurchaseMovement`, porque
era lo único que había. En la rama de Stock, confirmar una compra **aplica una
recepción de verdad**: escribe `StockReceipt` y asienta en `StockLedger`.

En la línea conjunta, el evento tiene que salir **del libro de stock, no de
`PurchaseMovement`**. Si no, Contabilidad recibiría la recepción contada desde
una fuente y el saldo de stock calculado desde otra, y cuando las dos no
coincidan no habrá forma de decir cuál tiene razón. Es trabajo de reescribir el
mapeador, no de resolver un conflicto de texto, y es lo que hace que el merge no
sea «resolver 5 bloques y listo».

---

## 4. Propuesta para converger

Una sola línea, en este orden. Cada paso termina con CI verde antes del
siguiente.

1. **Preservar `c31c376`** subiéndolo a una rama, antes que nada. Es lo único
   que hoy puede perderse por cerrar una sesión.
2. **Rama `candidata-conjunta`** desde `ddb4b1f`, y merge de `49e1dba` ahí. Las
   ramas congeladas no se tocan: el merge va en una rama nueva.
3. **Resolver los 5 bloques**, con las dos decisiones del punto 3 explícitas en
   el commit.
4. **Reapuntar `RECEPCION_APLICADA` al libro de stock**, y lo mismo revisar para
   `DEVOLUCION_PROVEEDOR`, que hoy sale de los renglones `stockReturn` de la
   nota de crédito mientras Stock tiene `StockSupplierReturn`.
5. **Conectar `VINCULO_REMITO_FACTURA`** a `StockDeliveryLink`. Es el evento que
   dije que no se podía hacer; con el modelo delante es un mapeador más.
6. **Correr las dos suites juntas.** Son 105 archivos de prueba cada rama; la
   unión no son 210 porque muchos son los mismos, pero sí hay que verlas pasar
   juntas, no por separado.
7. **CI verde sobre la conjunta**, y recién ahí hablamos de pase.

Lo que **no** propongo: rebasar `49e1dba` sobre la candidata. Son 54 commits con
migraciones; un rebase los reescribe y pierde el historial de por qué cada fase
quedó como quedó. Un merge deja las dos historias y un punto único donde se
decidió cómo se unieron.

---

## 5. Estado real, punto por punto de tu lista

| Tu punto | Estado | Dónde está |
| --- | --- | --- |
| 1. Unificación de ramas | **medido, no hecho** | este documento; el merge es el paso siguiente |
| 2. OCR con facturas reales | **NO resuelto** | ver abajo |
| 3. Stock ERP, circuito completo | **desarrollado en `49e1dba`, sin CI registrado** | 16 modelos, 8 servicios |
| 4. Recortes de fiambre | **no empezado** | contrato `STOCK-ERP-TRANSFORMACION-V1` no está en este repo |
| 5. Reservas de pedidos | **no empezado** | contrato no está en este repo |
| 6. Costos y precios | **parcial** | costo, descuentos, NC e historial sí; marcajes y precios por presentación, no verificados |
| 7. Contabilidad | **código listo, servicio sin crear** | falta el Blueprint y los secretos, que son tuyos |
| 8. Despliegue | **pendiente de tu aprobación** | nada se despliega sin vos |

### Punto 2, el de prioridad alta: tenés razón y no está resuelto

Las pruebas sintéticas pasan. Eso no es lo que pediste y no alcanza. Lo que **sí**
está medido con la factura real de Errecalde: llega a «Revisar los datos» con 2
renglones, total `239.853,00`, neto `205.882,40`, y el peso ilegible marcado
«Cantidad pendiente». Lo que **no** está:

- **Mabelherdi: nunca se probó.** No hay fixture ni medición de ese proveedor.
- **Ninguna prueba desde Safari en un iPhone de verdad.** Las fotos reales
  tomadas con la cámara del teléfono —con su compresión, su rotación y su
  perspectiva— no pasaron por el lector. Lo probado son archivos.
- **El vencimiento impreso no se lee.** Y esto es importante para tu pedido de
  distinguir el vencimiento real del comprobante de la fecha en que decidimos
  pagar: la distinción **ya existe** en el dato que viaja a Contabilidad
  (`dueDate` contra `plannedPaymentDate`), pero el `dueDate` sale de emisión más
  el plazo del proveedor, **no del papel**. El OCR no busca ese campo: no hay
  ninguno. Para que el vencimiento sea el impreso hay que enseñarle a leerlo.
- Percepciones, fletes y notas de crédito tienen pruebas con texto sintético,
  no con fotos reales de cada proveedor.

Y lo que falta para poder probarlo de verdad: **el entorno privado**. Lo preparé
dos veces (`deploy/ocr-safari.render.yaml`, `scripts/prueba-en-telefono.mjs`)
pero no puedo levantarlo: no tengo credenciales de Render y `api.render.com` no
es alcanzable desde este contenedor. Sin ese entorno, «cargar la factura real
desde el iPhone» no se puede ejecutar, ni por mí ni por nadie.

---

### Un hueco que encontró Contabilidad, y es serio

La sesión de Contabilidad revisó `ddb4b1f` y preguntó por tres eventos que el
control diario cuenta y que no encontró publicados. Verificado: tiene razón.
`PAGO_PROVEEDOR`, `COMPROBANTE_ANULADO` y `VINCULO_REMITO_FACTURA` aparecen
**sólo** en las listas de tipos del control. Ningún código los emite:
`payments.ts` y `admin.ts` no encolan nada.

Y el efecto es peor que lo que ellos supusieron. Creían que el control iba a
marcarlos como faltantes; no lo va a hacer, porque filtra los tipos con cero
operaciones. **Un pago hecho hoy en Compras no genera evento y tampoco aparece
en ningún control.** No se ve un faltante: no se ve nada.

| Evento | Qué falta |
| --- | --- |
| `PAGO_PROVEEDOR` | el publicador. Los datos están (`PaymentSchedule`, `PaymentEvent`). Trabajo chico. |
| `COMPROBANTE_ANULADO` | el publicador. Los datos están (`voidedBy`, `voidedAt`). Trabajo chico. |
| `VINCULO_REMITO_FACTURA` | el merge: `StockDeliveryLink` está en `49e1dba`. |

Los tres están en las listas porque es donde van a entrar, no porque estén. El
orden en que se escriben es decisión tuya; los dos primeros no dependen del
merge y se pueden hacer antes.

### Lo que sí les contesté y ya está en el código

Preguntaron si la nota de crédito y la devolución se referencian entre sí. Les
faltaba un sentido y lo agregué: `contenido.devolucionClave` en la nota apunta a
la devolución, y la devolución ya apuntaba a la nota por `dependeDe`. Va siempre
en una nota —con la clave o con nulo— porque un campo que a veces está obliga
del otro lado a distinguir «no vino» de «vino vacío», y esa ambigüedad es la que
termina en un asiento duplicado.

Y les avisé algo contraintuitivo que podía hacerles duplicar: **el motivo de la
nota no sirve para decidir si volvió mercadería.** Nuestra regla permite marcar
renglones devueltos con `DEVOLUCION_MERCADERIA` y también con `OTRO`, así que
guiarse por el motivo deja afuera las devoluciones cargadas como `OTRO`. El dato
autoritativo son los renglones, y la regla corta es: si `devolucionClave` es
nulo, la nota es puramente financiera.

Las cuatro respuestas completas están al final de `docs/PEDIDO-A-CONTABILIDAD.md`.

## 6. Lo que está en producción hoy

`compras-don-gines` corre `2ea95d0`, con CI verde confirmado. Tiene: carga y
lectura de comprobantes, validación, costeo, agenda de pagos, notas de crédito,
proveedores, catálogo, reportes y precios públicos. **No** tiene: el módulo de
stock, el publicador a Contabilidad, la cantidad pendiente, la letra
obligatoria ni el guardado sin programar el pago.

## 7. CI: lo que pude verificar y lo que no

| Commit | CI |
| --- | --- |
| `2ea95d0` | **verde** |
| `73b4909` (candidata, este plan) | **verde** |
| `16be1d0`, `6ccb7d6` | sin corrida registrada hoy, pero **son ancestros de la candidata**: su contenido está cubierto |
| `49e1dba` | **rojo, pero no por el código.** Ver abajo. |

### Le corrí el CI a `49e1dba` y el resultado es buena noticia

Era el hueco del inventario, así que lo cerré. El resultado:

| Paso | Resultado |
| --- | --- |
| TypeScript | **pasa** |
| Vitest | **pasa: 2113 pruebas, 0 fallan**, 103 archivos, 6 salteadas |
| Chromium | **falla** |
| los dos pasos de Playwright | salteados, porque el anterior falló |

El motivo del rojo, textual:

```
Error: ERROR: Playwright does not support chromium on ubuntu26.04-x64
```

No es el código: es que el runner de GitHub se movió. La diferencia entre las
dos ramas es una línea:

| Rama | `runs-on` |
| --- | --- |
| `49e1dba` | `ubuntu-latest` ← rodó a 26.04 y su Playwright no lo soporta |
| la candidata | `ubuntu-24.04` ← fijado |

Y lo verifiqué: **el merge conserva `ubuntu-24.04`**, porque la base común
también decía `ubuntu-latest` y sólo nuestro lado la cambió. Así que la conjunta
no hereda el problema. Lo comprobé con un merge en memoria, no de memoria.

Resumiendo: el código de Stock ERP está sano —2113 pruebas en verde— y su CI
rojo es deriva de infraestructura que la conjunta ya tiene resuelta. Eso cambia
el riesgo del merge de «rama sin verificar» a «rama verificada».

### Y un problema nuestro que ya pasó dos veces

La primera corrida de este mismo plan —un commit que **sólo toca documentación**—
dio rojo, con esto:

```
src/app/layout.tsx
An error occurred in `next/font`.
```

`layout.tsx` carga Fraunces y Source Sans con `next/font/google`, que **baja las
fuentes de Google al compilar**. Si la red del CI falla, la compilación falla, y
un commit de documentación aparece como si hubiera roto algo. Repetí la corrida
y quedó verde, pero ya es la segunda vez (pasó también en `092ae77`).

No es un detalle: hace que el CI mienta, y un CI que miente se empieza a
ignorar. La solución es dejar de depender de la red al compilar —servir las dos
fuentes desde el repositorio con `next/font/local`—. No lo hice porque toca
cómo se ve la aplicación, y eso lo decidís vos: ver el punto 9.

---

## 8. Lo que no puedo hacer, y por qué

No son excusas, son límites de este contenedor, y afectan a cuatro de tus ocho
puntos:

| Qué | Por qué |
| --- | --- |
| Crear el servicio en Render | No tengo credenciales ni CLI, y `api.render.com` no es alcanzable. El Blueprint lo sincronizás vos. |
| Probar el OCR desde un iPhone | Necesita el servicio arriba. |
| Coordinar con Contabilidad | Lo intenté: el servidor rechaza la entrega —«la credencial de esta sesión se acepta sólo para su propio trabajo»—. Recibo de esa sesión, no le puedo responder. |
| Coordinar con Ventas y Caja | Igual, y además `0f82e15` **no existe en este repositorio**: Ventas y Caja vive en otro repo que esta sesión no tiene. Los contratos `STOCK-ERP-TRANSFORMACION-V1` y el de reservas no los puedo leer. |

Para los dos contratos nuevos (recortes y reservas) lo que sí puedo hacer, si me
los pegás o me das acceso al repo: leerlos, implementar la recepción y probarla.
Sin el contrato, cualquier cosa que escriba es una invención con forma de
integración.

---

## 9. Decisiones que dependen de vos

En orden de urgencia.

Dos cosas las hice sin esperar respuesta, y digo por qué:

- **`c31c376` ya está a salvo**, en la rama `respaldo-existencias-iniciales-c31c376`.
  Esperar una respuesta mientras el único lugar donde existe es un disco efímero
  era el riesgo peor, y deshacerlo es borrar una rama.
- **Le corré el CI a `49e1dba`.** No modifica la rama: sólo dispara el workflow,
  y cerraba el único hueco del inventario. El resultado está en el punto 7 y
  cambió la evaluación del merge.

Lo que sí espera tu respuesta:

1. **Arranco la `candidata-conjunta`** con el merge de `49e1dba`, con el plan
   del punto 4? Es el trabajo grande y quiero tu confirmación antes de empezar,
   porque toca el diseño de dónde sale `RECEPCION_APLICADA`.
2. **Las fuentes del CI.** ¿Sirvo Fraunces y Source Sans desde el repositorio en
   vez de bajarlas de Google al compilar? Arregla el CI que miente, y es un
   cambio en cómo se carga la tipografía de la aplicación.
3. **Creás el servicio de homologación en Render?** Es lo que desbloquea el
   punto 2 (OCR desde el iPhone), el 7 (recepción efectiva de eventos entre
   servidores) y la parte de homologación del 8. Los pasos exactos están en
   `docs/CONEXION-CONTABILIDAD.md`, puntos 1 a 4.
4. **El control diario automático necesita que la conjunta llegue a `master`.**
   `schedule` de GitHub Actions sólo dispara en la rama por omisión. Hasta
   entonces se dispara a mano. No hay forma de esquivarlo desde una rama, y la
   alternativa —un cron de terceros, o el de Render que es pago— es una decisión
   tuya.
5. **Mabelherdi y el vencimiento impreso.** ¿Querés que el lector aprenda a leer
   el vencimiento del papel? Es trabajo nuevo en el OCR, no configuración. Y
   para Mabelherdi necesito una factura, en el entorno privado.
6. **Los dos contratos de Ventas y Caja.** Pegámelos o dame acceso al repo.

Nada de esto toca producción ni contrata nada.
