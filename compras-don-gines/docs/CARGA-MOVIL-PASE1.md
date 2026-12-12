# Carga móvil de facturas — pase 1

**Rama:** `candidata-movil` · **Base:** `candidata-conjunta` (`65d2662`) + el piloto `a938362`
**Fecha:** 12/12/2026

Este documento responde a la especificación «Don Ginés — Carga móvil de facturas de
compra, recepción y costos», en el alcance que ella misma autoriza como primer pase:
**compra general y costos a propietarios**. Lo que queda para el segundo pase
—recepción multi-depósito y altas de artículos— está listado al final, con el motivo.

---

## 1. Lo que encontré antes de abrir la rama

La especificación pide revisar la versión productiva y el piloto antes de empezar.
Medido, no supuesto:

| Rama | Commit | Qué es |
|---|---|---|
| `compras-candidata-pueyrredon` | `2ea95d0` | **Lo que está en producción.** |
| `candidata-conjunta` | `65d2662` | La candidata conjunta: Compras + Stock ERP + Contabilidad. CI verde. |
| `compras-stock-ventas-piloto` | `a938362` | **`candidata-conjunta` más un commit.** Sin ninguna corrida de CI. |
| `compras-proveedor-primero` | `08923f6` | Sale de producción `2ea95d0` con 2 commits. Sin CI. |

`a938362` es exactamente `65d2662` + 1 commit (`git merge-base` = `65d2662`; ellos 1,
nosotros 0). O sea: el piloto no tiene nada que la candidata conjunta no tenga, salvo
ese commit. Lo que ese commit agrega:

- `DocumentItem.receivedWeightKg` y su migración `20261210190000_peso_recibido`.
- `src/lib/services/precios-abonados.ts`: último precio abonado, visible sólo a los propietarios.
- Carga móvil por proveedor en `nueva-compra/` (`NuevaCompra.tsx`, `PasoRevision.tsx`, `page.tsx`, `tipos.ts`).

### Y venía roto

Corrí su suite completa sobre una base aislada: **1 falla / 2267 pasan**. La falla está
en el archivo que ese mismo commit modifica:

```
FAIL tests/integration/stock-erp-recepcion.test.ts > escenarios completos
     > 36. una recepción de varios artículos entra entera y con sus cantidades
TypeError: Cannot read properties of null (reading 'toString')
  expect(new Decimal(conPiezas.realWeightKg!.toString())...)
```

Causa: el commit cambió la fuente del peso en la vista previa de recepción,

```diff
-      pesoRealKg: it.totalWeightKg?.toString() ?? null,
+      pesoRealKg: it.receivedWeightKg?.toString() ?? null,
```

y `receivedWeightKg` es nuevo y está vacío en todo lo que ya existía. Resultado: el peso
impreso en el comprobante dejó de llegar a `StockLedger.realWeightKg`, que quedó nulo.
El peso recibido no llegaba al libro.

**Arreglado en esta rama** con `pesoQueEntraAlLibro()`: el peso medido manda, y si no
hay medición se guarda el del comprobante, porque perderlo deja el movimiento sin peso
con el que valorizar. Nunca suma los dos. Más una prueba que fija la distinción con dos
números distintos (cantidad 3, peso 2,8) para que no vuelva a pasar inadvertido.

### Y tenía una prueba de CI rota que nadie había corrido

El piloto cambió el flujo de `nueva-compra` (+462 líneas: metió un paso de artículos
entre el proveedor y la revisión) y actualizó `tests/e2e/carga.spec.ts`, pero **no**
`tests/e2e/carga-manual.spec.ts`, que **sí está en la lista de CI**. Esa prueba abría un
comprobante leído, tocaba «completar a mano» y esperaba caer en «Revisar los datos»;
ahora cae en los artículos del proveedor, y el paso de revisión del editor además se
titula «Cargar artículos y comprobante». Fallaba por las dos cosas.

Como la rama nunca tuvo una corrida de CI, nadie lo había visto. Actualizada acá: avanza
por el paso nuevo y espera la sección de artículos, que es lo que la prueba verifica de
verdad, en vez de un título que cambió de nombre.

---

## 2. Lo que construí en este pase

