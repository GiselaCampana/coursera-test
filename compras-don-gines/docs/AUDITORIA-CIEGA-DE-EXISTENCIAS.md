# Auditoría ciega de existencias

El requerimiento, lo que ya existe y sirve, lo que hay que construir, y en qué orden.

---

## 1. La regla

**El operador y el cajero no conocen las existencias teóricas.** De ahí sale todo lo demás: el
recuento tiene que ser ciego, las tareas de recuento las piden los propietarios, y el resultado no
toca el stock definitivo hasta que un propietario lo aprueba.

La regla no es sobre la pantalla: es sobre el servidor. Cualquier camino que devuelva un saldo
esperado, una diferencia, una tolerancia o un resultado anterior —pantalla, API o exportación— es
una violación de la regla, aunque la pantalla no lo dibuje.

---

## 2. Qué ya está hecho, y por qué importa

Lo que se cerró en la entrega del perfil operativo es el **piso** de esta regla:

- El perfil operativo **ya no tiene** `stockerp.ver` ni `stockerp.recuento.preparar`. Los dos
  dejaban deducir el saldo: el primero abre mermas con saldo anterior y resultante, recuentos con
  saldo esperado y aperturas con lo contado; el segundo le devuelve la diferencia al guardar.
- Se creó `stockerp.recepcion.ver`, acotado a la bandeja de recepciones y su vista previa.
- La vista previa de una recepción **borra `saldoAnterior` y `saldoPrevisto`** para quien no tiene
  `stockerp.ver`, en el servidor, así que tampoco viajan por la API.
- Las recepciones filtran por sucursal, en las listas y al abrir una por su dirección.
- `confirmarLineaDeRecuento` comprueba el permiso de ajuste **dentro de la transacción**, contra
  la diferencia que calcula el servidor con el saldo bloqueado. Es la base de «el recuento no
  ajusta solo».

Lo que **ya existe y se reutiliza** en vez de rehacerse:

| Pieza existente | Para qué sirve acá |
|---|---|
| `stock_count_session` / `stock_count_line` | la planilla de un recuento y sus líneas |
| `abrirRecuento`, `guardarCantidadFisica`, `cerrarRecuento` | cargar lo contado |
| `confirmarLineaDeRecuento` + `stockOperation` | el ajuste con su asiento y su clave de idempotencia |
| `huellaDeRecuento`, `claveDeRecuento` | que un ajuste no se aplique dos veces |
| `auditLog` + `AUDIT_ACTIONS` | el historial de recuentos, reconteos y autorizaciones |
| Notificaciones de la aplicación de propietarios (Ventas y Caja) | las alertas push |
| Tareas de Gestión Operativa (Ventas y Caja) | el circuito donde aparece la tarea de recuento |

**Stock ERP sigue siendo la fuente de existencias y ajustes.** Ventas y Caja muestra la tarea y
entrega la notificación; no guarda inventario ni auditorías propias.

---

## 3. Lo que falta construir

### Entrega A — Solicitud de auditoría y recuento ciego (manual) — **HECHA**

Lo que quedó construido, con 24 pruebas de integración:

- `stock_audit_request` y `stock_audit_request_item`: la solicitud y su lista de artículos.
  Separadas de `stock_count_line` porque una cosa es **qué hay que contar** y otra **qué se
  contó**: si la lista viviera en las líneas, un artículo pedido y sin contar no se distinguiría
  de uno que nadie pidió.
- `stockerp.recuento.solicitar` (propietarios) y `stockerp.recuento.contar` (perfil operativo),
  con la migración que los aplica a los roles que ya existen.
- `AuditoriaParaContar`, el tipo que recibe quien cuenta: **no tiene** campos para saldo
  esperado, diferencia, resultado anterior, tolerancia ni costo. No se filtran: no existen.
- `guardarConteo` contesta `{ guardado, contados, total }`. Nunca la diferencia.
- Tres pantallas: la lista del operador, el recuento ciego y la de pedir, de los propietarios.
- Enviar **no mueve el stock**: hay pruebas que lo fijan contra el saldo y contra el libro.

Lo que se pidió y entra en las entregas siguientes:


1. **Solicitud** (propietarios): por sucursal, artículo, selección múltiple, familia, rubro o
   inventario completo; asignada a un colaborador o al turno; con fecha y horario.
2. **Tarea en la aplicación del operador**: sólo recuentos solicitados. No puede abrir uno por su
   cuenta.
3. **Pantalla de recuento ciego**: artículo, PLU, foto si existe, unidad, campo de cantidad o
   peso, observaciones y avance. **Nada más.**
4. **El corte en el servidor**: una vista del recuento para el que cuenta, que no incluye saldo
   esperado, diferencia, resultados anteriores, tolerancias, costos ni valorización. Hoy
   `LineaDeRecuento` los trae todos: hace falta una forma distinta, no un filtro en la pantalla.
   `guardarCantidadFisica` deja de devolver `diferencia`.
