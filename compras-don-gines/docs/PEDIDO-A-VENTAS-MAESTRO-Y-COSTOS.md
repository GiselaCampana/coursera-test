# Pedido a Ventas y Caja — maestro de artículos y los dos costos

> **Estado: contestado y hecho.** Las tres cosas de abajo están implementadas del lado de
> Ventas, en la rama `maestro-y-costos-compras` del repositorio
> `GiselaCampana/don-gines-ventas-caja` (pull request #6, en borrador). El contrato
> acordado quedó escrito en `docs/contrato-compras-costos.md` de ese repositorio. Lo que
> se agregó además, y no estaba en este pedido:
>
> - `articulo_id` en el contenido del costo: el destino lo decide el **identificador
>   estable**, no el PLU, que se cambia y se reasigna. Sin él, un costo puede llegar al
>   artículo equivocado.
> - `POST /api/v1/compras/eventos`: la ruta de entrada. El receptor existía pero sólo lo
>   alcanzaba el simulador, así que no había por dónde publicar de verdad.
> - La vigencia se manda como la **medianoche argentina** del día de la factura, y la
>   pantalla fija ese huso. Antes se veía un día antes.
>
> Este documento queda como el pedido original, para leer qué se pidió y por qué.

Para pegar en el chat de Ventas y Caja. Son **tres cosas**: una ruta de lectura, una
extensión del contrato de costos y una pantalla. Nada de esto cambia un precio de venta.

Contexto, en una línea: Compras ya publica costos con `compras.catalogo` v1 y los probó
contra el receptor real, pero no puede resolver **a qué artículo** publicárselos sin leer
el maestro, y el contrato tiene un solo campo de costo para dos usos distintos.

---

## 1. Una ruta para leer el maestro de artículos

**Qué falta.** No hay de dónde pedir el maestro. `GET /api/v1/catalogo` es el de la caja:
pide `VENTA_REGISTRAR`, va por sucursal, trae precios, medios de pago y tiendas, y **deja
afuera todo artículo sin precio vigente**. Para vincular hace falta la lista completa,
incluidos los que todavía no tienen precio.

**Lo que pedimos.**

```
GET /api/v1/articulos?desde=<ISO opcional>&cursor=<opaco>
Capacidad: una de lectura de catálogo (no la de vender)
```

```json
{
  "articulos": [
    {
      "id": "0f3c…",                    // el identificador estable, el que vamos a guardar
      "plu": 4101,
      "descripcion": "Longaniza corta",
      "unidad": "KG",                    // KG | UNIT
      "codigos": ["7790001000011"],      // los comerciales
      "familiaComercial": "Fiambres",
      "habilitado": true,
      "actualizadoEn": "2026-12-12T10:00:00.000Z"
    }
  ],
  "cursor": null
}
```

**Por qué el identificador estable y no el PLU.** El PLU nos sirve para *encontrar* el
candidato; para *referirnos* al artículo queremos el id, que no cambia aunque mañana
cambie el número. Si el contrato de costos sigue publicando por PLU, lo resolvemos desde
el artículo vinculado, no desde nuestro código interno.

**Mientras tanto** alcanza con una exportación: el mismo JSON de arriba en un archivo.
Compras ya lo lee así (`VENTAS_MAESTRO_SNAPSHOT`) y la vista previa de vinculación
funciona con eso, sin escribir nada.

---

## 2. Los dos costos, en el mismo artículo

**El problema, medido.** `PublicacionCostoV1` tiene un campo `costo` y es `.strict()`. Ese
mismo campo se usa para dos cosas que piden números distintos:

| Uso | Número correcto | En el ejemplo probado |
|---|---|---|
| La ficha de propietarios: qué costó traer el artículo | **comercial**: neto después de bonificaciones + IVA + percepciones atribuibles | **$11.132/kg** |
| `congelarRenglones` → «ganancia bruta = venta **neta** − costo» | **neto**: sin IVA ni percepciones | **$9.200/kg** |

Publicar uno solo deja al otro mal. Con el comercial, el margen sale 21 % más chico del
que es; con el neto, la ficha muestra menos de lo que costó.

**Lo que pedimos**, en orden de preferencia:

**a) Extensión compatible de v1** — un campo nullable más:

```ts
export const PublicacionCostoV1 = z.object({
  plu: z.number().int().min(1).max(99999),
  version: z.number().int().min(1),
  costo: Importe4,                      // comercial: con IVA y percepciones
  costo_margen: Importe4.nullable().optional(),  // neto, sin IVA ni percepciones
  marcaje_previsto: …,
  vigente_desde: z.string(),
}).strict();
```

**b) `compras.catalogo` v2** con los dos campos, si prefieren versionar.

Compras ya calcula y guarda los dos valores, y los manda juntos en cuanto el receptor los
acepte: hoy el segundo viaja sólo con `VENTAS_CONTRATO_COSTO_V2=1`, apagado, porque con
`.strict()` un campo de más hace que rechacen el costo entero.

**Del lado de Ventas haría falta**, además del esquema:

- Guardar `costo_margen` junto a `costo` en `costos_producto`.
- Que la ficha del artículo lea el **comercial** y que `congelarRenglones` /
  «ganancia bruta» lean el **de margen**, con una regla explícita para el costo viejo que
  no lo traiga.
- Confirmar la **base exacta** del de margen: hoy mandamos el neto del renglón después de
  bonificaciones. Si para su cálculo tienen que entrar las percepciones, decímelo y lo
  cambiamos de este lado.

---

## 3. La pantalla de la ficha de propietarios

Hoy el costo publicado **se puede leer pero no se puede ver**: existe
`GET /api/v1/compras/costos/:plu` con capacidad `COSTOS_CONSULTAR`, y ninguna pantalla de
`apps/pos` lo consume. Gisela y Mathías no tienen dónde mirarlo.

**Lo que pedimos**: en la ficha del artículo, un bloque «Costos de Compras» con, por cada
versión y ordenado por vigencia descendente:

| Campo | De dónde sale |
|---|---|
| Costo comercial | `costo` |
| Costo para margen | `costo_margen` (cuando exista) |
| Unidad | la del artículo en el maestro |
| Vigente desde | `vigente_desde` |
| Versión | `version` |
| Marcaje previsto | `marcaje_previsto`, hoy nulo |

Con eso la ficha contesta sola la pregunta que importa: **cuánto costó y desde cuándo**.

---

## 4. Lo que no cambia

- **Ningún costo publicado cambia un precio de venta.** Ni el comercial ni el de margen.
  El precio lo publica Ventas con la aprobación de Gisela o Mathías, como ahora.
- **Publicar un costo no da de alta un artículo.** Si el artículo no existe en el maestro,
  Compras no publica: lo deja a la vista como pendiente de vinculación. El alta desde
  Compras —como solicitud a la bandeja de aprobación— queda para el pase siguiente.
- **El punto de corte de la conexión** sigue mandando: fijarlo **antes** de encender el
  envío. Lo emitido antes vuelve con `ANTERIOR_AL_PUNTO_DE_CORTE`, y el punto no se puede
  mover después (lo impide un disparador en su base).

---

## 5. Lo que ya está probado de este lado

- Los sobres de Compras entran en el receptor real: `APLICADA`, y el reenvío del mismo
  sobre vuelve `YA_RECIBIDA`. La clave es un UUID v5 determinista de (artículo, versión),
  así que un reintento no duplica.
- La ficha del artículo, leída de `GET /api/v1/compras/costos/:plu`, muestra el costo
  comercial con su vigencia.
- Un costo más viejo que llega después **no pisa** al más nuevo: cada versión queda con su
  vigencia y Ventas ordena por vigencia.