### 2.1 Dominio de pesos (`src/lib/domain/pesos.ts`)

Puro, sin base y sin permisos, para que el servidor y la vista previa calculen igual.

- `tara_total_kg = bultos × tara_por_bulto_kg`. Sin bultos y con tara positiva: **no se
  reparte** (devuelve nulo). Una tara de cero suma cero sin necesitar bultos.
- `neto_calculado_kg = bruto_medido_kg − tara_total_kg`.
- Prioridad del neto real: corrección a mano (con motivo) → neto pesado directo →
  bruto menos tara → peso del comprobante, **sólo** si su base está declarada `BRUTO`
  **y** la operación confirma que representa lo pesado → sin medición.
- Rechaza: pesos negativos, bultos fraccionarios o negativos, más de 3 decimales (la
  precisión que admite Stock ERP), tara ≥ bruto con recepción positiva, corrección sin
  motivo, bruto y neto pesados a la vez, bruto sin tara declarada, neto en cero con
  recepción positiva y —la regla que más caro sale— **restar tara a un peso que ya está
  en neto**.
- Con cualquier problema, el neto vuelve nulo: un dato con error no entra al libro.
- Sin medición no hay error: el neto queda **pendiente**, nunca en cero.
- `aumentoPorcentual(anterior, actual)`: nulo si el anterior no es positivo.

### 2.2 Compra general

`Document.purchaseMode` = `GENERAL` | `ENTREGA_DIRECTA` (por omisión la segunda, que es
el modo de siempre: una carga que no la informa se comporta igual que antes).

`branchId` sigue siendo la sucursal donde se carga, no un reparto de mercadería, y
**nunca participó de la deduplicación** (`uniq_document_number` es
`supplierId, docType, pointOfSale, number, dedupeKey`). Verificado con una prueba: la
misma factura general cargada desde otro local es rechazada como duplicado.

En la pantalla es un selector «Destino de la compra» en la cabecera, con entrega directa
primero. No aparece en una nota de crédito.

### 2.3 Pesos en la confirmación

`DocumentItem` suma `invoicedWeightBasis`, `invoicedWeightIsMeasured`, `grossWeightKg`,
`tarePerPackageKg`, `weightOrigin` y `weightCorrectionReason`, junto al
`receivedWeightKg` que ya existía. `confirmDocument` resuelve el neto con el dominio de
arriba y frena la confirmación nombrando el renglón y el campo corregible.

En la pantalla es un panel por renglón pesable: base del peso del comprobante, bruto
medido, tara por pieza, la tara total y el peso sin caja como ayuda, el neto real —o la
corrección del calculado, con motivo— y el resultado en una línea: «Entran 9,700 kg
(bruto menos tara)». Calcula con el **mismo** `resolverPeso` que el servidor, y muestra
los problemas atados al campo que hay que corregir en vez de esperar el rechazo de la
confirmación. Sin medición completa dice que el peso queda pendiente y que la factura se
puede confirmar igual.

### 2.4 Suba de costo y decisión de los propietarios

`PriceReview`: un aviso por `(factura, artículo, unidad)` —reconfirmar no duplica—, con
precio anterior, actual, porcentaje, quién confirmó la factura y quién decidió.

- La comparación es contra el último precio **efectivamente abonado** del mismo
  proveedor, artículo y unidad: factura `VALIDADO`, agenda `PAGADO` y un evento de pago
  `CONFIRMACION`. Una factura impaga o en discusión no es antecedente.
- Sin antecedente no hay aviso: «sin referencia» no es «aumentó».
- **No frena la factura.** El operador guarda normalmente.
- **No toca el precio de venta**, ni cuando el propietario pide la revisión.
- `decidirRevisionDePrecio` exige ser propietario habilitado (permiso `precios.gestionar`
  + estar en `COMPRAS_EMAILS_PROPIETARIOS`), verifica el permiso en el servidor y audita
  la decisión. Si la referencia cambió mientras el propietario decidía, falla con
  `ReferenciaCambiadaError` en vez de aplicar una decisión sobre un comparativo viejo.
- El umbral para avisar es `COMPRAS_AUMENTO_MINIMO_PCT`, 0 por omisión: cualquier suba.

