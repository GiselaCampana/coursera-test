# Pase coordinado: los costos de Compras en la app de propietarios

Lo que sigue es lo verificado contra el código, no lo que debería ser. Hay **un bloqueo grande**
y conviene leerlo antes que el resto.

---

## 0. El bloqueo: Ventas y Caja no arranca en producción

No es una restricción del modo `DIRECTO`: es de la aplicación entera.

```ts
// packages/configuracion/src/ambiente.ts
export const AMBIENTES_HABILITADOS = ['desarrollo', 'pruebas', 'homologacion'] as const;
// …
if (['produccion', 'producción', 'production', 'prod'].includes(normalizado)) {
  throw new AmbienteNoHabilitadoError(
    'El ambiente de producción no está habilitado. Requiere aprobación expresa del corte productivo.',
  );
}
```

Con `APP_ENV=produccion` **el servidor se niega a iniciar**. Y hay dos cercos más, en la base:

- `conexiones_integracion_ambiente CHECK (ambiente IN ('desarrollo','pruebas','homologacion'))`:
  una conexión de producción no se puede ni guardar.
- El servidor sólo admite conectar en ambientes de esa misma lista.

**Qué significa para el pase.** Si lo que ustedes usan hoy corre con `APP_ENV=homologacion`, los
costos se pueden encender ahí con lo que ya está probado, y «producción» es una etiqueta que
todavía no existe en este sistema. Si en cambio esperan un ambiente productivo de verdad, falta
el **corte productivo** de Ventas: habilitar el ambiente, abrir la restricción de la base,
revisar qué más está condicionado a la lista de ambientes —fiscal, impresión, ARCA— y aprobarlo
expresamente. Eso es una entrega aparte y no es chica.

Hace falta que me digas **con qué dirección y con qué `APP_ENV` corre la aplicación que usan**:
en el repositorio de Ventas no hay ninguna configuración de despliegue (sólo el compose local),
así que no puedo deducirlo ni inventarlo.

---

## 1. Dónde se ve, y quién puede

**Dónde:** menú **☰ Menú → Costos de Compras**. Es una sección propia, con un renglón por
artículo: los dos costos, la unidad, el rubro, la versión y desde cuándo rige.

**Quién:** la sección exige la capacidad `costos.consultar`. El rol **PROPIETARIO** tiene
`TODAS_LAS_CAPACIDADES` —así está escrito, y su descripción dice «Gisela y Mathías: exactamente
los mismos permisos superiores»—, así que **las dos cuentas actuales ya pueden**, sin tocar
nada. No hace falta crear usuarios ni cambiar contraseñas, y no lo hice.

**El celular, sí hace falta vincularlo.** Dos cosas distintas:

1. **El teléfono tiene que estar dado de alta como dispositivo** en Ventas. La primera pantalla
   de la aplicación es «Configurar este puesto» y pide el identificador del dispositivo; si ese
   identificador no existe, el ingreso no prospera.
2. **Hoy no hay forma de darlo de alta desde la aplicación.** Los dispositivos salen del
   sembrado (`apps/server/src/sembrado.ts`) y no existe ninguna ruta para crear uno. Los únicos
   móviles que hay son los dos sintéticos de prueba.

   Falta, entonces, una de dos: agregar sus dos teléfonos al sembrado como dispositivos `MOVIL`
   —un cambio de una línea cada uno, revisado y desplegado— o una pantalla de administración
   para registrarlos. Lo primero alcanza para empezar.

Un dato que juega a favor: un dispositivo `MOVIL` tiene prohibido vender y operar caja
(`PROHIBIDAS_FUERA_DE_CAJA`), pero **no** consultar costos. El teléfono sirve justo para esto.

---

## 2. Los commits, y qué permite la candidata

