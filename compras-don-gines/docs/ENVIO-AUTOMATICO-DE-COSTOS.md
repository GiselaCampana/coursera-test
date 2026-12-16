# El envío automático de costos a Ventas, en homologación

Rama de prueba: `envio-automatico-costos`, que junta el vínculo con el maestro de Ventas y la
**bandeja de salida que manda sola**. Corrida del 13/12/2026 contra las dos aplicaciones
levantadas, con datos de prueba. **No se tocó producción y no se usó ningún dato real.**

---

## 1. Qué se agregó

Confirmar una factura ya dejaba el costo anotado en `ventas_cost_publications`. Lo que faltaba
era quién lo manda. Ahora:

| Pieza                                      | Qué hace                                                                 |
| ------------------------------------------ | ------------------------------------------------------------------------ |
| `src/lib/services/ventas/transporte.ts`    | El POST a la ruta de eventos. Sin configuración no abre un socket; sólo https, salvo contra la máquina local; lo que no se sabe no se da por enviado. |
| `src/lib/services/ventas/despacho.ts`      | Recorre lo pendiente y vencido, resella la hora, firma, manda e interpreta. Reclama cada fila antes de mandarla, así dos pasadas no mandan lo mismo. |
| `src/instrumentation.ts` (+ `-node`)       | La tarea periódica: Next la llama al arrancar cada proceso y desde ahí la bandeja se vacía sola. |
| `GET/POST /api/ventas/bandeja`             | Mirar la bandeja, y pedir una pasada a mano **con la misma función** que corre sola. |

Tres reglas del despachador, y las tres son sobre lo que **no** hace:

1. **No rearma el sobre.** Se guardó al anotar y se manda tal cual, con su clave. Lo único que
   se vuelve a sellar es `emitidoEn`, porque Ventas rechaza lo emitido antes del punto de corte
   de la conexión y ese punto no se mueve.
2. **No reintenta lo que no se arregla reintentando.** Firma inválida, contrato no soportado,
   ambiente distinto, artículo inexistente: eso queda en revisión con lo que contestó Ventas.
3. **No da por enviado lo que no sabe.** Un corte o un tiempo agotado vuelve a la cola con
   espera creciente —y techo de media hora— y con la misma clave. Después de
   ocho intentos queda a la vista de una persona.

El interruptor sigue siendo el de siempre: hacen falta las cuatro variables
(`VENTAS_EVENTOS_URL`, `VENTAS_SECRETO_COMPRAS`, `VENTAS_AMBIENTE` y
`VENTAS_CONTRATO_VERIFICADO=1`). Sin eso no se programa ni el temporizador.

---

## 2. Cómo se probó

Las dos aplicaciones corriendo de verdad: Ventas en `APP_ENV=homologacion` sobre su base `_homo`
recién sembrada, y **la aplicación de Compras levantada** contra su base de homologación, con la
bandeja pasando cada 5 segundos.

> **La prueba no manda nada.** Confirma la factura y mira. El que arma el pedido, lo firma y lo
> manda es el proceso de la aplicación. Si no estuviera corriendo, estas pruebas se agotarían
> esperando, que es lo que tienen que hacer.

Las tres partes están en `tests/homologacion/envio-automatico-*.test.ts` y se corren con
`vitest.homologacion.config.ts`, que el CI no incluye.

### Caso 1 — Destino correcto, con el PLU reasignado · **pasó**

El artículo es uno que ya existía en Ventas: «Queso de máquina (PRUEBA)», PLU 101, por kilo.
Compras lo vincula por su **identificador estable**. Después, en Ventas, mueven los números: el
queso pasa a 9101 y el 101 queda para el jamón. Compras confirma la factura —12/12/2026, 10 kg a
$9.200— y **no hace nada más**.

- La bandeja mandó sola: `ENVIADO`, respuesta **`APLICADA`**, un intento.
- El costo quedó en el **queso** (PLU 9101): `11132.0000` comercial.
- El **jamón**, que hoy tiene el PLU 101, no recibió nada.

### Caso 2 — Identificador que Ventas no reconoce · **pasó**

Una ficha local vinculada a un identificador con la forma del contrato que allá no existe.

- La bandeja mandó, Ventas contestó **`EN_REVISION` / `ARTICULO_INEXISTENTE`** y la fila quedó en
  `REVISION`, **sin próximo intento** y sin fecha de envío.
- No se dio de alta ningún artículo, y el costo **no cayó** en el que tiene ese PLU.

### Caso 3 — Caída temporal y reintento · **pasó**

Con el servidor de Ventas **apagado**, Compras confirma otra factura (salame, 10 kg a $7.500).

- La bandeja insistió: tres intentos, siempre `PENDIENTE`, sin `enviadoEn` y sin respuesta.
- La espera creció entre un intento y el siguiente.
- La factura quedó confirmada igual: el envío no la arrastra.
- Con Ventas de vuelta, **la cuarta salió sola**: `ENVIADO`, `APLICADA`.
- Del otro lado quedó **una sola versión** del costo (`9075.0000` = 7.500 + 21 %), en la base y
  en la ficha. Es para lo que existe la clave determinista del sobre.

### La ficha de propietarios · **pasó**

En la pantalla **Costos de Compras** del servidor de homologación, con lo que llegó solo:

| Artículo                      | Comercial       | Para margen    | Vigente desde  |
| ----------------------------- | --------------- | -------------- | -------------- |
| Queso de máquina (PRUEBA) · PLU 9101 | $ 11.132,00/kg | $ 9.200,00/kg | **12/12/2026** |
| Salame milán (PRUEBA) · PLU 102      | $ 9.075,00/kg  | $ 7.500,00/kg | **12/12/2026** |