### 2.5 Bandeja de salida hacia Ventas

Destino `VENTAS` en la bandeja persistente que ya usa Contabilidad, con su clave única
`(destino, eventKey)`, sus reintentos y su control de contenido cambiado.

- `COSTO`, uno por factura, clave `compras:costo:<documentId>:1`: por renglón de
  mercadería, precio neto unitario, costo unitario, peso neto recibido, origen del peso
  y `costo_real_por_kg_limpio = costo_atribuible ÷ kilos_netos_recibidos`.
  **Un costo que no se puede calcular viaja nulo con su motivo** (`SIN_MEDICION`,
  `SIN_KILOS_RECIBIDOS`, `UNIDAD_NO_PESABLE`), nunca en cero.
  El costo atribuible es `totalCost`, el que ya arma el dominio de costeo con la
  política vigente de descuentos, gastos e impuestos: no hay una segunda política.
- `REVISION_DE_PRECIO`, clave `compras:revision:<priceReviewId>:0`, con
  `accion: "REVISAR_PRECIO_DE_VENTA"`. Es un pedido, no una orden.

**Apagada por omisión, con un interruptor más que Contabilidad.** Hace falta
`VENTAS_EVENTOS_URL`, `VENTAS_AMBIENTE`, `VENTAS_SECRETO_COMPRAS` (32+ caracteres) y
`VENTAS_CONTRATO_VERIFICADO=1`. El motivo es concreto: la bandeja guarda el sobre
**armado y firmado** y no lo rearma al reenviar, así que encolar con la forma equivocada
no es un error que se arregle después —deja filas rechazadas para siempre con la clave ya
tomada—. `compras.catalogo` v1 existe del lado de Ventas y **desde esta aplicación no se
puede leer su esquema**. Con la URL puesta y el contrato sin verificar, la factura se
confirma igual y no se encola nada.

---

## 3. Migraciones

Una sola, `prisma/migrations/20261212150000_carga_movil_pase1/migration.sql`:

- `CREATE TYPE "PurchaseMode"`, `"WeightBasis"`, `"WeightOrigin"`, `"PriceReviewDecision"`.
- `ALTER TABLE "documents" ADD COLUMN "purchaseMode"` (NOT NULL con valor por omisión).
- `ALTER TABLE "document_items"` + 6 columnas, todas nulas salvo
  `invoicedWeightIsMeasured` (NOT NULL DEFAULT false).
- `ALTER TYPE "DestinoIntegracion" ADD VALUE 'VENTAS'`.
- `CREATE TABLE "price_reviews"` con su único `(documentId, productId, unit)`, su índice
  por `(decision, createdAt)` y sus cinco claves foráneas.

Nada se reescribe y nada se borra: todas las columnas nuevas son nulas o traen valor por
omisión, así que los datos existentes quedan como están. **No hay vuelta atrás
automática**: para revertir hay que borrar las columnas, el tipo nuevo del enum y la
tabla, en ese orden.

Con esta migración la rama tiene **38** migraciones (36 de `candidata-conjunta`, una del
piloto, una de este pase).

---

## 4. Pruebas

Corridas en este contenedor, contra una base aislada (`don_gines_movil_test`) y con
datos inventados:

| Qué | Resultado |
|---|---|
| `npx tsc --noEmit` | limpio |
| `npx vitest run` (suite completa) | **120 archivos, 2316 pruebas, 0 fallas**, 6 omitidas |
| Playwright `--project=iphone`, carga móvil y carga manual | **15 pasan, 0 fallan** |

Lo que cubren los archivos nuevos:

- `tests/unit/pesos.test.ts` (24 casos): la tara, el neto y las nueve cosas que no
  pueden pasar, más el porcentaje de aumento.
- `tests/integration/carga-movil-pase1.test.ts` (23 casos): compra general y su
  duplicado, el caso del papel de punta a punta (10 kg facturados → 9,700 al inventario,
  con `realWeightKg` y `invoicedQuantity` separados en el libro), mercadería suelta,
  corrección con y sin motivo, tara sobre neto, tara que se come el bruto, sin medición,
  la suba contra el último precio abonado, la baja que no avisa, quién ve el comparativo,
  mantener el precio, el operador que no decide, la referencia cambiada, el pedido en la
  bandeja y el evento `COSTO` con y sin medición.