| Lado | Rama | Commit | CI |
| ---- | ---- | ------ | -- |
| **Ventas** | `maestro-y-costos-compras` (PR #6, borrador) | `6d20cc9` | verde |
| **Compras** | `envio-automatico-costos` | `939550f` | verde |

La rama de Compras sale de `maestro-articulos-ventas`, que sale de `entrega-compra-general-costos`,
que sale de la producción actual (`72838f1`). Lo que se mergea es la cadena entera.

**¿La candidata permite activar DIRECTO en producción? No**, y por lo dicho en el punto 0: el
modo `DIRECTO` quedó habilitado para el destino `COMPRAS`, pero sólo se puede activar en los
ambientes habilitados. Lo que falta para producción, en orden:

1. **El corte productivo de Ventas**: habilitar `produccion` en `AMBIENTES_HABILITADOS` y abrir
   `conexiones_integracion_ambiente`, con todo lo que eso arrastra. Es de Ventas y necesita tu
   aprobación expresa.
2. **Los dos teléfonos como dispositivos**, del punto 1.
3. Del lado de **Compras**, nada de código: las cuatro variables de destino, con la URL https de
   Ventas y el mismo secreto de firma.

**La recuperación de lo que quedó en revisión ya está incluida** en el commit de Compras: la
acción «volver a la cola» pide permiso y motivo, queda auditada con el estado anterior, y manda
**el mismo sobre con la misma clave**. Probada contra el receptor real: con la credencial
corregida, el costo salió y Ventas guardó **una sola versión**.

---

## 3. La primera validación, artículo por artículo

Es el circuito que ya corre en homologación, hecho con un artículo de ustedes:

1. **En Compras**, alguien con permiso de gestionar artículos abre la vista previa de vínculos,
   que propone el artículo de Ventas por PLU o por código comercial, y **confirma** el vínculo.
   El vínculo se guarda contra el **identificador estable** de Ventas, no contra el PLU.
2. **Se carga y confirma una factura** de ese artículo, como cualquier otra.
3. **Nadie manda nada**: la bandeja pasa sola y lo publica.
4. **En el teléfono**, ☰ Menú → Costos de Compras: ahí aparecen **costo comercial**, **costo para
   margen**, la **unidad** y la **vigencia**. En la prueba: $ 11.132,00/kg y $ 9.200,00/kg,
   vigente desde 12/12/2026, para una factura de 10 kg a $9.200 el kilo con IVA del 21 %.

**Publicar un costo no cambia ningún precio de venta.** Está dicho en la propia pantalla y
sostenido por el código: el receptor de costos escribe en `costos_producto` y nada más; publicar
un precio es otro circuito, que exige la aprobación de ustedes en Precios.

**Las ventas ya cerradas conservan su costo.** El costo se congela en cada renglón al confirmar
la venta, y la base **rechaza** cualquier intento de modificarlo: «Los renglones de una venta
confirmada no se modifican». Probado en homologación: una venta de un kilo congeló $ 9.200;
llegó después una versión nueva del costo y la venta siguió en $ 9.200, mientras la venta
siguiente ya usó el valor nuevo.

---

## 4. Qué costos aparecen el primer día

**Sólo los de las compras nuevas.** La bandeja se llena cuando se confirma una factura: los
costos de facturas anteriores a la activación no están anotados y no salen solos. Si el primer
día no se confirma ninguna compra de un artículo vinculado, la pantalla va a estar vacía, y eso
no es una falla.

Para ver qué más se podría cargar, la vista previa de la **carga histórica** es de sólo lectura y
ahora tiene su propia dirección en Compras (`GET /api/ventas/carga-inicial`). Trae, por artículo,
el último costo vigente con su fecha y el comprobante del que salió, y para lo que no se puede
publicar, el motivo:

```json
{
  "plu": "101",
  "descripcion": "QUESO DE MAQUINA",
  "costo": "11132.0000",
  "costoNeto": "9200.0000",
  "unidad": "KG",
  "ventasArticuloId": "04cc064e-…",
  "fecha": "2026-12-12T00:00:00.000Z",
  "comprobante": "0004-66245",
  "baseDelCosto": "COSTO_DEL_HISTORIAL",
  "pendientePor": null
}
```

Mirarla no escribe ni manda nada. **La carga histórica queda para una aprobación aparte**, como
pediste.

---

## Orden de despliegue

Primero el que recibe, después el que manda, y el envío apagado hasta el final.

1. **Ventas**: merge del PR #6 y despliegue. Hasta acá no cambia nada de lo que ustedes ven: el
   modo directo queda habilitado, sin ninguna conexión activada.
2. **Los dos teléfonos** dados de alta como dispositivos, y ustedes ingresando con sus usuarios
   de siempre. Verificar que ☰ Menú → **Costos de Compras** aparece y abre vacía.
3. **Compras**: merge y despliegue **con el envío apagado** (sin `VENTAS_CONTRATO_VERIFICADO`).
   Las facturas se confirman y los costos quedan anotados en la bandeja, sin salir.
4. **Vos o Mathías activan la conexión** en Ventas (Integraciones → COMPRAS → modo **Directo**,
   con un motivo). Queda auditada, con su punto de corte.
5. **Se enciende el envío en Compras**: `VENTAS_CONTRATO_VERIFICADO=1`. De ahí en adelante la
   bandeja empieza a vaciarse sola.
6. **La primera factura de prueba**, y mirarla en el teléfono.

## Cómo se pausa si algo falla

Tres frenos, de más suave a más tajante:

1. **Pausar la conexión en Ventas** (Integraciones → Pausar, con motivo). Ventas deja de aceptar
   y contesta que no hay conexión activa; Compras lo trata como recuperable, así que **no se
   pierde nada**: los costos se acumulan en la bandeja y salen cuando se reanuda.
2. **Apagar el envío en Compras**: quitar `VENTAS_CONTRATO_VERIFICADO` y reiniciar. La tarea
   periódica ni siquiera se programa. Los costos se siguen anotando.
3. **Dejar de anotar**: `VENTAS_PUBLICACION_COSTOS=0`. Es el más tajante y el único que hace que
   un costo no quede registrado para mandar después. No hace falta salvo que algo esté muy mal.

Ninguno de los tres toca una factura ni un precio de venta.

## Lo que tienen que hacer ustedes

1. Decirme **con qué dirección y qué `APP_ENV`** corre la aplicación que usan hoy.
2. Aprobar el **merge y el despliegue** de los dos lados.
3. Decidir sobre el **corte productivo de Ventas**, si lo que quieren es un ambiente productivo
   de verdad.
4. **Activar la conexión** en Integraciones, con su motivo: es un acto de ustedes y nadie más lo
   puede hacer.
5. Después, mirar la **vista previa de la carga histórica** y aprobar —o no— esa carga, aparte.
