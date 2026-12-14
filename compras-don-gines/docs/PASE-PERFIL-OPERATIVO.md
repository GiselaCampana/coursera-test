# Pase a producción: perfil operativo y separación de permisos

Qué entra, cómo se despliega en `compras.dongines.com.ar`, cómo se comprueba que quedó bien y
cómo se vuelve atrás. Es el mismo procedimiento de siempre en Render; lo que cambia es que esta
vez hay una migración que **toca roles que ya existen**, y eso merece su propia comprobación.

---

## 1. Qué entra

**Dos experiencias distintas, separadas en la pantalla y en el servidor.**

- **Perfil operativo** (Operador, Cajero): inicio propio, con «Fotografiar factura o remito» como
  primera acción, las cargas sin terminar, cuántos comprobantes tiene a revisar y cuánta
  mercadería para recibir. Nada de pagos, precios, informes, costos, marcajes, rentabilidad ni
  administración.
- **Perfil de propietarios**: el tablero completo, como estaba.

**Lo que el servidor cierra**, no sólo el menú:

| Camino | Antes | Ahora |
|---|---|---|
| `/admin` y `/admin/compras` | entraba cualquiera con sesión | vuelve al inicio sin permiso administrativo |
| `/pagos`, `/precios`, `/compras` | ya redirigían | igual |
| `listPayments` (agenda de pagos) | **sin control de permiso** | exige `pagos.ver` |
| `GET /api/proveedores/{id}/facturas` | **cualquier usuario, las tres sucursales** | exige `comprobantes.ver` y filtra por sucursal |
| Recepciones (listas y vista previa) | **sin filtro de sucursal** | filtradas; la de otra sucursal contesta «no existe» |
| Vista previa de recepción | mostraba el saldo del libro a todos | sin `stockerp.ver` viaja sin saldo |

**Permisos.** El Operador pierde `pagos.ver`, `precios.ver` y `reportes.ver`, y gana los tres de
recepción: `stockerp.recepcion.ver` (nuevo), `stockerp.recepcion.preparar` y
`stockerp.recepcion.confirmar`. Se crea el rol **Cajero** con esos mismos seis permisos.
Administrador y Supervisor no se tocan.

**Por qué `stockerp.recepcion.ver` y no `stockerp.ver`.** `stockerp.ver` abre el módulo entero, y
ahí adentro están las existencias teóricas: las mermas vienen con su saldo anterior y su saldo
resultante, los recuentos con su saldo esperado y su diferencia, las aperturas con lo contado. El
que recibe hoy es el que cuenta mañana: si ve el saldo, el recuento deja de ser ciego. El permiso
nuevo abre sólo la bandeja de recepciones y su vista previa.

**La vista previa de una recepción tampoco muestra el saldo** a quien no tiene `stockerp.ver`:
los campos `saldoAnterior` y `saldoPrevisto` se borran en el servidor, así que no viajan por la
API ni aparecen en ninguna exportación. Controlar contra el remito no los necesita.

**Recuentos.** Responder una línea de recuento pasa a pedir `stockerp.recuento.preparar`; el
permiso de ajuste se exige **dentro de la transacción** y sólo si el servidor ve una diferencia
real contra el saldo que tiene bloqueado. Ninguno de los dos es del perfil operativo en esta
entrega: contar vuelve a ser suyo cuando exista el circuito de auditoría ciega.

---

## 2. La migración

`20261214010000_perfil_operativo`. Dos sentencias:

1. `UPDATE "roles" … WHERE "code" = 'OPERADOR'`: le saca lo económico y le agrega lo operativo.
2. `INSERT … SELECT … WHERE NOT EXISTS`: crea el rol Cajero si falta.

No borra roles, **no toca ningún usuario**, no cambia ninguna otra asignación y es idempotente:
correrla dos veces deja exactamente lo mismo. Un rol propio creado desde Configuración → Roles
queda como está.

> **Por qué hace falta.** La semilla hace `upsert` con `update: {}`: no toca los roles que ya
> existen. Sin esta migración, una base andando le seguiría dando al Operador `pagos.ver` y
> `reportes.ver`, y las pantallas económicas lo seguirían dejando entrar escribiendo la dirección.

---

## 3. Antes de desplegar

- [ ] **Respaldo de la base tomado y verificado.** No alcanza con que el proveedor diga que lo
      hizo: hay que poder listarlo y saber de qué hora es.
- [ ] CI verde sobre el commit exacto que se va a desplegar.
- [ ] Anotar el commit que está corriendo hoy, para poder volver: se lee en
      **Más → Diagnóstico** o en `GET /api/version`.

---

## 4. Desplegar

Render despliega solo lo que haya en la rama `compras-don-gines-deploy`, y corre
`prisma migrate deploy` y la semilla en cada despliegue.

```bash
# 1. Traer la candidata, ya con CI verde.
git fetch origin compras-release-candidate

# 2. Llevar la rama de despliegue a ese commit exacto.
git push origin <SHA>:refs/heads/compras-don-gines-deploy
```

Render arranca el despliegue solo. Mientras compila, la versión vieja sigue sirviendo.

---

## 5. Comprobar que quedó bien

1. **La versión.** `GET /api/version` tiene que contestar el commit desplegado.
2. **Los permisos llegaron a los usuarios que ya existían.** Entrar como propietaria a
   Configuración → Roles y ver que Operador quedó con los seis permisos (tres de comprobantes y
   tres de recepción), sin `pagos.ver`, `precios.ver`, `reportes.ver` ni `stockerp.ver`, y que el
   rol Cajero existe.
3. **El perfil operativo.** Entrar con un usuario operativo: tiene que caer en el inicio
   operativo, con «Fotografiar factura o remito» arriba y sin «Pagos» ni «Más» en la barra.
4. **El cierre del servidor.** Con ese mismo usuario, escribir a mano `/admin`, `/pagos`,
   `/precios` y `/compras`: las cuatro tienen que devolver al inicio.
5. **El alcance por sucursal.** Con ese usuario, `/comprobantes` muestra sólo los de su local.
6. **Los propietarios.** Entrar como propietaria y abrir Pagos, Precios y Compras: tienen que
   seguir funcionando igual que antes.
7. **Los datos.** Contar comprobantes y proveedores antes y después: el mismo número.

---

## 6. Volver atrás

**Si el problema es el código**, se vuelve igual que se fue: empujando a
`compras-don-gines-deploy` el commit anterior anotado en el paso 3.

```bash
git push origin <SHA-anterior>:refs/heads/compras-don-gines-deploy --force-with-lease
```

**Si además hay que devolver los permisos**, está el guion
`prisma/rollback/20261214010000_perfil_operativo.sql`: deja el Operador como estaba y borra el rol
Cajero **sólo si todavía no tiene ningún usuario**. Si alguien ya se lo asignó a una persona, el
guion lo dice y no lo toca: borrarlo la dejaría sin rol y sin poder entrar.

Las demás migraciones de esta entrega no borran ninguna tabla ni ninguna columna, así que volver
el código atrás no pierde datos. La única columna nueva obligatoria
(`document_items.quantityFromPrint`) trae valor por defecto.
