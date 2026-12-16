# Homologación con Ventas y Caja — las dos aplicaciones, datos de prueba

Corrida del 12/12/2026. **No se tocó producción y no se usó ningún dato real.**

| Lado        | Commit    | Rama                       | CI                                                                                   |
| ----------- | --------- | -------------------------- | ------------------------------------------------------------------------------------ |
| **Compras** | `857dd76` | `maestro-articulos-ventas` | [49029840108](https://github.com/GiselaCampana/coursera-test/actions/runs/49029840108) |
| **Ventas**  | `56cf3c3` | `maestro-y-costos-compras` | [49029139019](https://github.com/GiselaCampana/don-gines-ventas-caja/actions/runs/49029139019) |

El de Ventas es el pull request **#6**, en borrador.

---

## Cómo se levanta

**Ventas**, en su repositorio, con una base propia terminada en `_homo`:

```bash
APP_ENV=homologacion
DATABASE_URL=postgresql://…/ventas_caja_homo
HOMOLOGACION_DB_HOSTS_PERMITIDOS=localhost
SERVER_PORT=3100
INTEGRACIONES_SECRETO_FIRMA=<32 caracteres o más>
SEMILLA_CLAVE_USUARIOS_PRUEBA=<10 caracteres o más>

pnpm db:migrar && pnpm db:semilla
pnpm --filter @dgvc/server exec tsx src/servidor.ts
```

Después, con la sesión de la propietaria sintética, se abre la conexión con Compras
(`POST /api/v1/integraciones/conexiones`, destino `COMPRAS`). **Sin conexión activa Ventas no
recibe nada**, y el punto de corte de esa conexión es desde cuándo acepta eventos.

**Compras**, con su propia base y apuntando a ese servidor:

```bash
VENTAS_AMBIENTE=homologacion
VENTAS_EVENTOS_URL=http://127.0.0.1:3100/api/v1/compras/eventos
VENTAS_SECRETO_COMPRAS=<el mismo secreto de firma>
VENTAS_CONTRATO_VERIFICADO=1
VENTAS_CONTRATO_COSTO_V2=1
VENTAS_MAESTRO_URL=http://127.0.0.1:3100/api/v1/articulos
VENTAS_MAESTRO_TOKEN=<token de una sesión con catalogo.maestro_consultar>
VENTAS_MAESTRO_DISPOSITIVO=movil-prueba-a

npx vitest run --config vitest.homologacion.config.ts
```

Sin esas variables la prueba **se saltea entera**, así que no corre en el CI, que no tiene
ningún Ventas levantado.

> **La base de Ventas tiene que arrancar recién sembrada.** Sus registros de integración son
> de sólo agregado —un disparador de la base impide borrarlos— así que un costo de una corrida
> anterior hace que la versión 1 vuelva como `IGNORADA_VERSION_ANTERIOR`, que es la respuesta
> correcta a un evento repetido y no lo que la prueba quiere medir.

---

## Qué se probó, y qué contestó Ventas

El artículo es uno que **ya existía** en Ventas: «Queso de máquina (PRUEBA)», PLU 101, por kilo.

1. **Compras lee el maestro por su ruta.** `GET /api/v1/articulos`, autenticado, paginado, con
   el identificador estable de cada artículo.
2. **Vincula por ese identificador.** La vista previa lo propone por PLU, con la unidad
   coincidente, y una persona lo confirma. El id local, las facturas y los costos quedan
   intactos.
3. **En Ventas se mueven los PLU**: al queso le ponen el 9101 y el 101 pasa a ser del jamón.
   Compras publica con la copia vieja del número —el 101— y el identificador del artículo.
   - El costo llegó al **queso**: `APLICADA`, y su ficha muestra una versión con
     `11132.0000` y `9200.0000`.
   - El **jamón**, que hoy tiene el PLU 101, **no recibió nada**.
4. **Reenvío del mismo evento**: `YA_RECIBIDA`. Una sola versión, ningún artículo nuevo.
5. **El vínculo se corrige** contra el maestro: el PLU guardado pasa a 9101 y el vínculo sigue
   siendo el mismo.
6. **En la duda no se manda.** Un artículo local vinculado a un identificador que Ventas ya no
   tiene, y cuyo PLU viejo hoy es de otro artículo, queda `EN_REVISION` con el motivo escrito
   —nombra al artículo que hoy tiene ese número— y su factura **no publica ningún costo**.

La factura de la prueba: 12/12/2026, 10 kg a $9.200 el kilo, IVA 21 %. Lo que viajó:

```json
{
  "plu": 101,
  "articulo_id": "<el del queso>",
  "version": 1,
  "costo": "11132.0000",
  "costo_margen": "9200.0000",
  "marcaje_previsto": null,
  "vigente_desde": "2026-12-12T03:00:00.000Z"
}
```

## La ficha de propietarios

La captura está en el repositorio de Ventas, que es donde vive esa pantalla:
`docs/capturas/costos-de-compras/homologacion-punta-a-punta.png`. Acá no, porque
`docs/capturas/` está fuera del control de versiones a propósito: es donde quedan las
fotos de comprobantes reales.

Es la pantalla **Costos de Compras** del servidor de homologación, con lo que mandó
Compras.

- Queso de máquina (PRUEBA) · **PLU 9101** —el nuevo, que es la prueba de que el costo siguió
  al artículo y no al número—.
- **vigente desde 12/12/2026**, el día de la factura.
- Costo comercial **$ 11.132,00/kg** · Costo para margen **$ 9.200,00/kg**.

## La venta, con la caja abierta

Hecha desde la pantalla de la caja del mismo servidor, no por API: la cajera sintética entra
en la PC de Villa Pueyrredón, abre el turno con el conteo ciego del fondo, elige el vendedor de
línea, carga **un kilo** del queso a mano y cobra con ticket.

| Venta         | Cuándo                        | Costo congelado  | Versión | Comercial al lado |
| ------------- | ----------------------------- | ---------------- | ------- | ----------------- |
| `PUE-1-0002`  | con la versión 1 vigente      | **$ 9.200,0000** | 1       | $ 11.132,0000     |
| `PUE-1-0003`  | después de llegar la versión 2 | **$ 10.000,0000** | 2       | $ 12.100,0000     |

Entre las dos, Compras confirmó una segunda factura —10 kg a $10.000 el kilo— y la mandó por la
misma ruta: `APLICADA`, versión 2, y la ficha pasó a mostrar las dos versiones con la nueva
primero (`costo-nuevo.test.ts`).

Lo que importa de esa tabla:

- La venta congela el **costo para margen**, no el comercial. Con 1 kg a $12.300 el neto es
  $9.657,02, así que la ganancia bruta es $457,02 y no −$1.474,98, que es lo que daría con el
  comercial.
- **La venta cerrada conserva el suyo.** `PUE-1-0002` siguió en $9.200 después de que entrara
  la versión 2, y un `UPDATE` directo contra la base la rebota: «Los renglones de una venta
  confirmada no se modifican».
- El renglón guarda **los dos** valores: `costoUnitario` 9.200 y `costoComercial` 11.132.

Captura: `docs/capturas/costos-de-compras/homologacion-venta.png`, en el repositorio de Ventas.

## Lo que esta corrida no cubre

- **El envío automático.** Acá el sobre anotado se manda desde la prueba, con las mismas
  funciones del contrato. La bandeja de salida que lo manda sola está en la línea de
  `candidata-movil` y llega con la convergencia.

## Lo que queda bloqueado, y por quién

- **La conexión real.** Ventas sólo admite conexiones en modo `SIMULADOR`: pedir `DIRECTO`
  devuelve `ADAPTADOR_REAL_NO_DISPONIBLE`, «una conexión real exige un adaptador revisado y la
  aprobación expresa de Gisela o Mathías». La homologación corrió en modo simulador, que es el
  mismo receptor y el mismo contrato.
- **La ruta de entrada no tiene límite de pedidos por minuto.** Para una red privada alcanza;
  para abrirla a internet hay que ponerle uno.
- **El envío real de Compras sigue apagado** fuera de esta prueba, y la carga inicial de costos
  históricos, el merge y cualquier despliegue esperan tu aprobación.
