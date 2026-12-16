# Pedido a Ventas y Caja — la conexión en modo DIRECTO para Compras

Para pegar en el chat de Ventas y Caja. Es **una migración y dos cambios chicos**. No toca el
contrato, ni el receptor, ni la idempotencia, ni la ficha: todo eso ya corrió contra los eventos
de verdad en la homologación del envío automático.

**Esto no enciende nada.** Habilita que la conexión se pueda activar en modo `DIRECTO`; activarla
sigue siendo un acto expreso de Gisela o Mathías, con su punto de corte y su auditoría, como hoy.

---

## Por qué hace falta

Compras ya manda los costos solo: confirmar una factura los anota, y una tarea periódica los
despacha, reintenta lo recuperable y deja en revisión lo que no se arregla insistiendo. En
homologación eso corrió contra el receptor real de Ventas, por `POST /api/v1/compras/eventos`.

Lo que falta es poder decir que la conexión **es** la real. Hoy Ventas sólo admite `SIMULADOR`, y
el freno está en tres capas:

| Capa | Dónde | Qué dice |
| ---- | ----- | -------- |
| Base | `migrations/20261023000000_contratos_informes` | `CONSTRAINT "conexiones_integracion_modo" CHECK ("modo" = 'SIMULADOR')` |
| Servicio | `servicios/integraciones.ts`, en `activar` | `ADAPTADOR_REAL_NO_DISPONIBLE`: «una conexión real exige un adaptador revisado y la aprobación expresa de Gisela o Mathías» |
| Listado | `servicios/integraciones.ts`, `modosDisponibles: ['SIMULADOR']` | no se ofrece otro modo |

Y conviene decir algo que el código ya deja claro: para el destino `COMPRAS`, **Ventas no envía
nada; sólo recibe**. Se ve en `activar`, que excluye del punto de corte la bandeja de salida
`if (destino !== 'COMPRAS')`. Así que acá **no hay ningún adaptador que escribir**: lo que el
mensaje de error llama «adaptador revisado» es, para este destino, la revisión de esta migración.

---

## 1. La migración

```sql
-- El modo DIRECTO, y sólo para COMPRAS: es el único destino que Ventas no
-- envía, sino que recibe, así que no hay adaptador de salida detrás.
ALTER TABLE "conexiones_integracion" DROP CONSTRAINT "conexiones_integracion_modo";

ALTER TABLE "conexiones_integracion" ADD CONSTRAINT "conexiones_integracion_modo" CHECK (
  "modo" = 'SIMULADOR'
  OR ("modo" = 'DIRECTO' AND "destino" = 'COMPRAS')
);
```

Y su `down.sql`, que el repositorio exige y que no puede perder una conexión viva:

```sql
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM "conexiones_integracion" WHERE "modo" <> 'SIMULADOR') THEN
    RAISE EXCEPTION 'Hay conexiones en modo DIRECTO: revertir las dejaría fuera de la restricción.';
  END IF;
END $$;

ALTER TABLE "conexiones_integracion" DROP CONSTRAINT "conexiones_integracion_modo";

ALTER TABLE "conexiones_integracion" ADD CONSTRAINT "conexiones_integracion_modo" CHECK (
  "modo" = 'SIMULADOR'
);
```

**La restricción de ambiente se deja como está**: `('desarrollo', 'pruebas', 'homologacion')`.
Producción no es un ambiente conectable y este pedido no pide que lo sea.

## 2. La activación

En `servicios/integraciones.ts`, `activar`:

- Admitir `DIRECTO` **sólo** para `destino === 'COMPRAS'`. Cualquier otro destino sigue
  contestando `ADAPTADOR_REAL_NO_DISPONIBLE`, porque ahí sí haría falta un adaptador de salida.
- Guardar el modo que se pidió, en vez del `modo: 'SIMULADOR'` fijo que hay hoy en el `create` y
  en el registro de auditoría.
- Ofrecerlo en `modosDisponibles`, para ese destino.

Lo demás de `activar` no cambia: el motivo de cinco caracteres, el bloqueo contra dos conexiones
vigentes, el punto de corte en el instante de la activación y la auditoría.

## 3. El límite de pedidos en la ruta de eventos

`POST /api/v1/compras/eventos` es pública a propósito —la credencial es la firma del sobre— y hoy
no tiene límite de pedidos por minuto. Para una red privada alcanza; para una conexión directa,
no.

Lo que pedimos es un límite con esta forma, porque es la que Compras sabe interpretar:

- **`429`** cuando se pasa, con **`Retry-After`** en segundos (o fecha HTTP).
- Nunca un rechazo del contrato para esto: un `RECHAZADA` haría que un costo bueno quede en
  revisión por estar apurado, y eso lo mira una persona para nada.

Del lado de Compras ya está hecho y probado: un `429` vuelve a la cola, no a revisión, y la
espera que pida `Retry-After` se respeta si es más larga que la nuestra (con techo de una hora,
por si llega un número disparatado). Un `5xx` se trata igual.

---

## Lo que **no** pedimos cambiar

El contrato `compras.catalogo` v1 con sus dos campos opcionales, el receptor, la clave de
idempotencia, la ficha de propietarios y el congelado del costo en la venta. Todo eso ya está
probado de las dos puntas y no lo toca este pedido.

## Lo que pone Compras

Ningún cambio de código: sólo configuración, y es la misma que ya corrió.

| Variable | Valor |
| -------- | ----- |
| `VENTAS_EVENTOS_URL` | la dirección **https** del receptor (el transporte rechaza `http` salvo contra la máquina local, antes de abrir el socket) |
| `VENTAS_SECRETO_COMPRAS` | el mismo valor que `INTEGRACIONES_SECRETO_FIRMA` de Ventas, por variable de entorno en los dos lados |
| `VENTAS_AMBIENTE` | igual al `APP_ENV` de Ventas; si no coinciden, el sobre vuelve `AMBIENTE_DISTINTO`, que **no se reintenta** |
| `VENTAS_CONTRATO_VERIFICADO` | `1`, que es el interruptor del envío real |

## Cómo lo homologamos cuando esté

1. Ventas de homologación detrás de https, con la ruta expuesta y el límite puesto.
2. Activar `COMPRAS` en modo `DIRECTO` y ver que quede auditada con su punto de corte.
3. Repetir las tres partes de `tests/homologacion/envio-automatico-*`: destino con el PLU
   reasignado, identificador que Ventas no reconoce, caída y recuperación con una sola versión.
4. Los dos casos que sólo la directa permite:
   - **Secreto distinto de un lado** → `RECHAZADA / FIRMA_INVALIDA`, la fila en revisión y **sin
     reintentos**.
   - **Límite de pedidos** → `429` con `Retry-After`, la fila vuelve a la cola y sale en la
     pasada siguiente.
5. Recién con eso verde se decide el encendido en producción, que es de Gisela.
