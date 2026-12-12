# Un solo maestro de artículos, en Ventas y Caja

**Rama:** `maestro-articulos-ventas` · **Base:** `entrega-compra-general-costos` (`7f724d3`,
punta vigente verificada) · **Fecha:** 12/12/2026

Primer pase: **compra general + costos para los tres locales**, con el artículo de Ventas
como referencia única. La activación de movimientos de Stock y el alta automática desde
Compras quedan para el siguiente. **El envío real sigue apagado.**

---

## 1. Quién actualiza cada dato, hoy y después

Hoy el catálogo de Compras lo alimenta **Control de Stock**, por PLU, con una
sincronización de dos pasos —vista previa que no escribe, y confirmación aparte— que
toca sólo los campos de los que esa aplicación es la fuente:

| Dato | Hoy lo escribe | Después |
|---|---|---|
| Nombre, rubro, subtipo, imagen, estado, unidad de compra | Control de Stock (`stock-sync`), por PLU | **Ventas**, por identificador estable |
| Proveedor habitual | Control de Stock, sólo si lo trae | Igual |
| Códigos por proveedor, presentaciones, tara | **Compras** | **Compras** |
| Costos, marcajes, reglas de precio, historial | **Compras** | **Compras** |
| Precio de venta | **Ventas**, con aprobación de Gisela o Mathías | Igual |
| Existencias por sucursal | **Stock ERP**, sobre el artículo que referencia Compras | Igual, trazable al artículo de Ventas |

La sincronización actual **no toca** costos, marcajes, reglas de precio ni asociaciones de
proveedor: su objeto de escritura los deja fuera, y eso es lo que impide que los pise. El
vínculo con Ventas se agrega **al lado** de eso, sin cambiarlo: durante la transición
Control de Stock puede seguir actualizando lo suyo, y el día que Ventas pase a ser la
fuente, lo que cambia es de dónde vienen esos campos, no quién es dueño de los costos.

**Stock ERP** sigue usando el artículo que referencia Compras para sus saldos y
movimientos por sucursal, y queda trazable a Ventas por el vínculo: `StockBalance` y
`StockLedger` apuntan a `Product.id`, y `Product.ventasArticuloId` dice a qué artículo de
Ventas corresponde.

---

## 2. El vínculo

`Product` suma seis columnas y ninguna se reescribe:

| Columna | Qué guarda |
|---|---|
| `ventasArticuloId` | El identificador **estable** de Ventas. Único: dos fichas no pueden apuntar al mismo maestro. |
| `ventasPlu` | El PLU de ese artículo al vincular, para resolver el PLU que exige el contrato de costos. |
| `ventasVinculo` | `PENDIENTE` · `VINCULADO` · `EN_REVISION` · `SIN_CORRESPONDENCIA` |
| `ventasVinculoPor` | Con qué criterio se encontró: `PLU`, `CODIGO`, `PLU_Y_CODIGO`, `MANUAL` |
| `ventasVinculoEn` / `ventasVinculoPorId` | Cuándo y quién confirmó |
| `ventasVinculoNota` | Por qué quedó en revisión |

**Vincular agrega una referencia, no cambia la identidad.** El id local sigue siendo el
mismo y con él sus facturas, sus costos históricos y sus saldos. Hay una prueba que lo
fija: cuenta renglones, costos y movimientos antes y después de vincular, y compara el id.

---

## 3. La vista previa de vinculaciones

`GET /api/ventas/vinculos` (permiso `productos.gestionar`). **No escribe nada**: hay una
prueba que compara la tabla `products` completa antes y después de pedirla.

Por cada artículo local devuelve su posible correspondencia, el criterio y los reparos:

| Estado | Qué significa |
|---|---|
| `CANDIDATO` | Un solo candidato y la unidad coincide. Listo para confirmar. |
| `A_REVISAR` | Dos candidatos —el PLU apunta a uno y el código a otro—, o la unidad difiere, o el artículo está deshabilitado en Ventas. |
| `SIN_CANDIDATO` | Ningún artículo de Ventas tiene ese PLU ni ese código. |
| `VINCULADO` | Ya está atado. |

Los candidatos se buscan **por PLU y por código comercial**, nunca por nombre ni por
parecido: dos artículos que se llaman igual son dos artículos. Una coincidencia
automática **no vincula sola**; confirmarla es un acto de una persona, con permiso y
auditoría.

`GET /api/ventas/pendientes` lista lo que todavía no se puede publicar, con su motivo.

