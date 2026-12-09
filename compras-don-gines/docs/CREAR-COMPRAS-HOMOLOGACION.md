# Crear `compras-homologacion`

Rama candidata: **`candidata-conjunta`**, commit **`9bcafcc`**, CI verde.
Suite completa: 2257 pruebas pasan, 6 saltean, 0 fallan.

---

## Lo primero, porque condiciona todo: yo no puedo crear el servicio

Lo verifiqué de nuevo hoy, no de memoria:

| Qué | Resultado |
| --- | --- |
| Credenciales de Render en el entorno | **ninguna.** Las dos variables que mencionan «render» son `CHROMIUM_WEBGL_RENDERER` y `CHROMIUM_WEBGL_RENDERER_FIRST`, de Chromium |
| CLI de Render | no instalado |
| `api.render.com` | **bloqueado**: el proxy contesta `CONNECT tunnel failed, response 403` |

Así que **no puedo consultar tus cuotas ni crear recursos**. El Blueprint lo
sincronizás vos. Lo que sigue es todo lo que hace falta para que ese paso sea
mecánico.

## Las cuotas: lo que sí pude medir, y el riesgo concreto

No puedo ver tu panel, pero sí puedo contar lo que este repositorio pide. **Hay
tres blueprints y cada uno declara su propia base PostgreSQL en plan free:**

| Blueprint | Servicio | Base | Plan |
| --- | --- | --- | --- |
| `deploy/vista-previa.render.yaml` | `compras-vista-previa-demo` | `compras-demo-db` | free |
| `deploy/ocr-safari.render.yaml` | `compras-ocr-safari` | `compras-ocr-safari-db` | free |
| `deploy/homologacion.render.yaml` | `compras-homologacion` | `compras-homologacion-db` | free |

**El riesgo:** el plan gratuito de Render limita cuántas bases PostgreSQL
gratuitas puede tener una cuenta, y además las caduca a los 30 días. Si ya
tenés una free en uso —la de la demo, por ejemplo— la sincronización de este
Blueprint puede ser rechazada por cuota.

No te digo el número exacto del límite a propósito: es de las cosas que Render
cambia y no lo puedo consultar desde acá. **Qué mirar antes de sincronizar**, en
tu panel: *Dashboard → PostgreSQL*, cuántas instancias free hay y si alguna está
por caducar.

Si la cuota no alcanza, las salidas son tres y **ninguna la decido yo**:

1. Borrar o dejar caducar una base free que no estés usando.
2. Pasar la base de homologación a un plan pago. **Necesita tu autorización**, y
   no la pedí.
3. Apuntar el servicio de homologación a una base que ya tengas y no sea
   productiva.

Sobre la tercera, una advertencia que sale del propio código: **no uses la base
de la demo.** El sembrado arranca con un `TRUNCATE`, y la guarda
`exigirBaseDescartable()` rechaza a propósito cualquier nombre que contenga
«demo», porque la demo está desplegada. Truncarla no sería un accidente de
laboratorio.

## Los recursos, exactamente dos

**New → Blueprint** → repo `GiselaCampana/coursera-test` → rama
**`candidata-conjunta`** → Blueprint file
**`compras-don-gines/deploy/homologacion.render.yaml`**.

| Recurso | Qué es | Plan |
| --- | --- | --- |
| `compras-homologacion` | servicio web Node, región Oregon | free |
| `compras-homologacion-db` | PostgreSQL 16, base `compras_homologacion_test` | free |

**Antes de sincronizar, mirá la lista de recursos.** Tienen que ser exactamente
esos dos. **Si aparece `compras-don-gines`, borrá el Blueprint sin
sincronizar**: estaría leyendo el archivo de producción y pasaría a administrar
el servicio productivo. Es el único riesgo real del procedimiento y es lo único
que el archivo no puede impedir solo.

## La base: qué necesito de ella

| | |
| --- | --- |
| Motor | PostgreSQL 16 |
| Nombre | **`compras_homologacion_test`** |
| Quién la crea | el Blueprint |
| Extensiones | ninguna |
| Migraciones | **36**, con `prisma migrate deploy` en el arranque |
| Datos | sintéticos, sembrados en cada arranque |

El nombre no es cosmético: el sembrador se niega a escribir una sola fila si la
base no contiene «test», «e2e» o «demo» —y «demo» está excluido aparte—. Es lo
que impide que un `DATABASE_URL` mal copiado vacíe la base equivocada.

La base de producción está en **Supabase**, se carga a mano en el panel de
`compras-don-gines`, y **este archivo no la nombra**: no puede tocarla.

## Las variables

Las fija el Blueprint:

| Variable | Valor |
| --- | --- |
| `CONTABILIDAD_EVENTOS_URL` | `https://contabilidad-don-gines-homologacion.onrender.com` — **el origen, sin ruta**: el publicador agrega `/api/v1/integraciones/eventos` |
| `CONTABILIDAD_AMBIENTE` | `homologacion` — el código lo **verifica**: con `produccion` se niega a publicar |
| `CONTABILIDAD_CUIT_COMPRADOR` | vacía a propósito |
| `CONTABILIDAD_ENVIO_INMEDIATO` | `1` |
| `SEMBRAR_IDENTIDADES_SINTETICAS` | `1` — proveedores inventados, con CUIT de dígito verificador inválido |

