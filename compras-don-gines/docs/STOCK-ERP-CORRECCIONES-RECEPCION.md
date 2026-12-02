# Stock ERP · correcciones de recepción

Rama `stock-erp-correcciones-recepcion`, sobre `stock-erp-fase-8` (`790d045`). Sin empujar: el push, el merge y el despliegue quedan sujetos a la autorización de Gisela.

## Qué corrige

| Problema (reproducido contra el código de la fase 8) | Antes | Ahora |
| --- | --- | --- |
| Remito con importes y factura de la misma mercadería, recibidos los dos | Saldo 10 → **20** kg por una entrega de 5; deuda **$1.210** por una compra de $605 | Saldo 10 → **15**; deuda **$605** |
| El remito agendaba pago y sumaba al saldo del proveedor | Sí | No: la deuda nace de la factura |
| Una nota de crédito aparecía entre las recepciones y, recibida, **sumaba** existencias | Sí (saldo 15 → 17 al «recibir» una devolución de 2) | Excluida de las recepciones; recibirla se rechaza |
| La devolución física no salía del saldo (`SUPPLIER_RETURN_OUT` sin uso) | Nunca salía | Una salida por nota, vinculada a la factura original |

## Cómo funciona

- **Vínculo remito ↔ factura** (`stock_delivery_link`, `stock-erp-vinculos.ts`): qué cantidad de un renglón de factura llega con qué renglón de remito. Admite cualquier orden de llegada, entregas parciales (varios remitos por renglón) y sucursales distintas.
- **Recepción** (`stock-erp-recepcion.ts`): cada unidad entra **una sola vez**.
  - Lo vinculado entra por el remito, que es el papel que acompaña la mercadería; la factura recibe solo lo no vinculado.
  - Si la factura ya se había recibido, lo que ingresó queda en `coveredByInvoice` y el remito no lo repite.
  - La cobertura se revalida dentro de la transacción.
  - Si el mismo artículo ya entró por el otro papel sin vincular, la recepción se frena hasta vincularlos o declarar «otra entrega» con motivo (`manualOverride`).
  - Si los dos papeles ya entraron, vincular se rechaza: primero se corrige el saldo.
- **Devolución al proveedor** (`stock_supplier_return`, `stock-erp-devoluciones.ts`): es un acto físico aparte, con fecha, permiso y doble confirmación, igual que la recepción.
  - Sale de la sucursal donde había entrado la mercadería (la recepción de la factura o la de los remitos vinculados).
  - Usa la huella e idempotencia del resto del módulo y respeta los mismos interruptores.
  - Una bonificación no pasa por acá: solo ajusta importes.
- **Remito sin pago programado** (`confirmDocument`) y **saldo del proveedor sin remitos** (`saldoDeProveedor`).

## Migración `20261202100000_stock_erp_correcciones_recepcion`

- Es aditiva: dos tablas, un valor de enum (`DEVOLUCION_PROVEEDOR`) y disparadores de inmutabilidad sobre las tablas nuevas.
- No agrega columnas a tablas de Compras, no pone disparadores sobre ellas y no escribe datos.
- Redefine `stock_erp_reset_para_pruebas()` para que la limpieza de pruebas conozca las tablas nuevas, con la misma guarda por nombre de base.
- Reversión en `prisma/rollback/`.

## Datos históricos

`scripts/auditoria-recepciones/` tiene dos consultas de solo lectura:

- `01-compras.sql`: apta para producción.
- `02-stock-erp.sql`: para bases que tienen Stock ERP.

Listan los remitos con pago programado, los posibles dobles ingresos, las notas de crédito recibidas como compra y las devoluciones sin salida, con su efecto estimado en stock y en deuda.

## Pendiente

- Pantallas y rutas para vincular y para registrar devoluciones (hoy solo servicio y pruebas).
- Que un remito con importes no registre compra ni costo (los informes de compras cuentan sus kilos junto con los de la factura).