De dónde sale el maestro: hoy, de una **exportación** (`VENTAS_MAESTRO_SNAPSHOT`), porque
Ventas no tiene una ruta que lo entregue —`/api/v1/catalogo` es el de la caja y deja
afuera los artículos sin precio vigente—. El pedido de esa ruta está en
`docs/PEDIDO-A-VENTAS-MAESTRO-Y-COSTOS.md`.

---

## 4. El costo va al artículo vinculado

- El PLU que viaja sale del **artículo de Ventas**, no del código interno de Compras. Hay
  una prueba con código interno `8801` y PLU de Ventas `4103`: viaja el `4103`.
- Un artículo **sin vínculo** no se publica: queda pendiente con motivo
  `SIN_VINCULO_CON_VENTAS`. Uno **en revisión** tampoco: `VINCULO_EN_REVISION`.
- **Publicar un costo no da de alta un artículo.** Nunca.
- Cada publicación guarda a qué `ventasArticuloId` salió, por trazabilidad.
- La misma regla rige para una factura nueva y para la carga inicial de históricos.

### Los dos valores

| Valor | Qué es | En el ejemplo |
|---|---|---|
| **Comercial** (`costo`) | Neto después de bonificaciones + IVA + percepciones atribuibles | **$11.132/kg** |
| **Para margen** (`costo_margen`) | El neto del renglón, sin IVA ni percepciones | **$9.200/kg** |

El segundo viaja sólo con `VENTAS_CONTRATO_COSTO_V2=1`, apagado: `PublicacionCostoV1` es
`.strict()` y un campo de más haría que Ventas rechace el costo entero. Los dos están
calculados y guardados, así que encenderlo es una variable el día que la extensión esté
acordada. Hay una prueba que compara las cinco claves del contenido con v1 y las seis con
la extensión.

### Reintentos y costos viejos

- La clave del sobre es un **UUID v5 determinista** de (artículo, versión): reintentar
  manda la misma clave y Ventas contesta `YA_RECIBIDA`. Probado contra su receptor real.
- La carga inicial **no republica** un artículo que ya tiene costo publicado, así que un
  histórico que aparece después no puede pisar al más nuevo.
- Cuando conviven, cada versión queda con su vigencia y Ventas ordena por vigencia: una
  compra posterior sube a la versión 2 y la 1 conserva su fecha vieja.

---

## 5. El lado de Ventas, ya hecho

Lo que pedía `docs/PEDIDO-A-VENTAS-MAESTRO-Y-COSTOS.md` está implementado en la rama
`maestro-y-costos-compras` de `GiselaCampana/don-gines-ventas-caja` (pull request #6, en
borrador), y el contrato quedó escrito en `docs/contrato-compras-costos.md` de ese
repositorio:

- `GET /api/v1/articulos` — el maestro, con todos los rubros, los artículos sin precio
  vigente y los deshabilitados, paginado. Acá se lee con `pedirMaestroAVentas()`.
- `articulo_id` y `costo_margen` en el contenido del costo, los dos opcionales. Acá viajan
  con `VENTAS_CONTRATO_COSTO_V2=1`.
- `POST /api/v1/compras/eventos` — la ruta de entrada, autenticada por la **firma** del
  sobre.
- La pantalla **Costos de Compras**, con los dos valores, la unidad y la vigencia.

### El PLU se mueve, y el vínculo no

`revisarVinculosContraElMaestro()` compara cada vínculo con el maestro:

- Al artículo le cambiaron el PLU → se corrige la copia que guarda el vínculo. La
  identidad es el identificador estable; el PLU es un atributo suyo.
- El artículo ya no está en el maestro → el vínculo pasa a **revisión** y deja de
  publicar. Si además su PLU viejo hoy es de otro artículo, el motivo lo nombra: publicar
  por PLU le pondría nuestro costo a ese otro.

Y la vigencia viaja como la **medianoche argentina** del día de la factura
(`2026-12-12T03:00:00.000Z` para una factura del 12/12): con la medianoche UTC, la ficha
de propietarios la mostraba el 11.

## 6. Lo que queda para el pase siguiente

- Activación de los movimientos de Stock sobre el artículo vinculado.
- El alta rápida de Compras convertida en **solicitud a la bandeja de aprobación** de
  Gisela y Mathías. Lo que falta para eso: el contrato de alta (hoy `PublicacionProductoV1`
  **aplica** el alta en vez de pedirla), la bandeja del lado de Ventas, y en Compras una
  referencia provisional que permita facturar antes de que el alta se apruebe.
- La migración de la fuente del catálogo: de Control de Stock a Ventas.