A mano, en el panel del servicio (`sync: false`):

| Secreto | Quién lo define |
| --- | --- |
| `CONTABILIDAD_SECRETO_COMPRAS` | **compartido con Contabilidad: tiene que ser idéntico al suyo** |
| `CONTABILIDAD_SECRETO_STOCK` | compartido con Contabilidad |
| `CONTABILIDAD_CLAVE_DE_ENVIO` | nuestra, nueva y aleatoria |

**Mínimo 32 caracteres**: el código se niega a firmar con uno más corto y el
servicio no arranca. Se copian **entre los dos paneles de Render**, nunca por
chat ni por el repositorio.

Y dos secretos **del repositorio** (Settings → Secrets and variables → Actions),
para el control diario automático: `COMPRAS_HOMOLOGACION_URL` y
`CONTABILIDAD_CLAVE_DE_ENVIO`.

## Conectar con Contabilidad, paso por paso

1. Sincronizar el Blueprint y esperar el primer despliegue.
2. Cargar los tres secretos. El de Compras **idéntico** al que tiene cargado
   Contabilidad de homologación: es lo único que falta para que el `401` que ya
   verifiqué pase a `200`.
3. **Manual Deploy → Clear build cache & deploy**, para que arranque con ellos.
4. Comprobar que vive:
   ```bash
   curl -s https://compras-homologacion.onrender.com/api/health
   ```
5. La primera factura sale **sola**: con `CONTABILIDAD_ENVIO_INMEDIATO=1`, al
   confirmar una factura sintética el envío se intenta enseguida, sin esperar a
   nadie. Entrar como la operadora de prueba, cargar una factura sintética y
   confirmarla.
6. Si hace falta empujar la cola a mano:
   ```bash
   curl -s -X POST https://compras-homologacion.onrender.com/api/integrations/contabilidad-enviar \
     -H "Authorization: Bearer $CONTABILIDAD_CLAVE_DE_ENVIO"
   ```
   La respuesta trae qué se envió, qué quedó pendiente, los controles diarios
   generados —con su sistema y su generación— y el estado de la bandeja.

### Lo que ya está verificado contra el servicio de Contabilidad

Con un sobre sintético firmado con un secreto inventado:

```
POST /api/v1/integraciones/eventos
  -> 401 {"estado":"RECHAZADO","motivo":"Firma inválida para COMPRAS."}
```

Acepta la forma del contrato y verifica la firma por sistema de origen. Falta
sólo el secreto compartido.

## Estado de tus prioridades

| Prioridad | Estado |
| --- | --- |
| Publicador de Compras | **listo**: `FACTURA_PROVEEDOR`, `NOTA_CREDITO_PROVEEDOR` |
| Publicador de Stock ERP | **listo**: `RECEPCION_APLICADA`, `SALIDA_VENTA`, `DEVOLUCION_PROVEEDOR` |
| Vínculo remito-factura en los eventos | **listo**: `contenido.vinculos`, desde `StockDeliveryLink`, con la cantidad cubierta |
| Duplicación de cantidades | **resuelta**, en los dos órdenes. Medido abajo |
| Control diario, con días sin operaciones | **listo**: control vacío, ventana de 31 días, y generación nueva por operaciones tardías |
| Vencimientos de facturas | **listo**: `dueDate` del comprobante separado de `plannedPaymentDate` |
| Pagos y anulaciones | **NO están.** Es lo único de tu lista que falta |
| Primera factura automática | **lista para ejecutarse** en cuanto el servicio exista |

### La duplicación, medida

| Escenario | Unidades que entraron | Asientos | `RECEPCION_APLICADA` | Agendas de pago |
| --- | --- | --- | --- | --- |
| remito y después factura | 10 | **1** | 2 (`APLICADA` + `EXCLUIDA`) | sólo la factura |
| factura y después remito | 10 | **1** | 2 | sólo la factura |
| entrega parcial, 4 de 10 | 10 | 2 (4 + 6) | 2 | sólo la factura |
| factura sin remito | 7 | **1** | 1 | sólo la factura |

Los dos órdenes dan lo mismo, que era el punto: no se filtra por tipo de
comprobante, porque un remito y una factura pueden ser los dos la entrada física
según cuál llegó primero. Lo que evita el duplicado es que el libro de
existencias asienta la entrada una vez.

### Pagos y anulaciones: por qué no están, y qué pasa mientras

`PAGO_PROVEEDOR` y `COMPROBANTE_ANULADO` figuran en la lista de tipos del
control diario pero **ningún código los emite**. Lo encontró Contabilidad y lo
verifiqué.

El efecto es peor que un faltante: el control filtra los tipos con cero
operaciones, así que un pago hecho hoy **no genera evento y tampoco aparece en
ningún control**. No se ve un hueco; no se ve nada.

Los datos existen —`PaymentSchedule`, `PaymentEvent`, `voidedBy`, `voidedAt`— y
es trabajo chico que **no depende de nada más**. Es lo que sigue.