5. **Al enviar**: confirmación de registrado, y nada más.

### Entrega B — Tolerancias y resolución — **HECHA**

Lo que quedó construido, con 14 pruebas de dominio y 27 de integración:

- `stock_tolerance`, con alcance **artículo, familia o rubro** y las dos formas a la vez,
  porcentual y absoluta. **Gana la más específica** —artículo sobre familia, familia sobre
  rubro— y no se promedian: una tolerancia de artículo existe porque alguien miró ese artículo
  y decidió que su familia no lo describía bien.
- **Cuando están las dos formas, el margen es el mayor de los dos.** El porcentaje acompaña el
  volumen y se vuelve insignificante en las cantidades chicas; la absoluta es el piso que lo
  arregla. El 2 % de 0,30 kg son 6 gramos, menos de lo que varía una balanza.
- **No hay tolerancia universal y no se puede poner una.** Un artículo sin tolerancia definida
  cae en `SIN_TOLERANCIA`, que es un cuarto caso y no «dentro de lo normal»: la ausencia de una
  regla no funciona como permiso. Tampoco cae en «faltante», que sería inventar una merma.
- Clasificación en cuatro: dentro de tolerancia, faltante fuera de tolerancia, **sobrante
  anormal** y sin tolerancia. Un sobrante *chico*, dentro del margen, entra en «dentro de
  tolerancia»: a la balanza le erra para los dos lados. «Anormal» es lo que no entra.
- `stock_audit_resolution`, tabla aparte de la línea contada porque son dos hechos con dos
  autores y dos momentos: el colaborador contó, el propietario decidió. Guarda **la tolerancia
  aplicada, copiada**: si mañana alguien la cambia, la decisión de hoy se tiene que seguir
  pudiendo explicar.
- Cuatro decisiones, y **una sola toca el libro**: aceptar (no lo toca), pedir recuento nuevo
  (crea otra auditoría, igual de ciega), dejar en investigación, y aprobar el ajuste. Esta
  última pasa por `confirmarLineaDeRecuento`, el camino que ya existía, con su bloqueo de saldo,
  su clave de idempotencia y su asiento; y exige `stockerp.ajuste`, que es sensible. Las otras
  tres no.
- Aceptar una diferencia **fuera de tolerancia exige escribir por qué**. Dentro de tolerancia no:
  ahí la explicación ya está en la tolerancia.
- Valorización al costo vigente y al último precio aprobado, calculada al mirar y **no congelada**:
  son estimaciones para decidir, no hechos contables. Sin costo cargado el valor es `null` y no
  cero, porque un faltante que figura en cero no lo mira nadie.
- Ver todos los movimientos del artículo reutiliza `/stock-erp/movimientos`, con su propio
  permiso de lectura. No se duplicó ninguna consulta del libro.
- Dos permisos nuevos, los dos de propietarios: `stockerp.tolerancia.configurar` y
  `stockerp.recuento.resolver`, con la migración que los aplica al rol que ya existe en
  producción. **Operador y Cajero no reciben ninguno de los dos.**
- Dos pantallas: `/stock-erp/tolerancias` y `/stock-erp/diferencias` (con su detalle por
  auditoría).

### Entrega C — Alertas — **HECHA**

Lo que quedó construido, con 18 pruebas de integración:

- `stock_audit_alert`, una por línea contada, escrita **en la misma transacción** que marca la
  auditoría como enviada. No puede existir una auditoría enviada sin sus alertas: sería un
  recuento que nadie va a mirar.
- **La alerta no depende de la red.** Compras no tiene push propio: el push lo entrega Ventas y
  Caja, y el aviso le llega por la bandeja de salida que ya usan los costos, con su clave estable
  y sus reintentos. Esa salida puede estar apagada —hoy lo está—, caída o rechazando, y la alerta
  está en el tablero igual. Cuando el aviso no sale, **el motivo queda escrito** en la solicitud,
  para que «no me llegó nada» tenga respuesta y no una hipótesis.
- **Un aviso por recuento, no uno por artículo.** El sobre lleva adentro todas las diferencias con
  todo su detalle. Seis push seguidos por el mismo recuento es la forma más rápida de que dejen de
  mirarlos, y lo que ocurrió es uno solo: alguien terminó de contar y hay diferencias.
- **Una diferencia sin tolerancia definida también avisa**, marcada aparte. Si no avisara, no
  configurar una tolerancia sería la forma de no recibir alertas nunca por ese artículo.
- **Sin duplicados, y lo garantiza la base**: `lineId` es único, así que la misma línea no puede
  alertar dos veces ni reenviando; y la bandeja rechaza la misma clave, así que el aviso tampoco.
