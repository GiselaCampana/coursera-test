# Coordinación entre las sesiones de Caja y de Compras (20/12/2026)

Reglas para que los desarrollos en paralelo no se vuelvan incompatibles. Las acordó la
propietaria; cualquier sesión que toque Compras o Caja las lee antes de agregar migraciones,
interruptores o cambiar contratos.

## 1. Despliegues

- Compras se despliega a mano en Render desde `compras-don-gines-deploy`. Ninguna sesión adelanta
  esa rama sin la frase de autorización de la propietaria para el commit exacto, con CI verde.
- Cada entrega va en su propia rama sobre la punta vigente de `compras-don-gines-deploy`. La
  segunda en llegar incorpora a la primera (merge, sin reescribir historia) antes de pedir
  autorización.
- Hoy hay dos entregas en paralelo, sin archivos en común:
  - `compras-libro-ventas-caja` (PR #18): los movimientos de la Caja en el libro de Stock ERP;
  - `compras-release-candidate` (`b1171ac`): el lector de PDF por texto.

## 2. Migraciones de Compras

- Las últimas aplicadas o pendientes, en orden:
  - `20261219060000_permisos_para_inaugurar_el_inventario`;
  - `20261220100000_stock_erp_caja_tipos` (PR #18);
  - `20261220100500_stock_erp_caja_movimientos` (PR #18).
- Una migración nueva usa un nombre posterior a la última de **todas** las ramas abiertas, no sólo
  de la propia.
- Al incorporar otra rama, se agrega su migración a `ESPERADAS` en
  `tests/integration/stock-erp-cadena-de-migraciones.test.ts`.
- `stock_erp_reset_para_pruebas()` se redefine completa cada vez que se agrega una tabla de Stock
  ERP: la última definición es la de `20261220100500` (incluye `stock_caja_movimiento`).

## 3. Interruptores de Stock ERP

- Son **cinco**: los cuatro de la inauguración del módulo y **«Movimientos de la Caja»**
  (`realCajaMovementsEnabled`, PR #18).
- Cualquiera nuevo actualiza:
  - `COLUMNAS` y los conteos de `stock-erp-interruptores.test.ts`;
  - el e2e `stock-erp-interruptores.spec.ts`;
  - el panel de `stock-erp-interruptores.ts`.
- Todos nacen apagados, con autor, fecha y motivo obligatorios al encender.

## 4. Contratos entre Caja y Compras (no se cambian sin acuerdo de ambos lados)

| Contrato                                                                          | Dirección      | Dónde                                                           |
| --------------------------------------------------------------------------------- | -------------- | --------------------------------------------------------------- |
| `stock.movimientos` v1 (STOCK_OUT, STOCK_IN, STOCK_DESTINO, STOCK_TRANSFORMACION) | Caja → Compras | `POST /api/stock-erp/caja`                                      |
| Costos y facturas completas                                                       | Compras → Caja | `VENTAS_EVENTOS_URL` (Caja `/api/v1/integraciones/compras/...`) |
| Maestro de artículos firmado                                                      | Caja → Compras | vínculo por `ventasPlu`                                         |

- **Firma:** HMAC-SHA256 del JSON canónico con el secreto compartido (`VENTAS_SECRETO_COMPRAS` en
  Render = `INTEGRACIONES_SECRETO_FIRMA` de la Caja). Nunca en el repositorio ni en el chat.
- **Respuesta 200** (`APLICADO` / `YA_APLICADO`): puede traer `pendienteDeSaldo` con su
  `deficit` [{plu, unidad, faltante}].
- **Reintento o revisión:** con 503 la Caja reintenta con la misma clave; con otros 4xx el envío
  queda en revisión.
- **Saldo insuficiente:** nunca se rechaza una venta por falta de saldo. Queda pendiente de
  conciliación y nada se ajusta solo.

## 5. Caja (para la sesión de Compras)

La Caja tiene entregas independientes sobre producción, cada una con su rama y su PR:

- personal por horas;
- costos de cobro K1 a K3;
- socios comerciales;
- Producción P1–P4 con Stock ERP real.

Ninguna toca Compras salvo el contrato de stock de arriba.
