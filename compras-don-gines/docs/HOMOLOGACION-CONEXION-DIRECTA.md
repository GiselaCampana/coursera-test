# La conexión directa, probada en homologación

Corrida del 13/12/2026, con las dos aplicaciones reales y datos de prueba. **No se tocó
producción y no se usó ningún dato real.**

| Lado        | Commit    | Rama                      |
| ----------- | --------- | ------------------------- |
| **Compras** | `bdfb9d3` | `envio-automatico-costos` |
| **Ventas**  | `6d20cc9` | `maestro-y-costos-compras` (PR #6, borrador) |

---

## El montaje

Lo único que cambió respecto de la corrida anterior es **cómo se conectan**:

1. **Ventas detrás de https.** Un certificado propio para `localhost` y una terminación TLS
   delante del servidor. No es un detalle de forma: el transporte de Compras **rechaza `http`**
   salvo contra la máquina local, así que sin esto la prueba habría pasado por esa excepción y
   no por el camino de verdad. Compras confía en ese certificado por `NODE_EXTRA_CA_CERTS`,
   que es lo mismo que va a hacer falta el día que el certificado sea el real.
2. **La conexión activada en modo `DIRECTO`**, por la ruta de siempre y con su motivo. El
   servidor ofrece `['SIMULADOR', 'DIRECTO']` para COMPRAS y `['SIMULADOR']` para los otros dos.
   Quedó guardada como `DIRECTO`, con su punto de corte, y **auditada como `DIRECTO`**.
3. La aplicación de Compras apuntando a `https://localhost:3443/api/v1/compras/eventos`, con la
   bandeja pasando cada 5 segundos.

---

## Los casos, y qué contestó cada uno

### Las tres partes del envío automático · **pasaron**

Las mismas pruebas de la corrida anterior, sin tocarles una línea: sólo cambió la dirección.

| Parte | Qué mide | Resultado |
| ----- | -------- | --------- |
| 1 · Destino | Con el PLU reasignado, el costo sigue al identificador estable; un identificador que Ventas no reconoce queda en revisión | `APLICADA` en el artículo correcto; `EN_REVISION / ARTICULO_INEXISTENTE` para el otro |
| 2 · Caída | Con Ventas apagado, la bandeja insiste sin dar por enviado | tres intentos, siempre `PENDIENTE`, espera creciente |
| 3 · Recuperación | Vuelve y la bandeja sale sola | `APLICADA` al cuarto intento, **una sola versión** del costo |

### Caso 4 — El secreto no coincide · **pasó**

Es el error de configuración más fácil de cometer el día que se conecta de verdad: dos tableros,
dos variables. Con la aplicación de Compras levantada con **otro secreto**:

- Ventas contestó `RECHAZADA / FIRMA_INVALIDA`.
- La fila quedó **en revisión con un solo intento**, sin próximo intento y sin fecha de envío. No
  insistió seis veces contra un problema que no se arregla insistiendo.
- Del otro lado **no quedó nada**: ni el costo, ni la clave de idempotencia ocupada. Así que el
  mismo costo entra entero una vez corregido el secreto.

### Caso 5 — El límite de pedidos · **pasó**

Con Ventas levantado con una ráfaga de dos (`COMPRAS_EVENTOS_RAFAGA=2`) y cuatro facturas
seguidas del mismo artículo, una sola pasada de la bandeja se pasa del límite:

```
[ventas] bandeja: 4 candidata(s), 2 enviada(s), 2 a reintentar, 0 a revisión.
[ventas] bandeja: 2 candidata(s), 2 enviada(s), 0 a reintentar, 0 a revisión.
```

- Lo que se pasó volvió **a la cola**, con el motivo «Ventas pidió esperar», y **ninguna** terminó
  en revisión por estar apurada.
- Salieron en la pasada siguiente: las versiones 3 y 4 con dos intentos cada una.
- Del otro lado quedaron **las cuatro versiones, una sola vez cada una**.

### La bandeja, al final de todo

| Artículo | Versión | Estado | Intentos | Respuesta |
| -------- | ------- | ------ | -------- | --------- |
| 101 (queso de máquina) | 1 | ENVIADO | 1 | `APLICADA` |
| 7777 (sin maestro) | 1 | REVISION | 1 | `EN_REVISION` · `ARTICULO_INEXISTENTE` |
| 8102 (salame) | 1 | ENVIADO | 4 | `APLICADA` (tres intentos durante la caída) |
| 8103 (mortadela) | 1 | REVISION | 1 | `RECHAZADA: FIRMA_INVALIDA` |
| 8105 (pategrás) | 1 y 2 | ENVIADO | 1 | `APLICADA` |
| 8105 (pategrás) | 3 y 4 | ENVIADO | 2 | `APLICADA` (pasaron por el límite) |

Y la ficha de propietarios, en el mismo servidor, muestra lo que llegó: el pategrás en su
**versión 4** a $ 8.833,00/kg comercial y $ 7.300,00/kg para margen, vigente desde **12/12/2026**.

---

## Lo que esta corrida dejó anotado

1. **Una fila en revisión no vuelve sola a la cola** —está bien que no se reintente: si la firma
   estaba mal, insistir no la arregla—, **y ahora hay cómo devolverla a mano.** La acción «volver
   a la cola» pide permiso y motivo, queda auditada con el estado anterior, y manda **el mismo
   sobre con la misma clave**: probado de punta a punta, con la credencial corregida, Ventas
   aplicó **una sola versión** del costo (`envio-automatico-6-volver-a-la-cola.test.ts`).
2. **El límite es por proceso.** Con varias instancias de Ventas, el límite efectivo se multiplica
   por la cantidad. Alcanza para que nadie haga trabajar al servidor de arriba; un límite
   compartido es otra cosa y necesita dónde guardarlo.
3. **El certificado.** Acá es propio y dura una semana. En homologación de verdad y en producción
   es el del servidor, y lo que Compras necesita es confiar en esa cadena: si el certificado no
   verifica, el transporte **no abre el socket** y la bandeja lo trata como recuperable, así que
   no se pierde nada, pero tampoco sale.

## Lo que sigue esperando tu aprobación

El merge, cualquier despliegue, la carga histórica y la activación en producción. Nada de esto
salió de los entornos aislados: la conexión directa que se activó es la de la base de
homologación, contra un servidor local y con datos sintéticos.