- Todos los campos que se pidieron, y **congelados**: sucursal, artículo y PLU, colaborador, fecha
  y hora, existencia esperada y física, diferencia absoluta y porcentual, tolerancia aplicable,
  faltante valorizado al costo y valor potencial de venta. Se copian en la alerta en vez de
  recalcularse: un aviso es un mensaje emitido en un momento, y su contenido es lo que se dijo
  entonces. Si el costo cambia la semana que viene, el tablero sigue mostrando lo que se avisó.
- Resolver la diferencia cierra su alerta, que **no se borra**: queda con su contenido original.
- Pantalla `/stock-erp/alertas` e indicador en el inicio de los propietarios, en rojo cuando hay
  pendientes. Una alerta que exige acordarse de entrar a mirarla es lo mismo que no tener alerta.
- Al colaborador no se le dice nada: lo que contesta el envío no nombra diferencias ni alertas.

### Entrega D — Auditorías programadas, aleatorias y por riesgo — **HECHA**

Lo que quedó construido, con 20 pruebas de dominio y 28 de integración:

- `stock_audit_schedule`: sucursal (o todas), alcance por familia, rubro, artículos elegidos o
  inventario completo, cuántos artículos por vez, frecuencia, días en los que puede caer, franja
  horaria, plazo máximo y responsable. Selección **fija, aleatoria o por riesgo**.
- **La hora exacta no se configura: se sortea** dentro de la franja, distinta cada día, derivada
  de un hash del programa y la fecha. Y **el día de un programa semanal cambia** de una semana a
  la otra. Una auditoría que cae siempre el martes a las nueve deja de serlo a la tercera semana:
  el que quiera que le dé bien acomoda la góndola el lunes.
- El sorteo es **impredecible desde la góndola pero estable para el servidor**: el reloj corre
  muchas veces por día y la hora no puede cambiar en cada pasada, o la tarea aparecería en el
  primer disparo que tuviera suerte.
- `stock_audit_schedule_run`, con `(programa, fecha)` único: **el reloj se puede llamar cien
  veces por día** y cada programa planifica una ocurrencia y genera una auditoría.
- **Sugerencias por riesgo**: diferencias recurrentes (peso 0,5), plata perdida (0,3) y plata
  parada en góndola (0,2). El puntaje se devuelve con la fila: un «auditá esto» sin decir por qué
  no se usa dos veces. Un sobrante **no** cancela un faltante.
- **El que cuenta no sabe nada.** No tiene permiso para leer ningún programa, y lo que recibe es
  una tarea idéntica a una pedida a mano: sin nombre de programa, sin frecuencia, sin criterio.
  Hay pruebas que revisan el objeto serializado entero.
- `stock_audit_incident`, tabla aparte de las alertas: **auditoría incumplida**, **recuento fuera
  de plazo** y **diferencia recurrente**, cada uno con su clave única, así que el detector corre
  cada hora sin que una auditoría vencida genere veinticuatro avisos.
- **Tablero gerencial**: cumplimiento en plazo, pérdidas al costo y a precio de venta, evolución
  mes a mes, las peores sucursales y los artículos que más se pierden. Los meses vacíos aparecen
  igual, porque un mes sin auditorías es un dato.
- El reloj lo despierta `GET/POST /api/stock-erp/reloj-de-auditorias` con su propia clave, igual
  que el envío a Contabilidad y por el mismo motivo: Render corre una aplicación web y no hay
  proceso de fondo. **Si nadie lo llama, no pasa nada malo**: los programas no corren y las
  auditorías pedidas a mano siguen funcionando.
- Un permiso nuevo, `stockerp.auditoria.programar`, sólo para propietarios.

**Nada de esto duplica el recuento ciego.** Un programa no es otra forma de contar: es otra forma
de pedir. Crea la solicitud con `solicitarAuditoria`, el mismo camino que usa un propietario desde
la pantalla, y de ahí en adelante son las entregas A, B y C.

Las programadas usan **el mismo circuito** de recuento ciego y aprobación. No se duplica nada.

---

## 4. Orden

Primero A, después B, después C, al final D. Es el orden que pidieron los propietarios —manual
antes que automático— y además es el que deja cada entrega utilizable sola: con A ya se puede
auditar a ciegas a mano; B hace que la diferencia signifique algo; C avisa sin que haya que
mirar; D deja de depender de que alguien se acuerde.

---

## 5. Lo que hay que mirar con lupa en cada entrega

- **Ningún camino devuelve el saldo esperado al que cuenta.** Se prueba sobre el objeto entero
  serializado, no campo por campo: un campo nuevo con el saldo adentro no se nota en una lista de
  campos esperados. Así apareció la fuga de `saldoAnterior` en la vista previa de recepción.
- **Enviar un recuento no mueve el stock.** Nunca, por ningún camino.
- **Una alerta por recuento**, aunque el push se reintente.
- **Las tolerancias no se inventan**: sin tolerancia configurada, la diferencia es «sin
  clasificar», no «dentro de lo normal».
