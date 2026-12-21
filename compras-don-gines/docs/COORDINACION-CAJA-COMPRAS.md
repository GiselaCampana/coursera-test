# Coordinación Caja ↔ Compras: el libro de existencias

**Actualizado: 21/12/2026.** Este documento fija el contrato que usan las dos aplicaciones para
que las sesiones de desarrollo de Compras y de Ventas y Caja no generen implementaciones
incompatibles. Reemplaza la propuesta anterior (`/api/stock-erp/caja`, tabla
`stock_caja_movimiento`, interruptor `MOVIMIENTOS_CAJA`), que queda descartada.

## Una sola puerta

La Caja manda **todo** a `POST /api/stock-erp/movimientos-de-venta`:

| Tipo del sobre          | Qué es                                              | Dónde se asienta             |
| ----------------------- | --------------------------------------------------- | ---------------------------- |
| `STOCK_OUT`             | Venta (y salida de un reemplazo)                    | `stock-erp-ventas.ts`        |
| `STOCK_IN`              | Devolución (vendible, merma o revisión)             | `stock-erp-ventas.ts`        |
| `STOCK_TRANSFORMACION`  | Elaboración: insumos salen, producto entra          | `stock-erp-elaboracion.ts`   |
| `STOCK_DESTINO`         | Una devolución en revisión se declara vendible/merma | `stock-erp-elaboracion.ts`   |

Sobre `stock.movimientos` v1, firmado con HMAC-SHA256 sobre JSON canónico. El secreto es uno
solo: `VENTAS_SECRETO_COMPRAS` en Compras = `INTEGRACIONES_SECRETO_FIRMA` en la Caja. Ambiente
estricto (`VENTAS_AMBIENTE`).

## Respuestas (siempre 200, el veredicto va en el cuerpo)

- `APLICADO` / `YA_APLICADO` con `acuse: { referencia, aplicadoEn }`.
- `RECHAZO_TEMPORAL` con un código de espera. **Todos se destraban cargando algo en Compras** y
  la Caja los reintenta sin límite, con la espera máxima, sin pasarlos a revisión:
  `SUCURSAL_DESCONOCIDA`, `ARTICULO_SIN_VINCULAR`, `ARTICULO_SIN_ACTIVAR`, `UNIDAD_DISTINTA`,
  `VENTAS_NO_HABILITADAS`, `SALDO_INSUFICIENTE`, `DEVOLUCION_NO_RECIBIDA`,
  `ELABORACION_NO_RECIBIDA`.
- `RECHAZO_DEFINITIVO`: firma, contrato, ambiente o contenido inválidos. La Caja lo deja en
  revisión y avisa.
- 503 `SIN_CONFIGURAR` si a Compras le falta el secreto o el ambiente.

## Política de stock (decisión de los propietarios)

Ninguna venta real se bloquea, se pierde ni queda oculta por falta de existencia. El libro **no
admite negativos**: sin saldo, la venta espera en Compras con su déficit
(`PLU x: saldo a, faltan b`), se ve en _Stock ERP → Ventas que descuentan_ y en la bandeja de
Integraciones de la Caja, y la Caja avisa **una sola vez** a los propietarios
(`STOCK_SALDO_NEGATIVO`). Entra sola cuando haya saldo. No hay ajustes automáticos de inventario.

## Reglas comunes a los cuatro tipos

- **PLU oficial = el de Caja.** El artículo de Compras tiene que estar vinculado
  (`ventasPlu` + `ventasVinculo = VINCULADO`); el asiento guarda los dos números
  (`pluHistorico` = código interno, `pluOficialHistorico` = PLU de Caja).
- **Apertura progresiva por artículo y sucursal.** Sólo descuenta lo que esa sucursal tiene
  activo después de su apertura confirmada; lo anterior o igual al corte queda `SIN_EFECTO`.
- **Interruptor de ventas reales** (`realSalesEnabled`): sobre una apertura real, apagado ⇒
  espera. Las aperturas ficticias sólo existen en bases de prueba.
- **Idempotencia**: la clave del sobre es la del hecho; un reenvío contesta `YA_APLICADO`.
- **Cerrojo por artículo y sucursal** (`venta:<sucursal>:<plu>`), el mismo para ventas y
  elaboraciones.

## Elaboración (`STOCK_TRANSFORMACION`)

Contenido: `branch_code`, `occurred_at`, `production_id` (UUID), `production_number`,
`reason` (`PRODUCTION` | `PRODUCTION_CANCEL`), `inputs[]` y `outputs[]` con
`{ product_plu, unit, quantity }`, `idempotency_key` = clave del sobre. Una sola operación
`ELABORACION` con asientos `PRODUCTION_OUT` / `PRODUCTION_IN`. Todo o nada: si falta un insumo,
la elaboración entera espera. Una anulación deshace lo asentado; si la original nunca entró, las
dos quedan sin efecto; si la anulación llega antes que la original, espera.

## Cambio de destino (`STOCK_DESTINO`)

Contenido: `branch_code`, `return_id`, `line` = `renglón:componente` (el componente es el
artículo del combo; vacío si no es combo o si el combo se resolvió entero), `from = REVISION`,
`to` (`VENDIBLE` | `MERMA`), `quantity`, `occurred_at`, `idempotency_key`. Compras busca la
entrada original de la Caja (clave `devolución:renglón:artículo`) y asienta **con el artículo, la
unidad y la cantidad de esa entrada** (en un combo la cantidad de la línea son combos).

## Qué no toca esta integración

- **Compras generales**: los artículos sin vínculo con la Caja nunca reciben movimientos de
  venta; su recepción y reparto entre sucursales siguen su propio circuito.
- **Costos hacia la Caja** (`COMPRAS_COSTO_*`): sin cambios.
- **Interfaz**: las pantallas nuevas de Compras muestran el PLU de Caja; no cambia ningún contrato.