- `tests/integration/stock-erp-recepcion.test.ts`: un caso nuevo que fija que el peso
  impreso llega al libro **sin** reemplazar la cantidad facturada.

---

## 5. Plan de activación

Nada de esto se despliega sin tu aprobación. El orden propuesto, de menos a más
reversible:

1. **CI en verde sobre `candidata-movil`.** Es el primer CI que corre sobre esta línea:
   el piloto nunca tuvo uno.
2. **Homologación, no producción.** Aplicar la migración en el servicio de
   homologación —`compras-homologacion`, cuando exista— y cargar ahí dos o tres
   facturas inventadas con tara. Ninguna variable nueva hace falta para esto: las
   columnas son nulas y el aviso de suba no necesita configuración.
3. **Encender el aviso a los propietarios**: `COMPRAS_EMAILS_PROPIETARIOS` con los
   correos de Gisela y Mathías. Sin esa variable los avisos se registran igual pero
   nadie los ve, que es el estado seguro.
4. **Afinar el umbral**, si hace falta: `COMPRAS_AUMENTO_MINIMO_PCT`. Hoy avisa
   cualquier suba.
5. **Ventas, sólo cuando el contrato esté verificado**: `VENTAS_EVENTOS_URL`,
   `VENTAS_AMBIENTE`, `VENTAS_SECRETO_COMPRAS` y `VENTAS_CONTRATO_VERIFICADO=1`. El
   último se pone **después** de confirmar contra el receptor que el sobre tiene la
   forma que `compras.catalogo` v1 espera, no antes: la bandeja no rearma el sobre al
   reintentar.
6. **Producción**, con tu aprobación, y sin cargar datos históricos en la misma pasada:
   la carga inicial de costos es un acto aparte y todavía depende de Ventas.

Para revertir: las columnas nuevas son nulas y el valor por omisión de `purchaseMode`
reproduce el comportamiento anterior, así que desplegar el código viejo sobre la base
migrada funciona. Lo que no vuelve solo es la migración; está dicho en la sección 3.

## 6. Lo que depende de Ventas y Caja

Nada de esto se puede cerrar desde esta aplicación:

1. **El esquema de `compras.catalogo` v1**: campos del evento `COSTO`, unidad esperada y
   qué contesta el receptor. Hasta tenerlo verificado contra el receptor, la publicación
   queda apagada y el sobre que armamos es nuestra propuesta, no el contrato.
2. **La bandeja de altas de artículos**: es de Ventas. El pase 2 la necesita para
   solicitar un alta y vincular después el renglón al artículo definitivo.
3. **La bandeja de revisión de precios**: recibe el pedido `REVISION_DE_PRECIO` y decide
   con su propia aprobación. Compras no publica precios de venta.
4. **El canal de avisos a los propietarios**: hoy el aviso vive en `price_reviews` y se
   consulta desde Compras. Si el aviso tiene que llegar por el canal de Ventas, hace
   falta su contrato.

## 7. Lo que queda para el pase 2

- **Recepción multi-depósito**: `recepcion.destinos[]` del payload sugerido. Hoy el
  modelo no tiene depósitos: `StockBalance` es por `(artículo, sucursal)` y no hay
  ninguna tabla de depósitos ni asignación por renglón. Es modelo nuevo, no un campo.
- **Altas de artículos** (`+ Nuevo artículo`, `solicitudAltaId`, referencia provisional,
  movimiento pendiente de aplicar): no existe nada de eso hoy, y depende de la bandeja
  de Ventas.
- **Tara por artículo en la ficha**: hoy la tara se declara por renglón. Una tara
  configurada por artículo o por presentación es trabajo del pase 2.
- **Carga inicial del último costo vigente por artículo**, con fecha de corte y
  comprobante de origen: depende del contrato de Ventas.
- **Recuperación local del borrador con `Guardado` / `Pendiente de sincronizar` /
  `Conflicto`**: el borrador ya se guarda en el servidor al cerrar un renglón; la
  recuperación ante corte de red es trabajo de pantalla y no entró en este pase.