La vigencia es la del día de la factura en hora argentina: viaja la medianoche de Buenos Aires
(`2026-12-12T03:00:00.000Z`) y la pantalla fija ese huso.

### El registro del envío automático

Lo que dejó la aplicación de Compras en su registro, sin ningún pedido de nadie:

```
[ventas] bandeja de salida: una pasada cada 5000 ms.
[ventas] bandeja: 1 candidata(s), 1 enviada(s), 0 a reintentar, 0 a revisión.   ← caso 1
[ventas] bandeja: 1 candidata(s), 0 enviada(s), 0 a reintentar, 1 a revisión.   ← caso 2
[ventas] bandeja: 1 candidata(s), 0 enviada(s), 1 a reintentar, 0 a revisión.   ← Ventas caído
[ventas] bandeja: 1 candidata(s), 0 enviada(s), 1 a reintentar, 0 a revisión.
[ventas] bandeja: 1 candidata(s), 0 enviada(s), 1 a reintentar, 0 a revisión.
[ventas] bandeja: 1 candidata(s), 1 enviada(s), 0 a reintentar, 0 a revisión.   ← Ventas volvió
```

Y la bandeja, por fila: estado, intentos, último error, cuándo se intentó y cuándo salió.

---

## 3. De SIMULADOR a DIRECTO

Hoy Ventas **sólo admite conexiones en modo `SIMULADOR`**. Pedir otra cosa devuelve
`ADAPTADOR_REAL_NO_DISPONIBLE`: «una conexión real exige un adaptador revisado y la aprobación
expresa de Gisela o Mathías». La homologación corrió en ese modo, que para Compras **es el mismo
receptor, el mismo contrato y la misma ruta**: lo que cambia es la etiqueta de la conexión y la
política que la gobierna.

Conviene decir una cosa que el código deja clara y es fácil de pasar por alto: para el destino
`COMPRAS`, Ventas **no manda nada**; sólo recibe. No hay ningún adaptador de salida que escribir.
Por eso el pase a `DIRECTO` es, de su lado, una decisión de política con tres cambios chicos, y no
un desarrollo.

### Lo que le toca a **Ventas y Caja**

| # | Cambio | Dónde |
| - | ------ | ----- |
| 1 | **Migración**: la base tiene `CHECK ("modo" = 'SIMULADOR')` en `conexiones_integracion`. Mientras esté, ninguna conexión directa se puede guardar. | `prisma/migrations/…_contratos_informes` |
| 2 | **Admitir el modo** en la activación, hoy rechazado a mano, y mostrarlo en `modosDisponibles`. | `servicios/integraciones.ts` |
| 3 | **Límite de pedidos por minuto** en `POST /api/v1/compras/eventos`, con `429` y `Retry-After`. Es público a propósito —la credencial es la firma— y hoy no tiene ninguno. Para una red privada alcanza; para abrirla a internet, no. | `rutas/integraciones.ts` |

El pedido, con la migración escrita y listo para pegar en ese chat, está en
`docs/PEDIDO-A-VENTAS-MODO-DIRECTO.md`.

Lo que **no** hace falta tocar: el receptor, el contrato, la idempotencia ni la ficha. Todo eso ya
corrió contra los eventos de verdad.

### Lo que le toca a **Compras**

| # | Cambio | Detalle |
| - | ------ | ------- |
| 1 | **URL https** del receptor en `VENTAS_EVENTOS_URL`. El transporte rechaza `http` salvo contra la máquina local, y lo rechaza antes de abrir el socket. | configuración |
| 2 | **El mismo secreto** de firma que `INTEGRACIONES_SECRETO_FIRMA` de Ventas, cargado por variable de entorno en los dos lados y fuera del repositorio. | configuración |
| 3 | **`VENTAS_AMBIENTE` igual** al `APP_ENV` de Ventas. Si no coinciden, el sobre vuelve `AMBIENTE_DISTINTO`, y eso **no se reintenta**: queda en revisión. | configuración |
| 4 | **`VENTAS_CONTRATO_VERIFICADO=1`**, que es el interruptor del envío real, y el intervalo de la bandeja. | configuración |

Ningún cambio de código: lo que se probó acá es lo que saldría.

### Cómo lo probaríamos en homologación

1. Ventas de homologación detrás de **https** con su certificado, con la ruta de eventos expuesta
   y el límite de pedidos puesto. Compras apuntando a esa dirección.
2. Activar la conexión `COMPRAS` en modo `DIRECTO` —posible recién con la migración— y comprobar
   que la activación queda auditada con su punto de corte.
3. **Repetir estas tres partes tal cual.** Son las mismas pruebas: cambian la URL y el modo.
4. Dos casos que esta corrida no puede hacer y la directa sí:
   - **Secreto equivocado** de un lado: tiene que volver `RECHAZADA / FIRMA_INVALIDA` y la fila
     quedar en revisión **sin reintentar**, porque es un error nuestro.
   - **Límite de pedidos**: con la bandeja empujando, el límite tiene que devolver algo
     recuperable —no un rechazo definitivo— para que el costo salga en la pasada siguiente y no
     termine en revisión por estar apurado. De este lado ya está: un `429` vuelve a la cola y la
     espera de `Retry-After` se respeta si es más larga que la nuestra.
5. Recién con eso verde, decidir el encendido en producción, que es tuyo.

---

## 4. Lo que queda para tu aprobación

- El **merge** de las dos ramas.
- Cualquier **despliegue**.
- La **carga histórica** de costos.
- La **activación en producción**, y el pase a `DIRECTO`, que además necesita tu aprobación
  expresa del lado de Ventas.
