# Repetir la prueba de lectura en Safari, en un entorno de prueba

La factura que destapó esto lleva nombre, CUIT y domicilio de una persona, así
que **no está en el repositorio y no va a estar**: ni como imagen, ni como
fixture, ni citada en un commit. Los fixtures que quedaron
(`renglon-con-dos-cantidades.test.ts`, `cajas-kilos-y-total.test.ts`) conservan
la **forma** del comprobante con datos sintéticos, que es lo que rompía.

## Primero: qué guarda el sistema antes de la pantalla de revisión

Una versión anterior de este documento decía que bastaba con quedarse en
«Revisar los datos» sin tocar «Continuar al pago», porque un borrador «se puede
abandonar sin dejar rastro». **Eso era falso.** Seguido el código, para cuando
esa pantalla aparece ya se escribieron tres cosas, y ninguna depende de que
alguien confirme nada:

| Qué | Dónde | Qué queda escrito |
| --- | --- | --- |
| El comprobante | `createDocument`, `src/lib/services/documents.ts` | una fila `Document` en estado `BORRADOR`, con sucursal y usuario, **más una entrada de auditoría** `DOCUMENT_CREATED` |
| La imagen | `addFiles`, mismo archivo | la foto en el almacenamiento (`storage.put`) y una fila `DocumentFile` con su `storageKey`, el SHA-256, las medidas y los tamaños |
| El texto | `registrarLectura`, `src/lib/services/lectura.ts` | una fila `OcrAttempt` por intento, con `recognizedText` —el texto reconocido completo— y `rawResponse`, que trae el texto de cada zona de cada página |

Las tres pasan **durante la lectura**, no al guardar. El paso 1 de la pantalla
sube las fotos y el paso 2 manda el texto; recién el último paso decide si el
comprobante se guarda como compra. Así que «no toco Continuar al pago» evita
que entre al circuito de compras y a los costos, pero **no** evita que la foto
de la factura y su texto queden en la base y en el almacenamiento, con la
auditoría correspondiente.

Conclusión: la prueba con la factura real **no se hace contra producción**. Va
contra un entorno de prueba, con su propia base y su propio almacenamiento, que
después se borra.

## Armar el entorno de prueba

Todo en un comando, desde el repositorio:

```bash
npm run prueba:telefono
```

Hace lo que hace falta y en el orden que hace falta: carga `.env.e2e`, **se
niega a seguir si la base no es de prueba**, aplica las migraciones, siembra,
compila, y levanta el servidor escuchando en toda la red local. Al final
imprime la dirección que hay que abrir desde el teléfono y los usuarios.

Dos detalles que el comando resuelve y que a mano se pasan por alto:

- **`npm run e2e:seed` no aplica las migraciones.** Termina diciendo «Datos de
  prueba listos» aunque la base esté dos migraciones atrás, y entonces lo que
  falla después es la pantalla, no la lectura. El `prisma migrate deploy` va
  antes.
- **`npm run e2e:server` ata el servidor a `127.0.0.1`**, que desde el teléfono
  no se alcanza. Este levanta en `0.0.0.0`.

Si ya compilaste y sólo querés volver a levantarlo:

```bash
npm run prueba:telefono -- --sin-compilar
```

Base y almacenamiento salen de `.env.e2e`: la base `compras_don_gines_e2e` y el
directorio `./.storage-e2e`, los dos separados de todo lo demás. **Conviene
mirar ese archivo antes de correr nada**: el sembrado arranca con un TRUNCATE.

Los usuarios los siembra `tests/e2e/sembrar.ts`:

| Rol | Usuario | Contraseña |
| --- | --- | --- |
| Administración | `admin@e2e.local` | `PruebasDonGines1` |
| Operador de sucursal | `devoto@e2e.local` | `PruebasDonGines1` |

Dos cosas esperables en HTTP y que no son el fallo que se busca: Safari no
expone `crypto.subtle` fuera de un contexto seguro, así que la huella del
archivo se calcula por nombre y tamaño —el servidor igual verifica el SHA-256—,
y el navegador puede avisar que el sitio no es seguro. La cámara y la galería
funcionan igual, porque la pantalla usa un `<input type="file">` y no pide
acceso a la cámara por JavaScript.

## El paso concreto, en el teléfono

1. En el iPhone, Safari → entrar a Compras como el operador.
2. **Cargar factura** → sacar la foto, o elegirla de la galería.
3. Esperar a que termine de leer. Puede hacer **dos vueltas**: la segunda lee
   la tabla y el pie por separado, recortados del archivo original.
4. Anotar de la pantalla, sin corregir nada:
   - cuántos renglones aparecen (esta factura tiene **dos**);
   - proveedor y número de comprobante;
   - por cada renglón: cantidad, precio unitario e importe;
   - neto, IVA, percepción y **TOTAL**;
   - si el semáforo está en rojo, qué control falla;
   - los avisos que aparezcan arriba: dicen si la segunda vuelta usó el archivo
     original, si la tabla se leyó mejor en bloque y si el total se tomó de la
     página completa.
5. Al terminar, borrar el entorno. El comando lo imprime al arrancar: parar el
   servidor y, con `.env.e2e` cargado, `npx prisma migrate reset --force` y
   `rm -rf ./.storage-e2e`. Ahí sí no queda rastro, porque no quedó nada en
   producción para empezar.

### Lo que hay que mirar en particular

Los valores a comparar están en el papel; acá va **qué** comparar, no cuánto,
porque los importes de un comprobante real no se versionan.

| Dato | Cómo se comprueba |
| --- | --- |
| Renglones | tienen que estar **los dos** |
| Por renglón | **kilos totales**, precio unitario e importe, contra el papel |
| Cantidad | los kilos totales, no los kilos por caja: son dos columnas distintas |
| Cantidad ilegible | si los kilos totales no se leyeron, la cantidad tiene que quedar **vacía y marcada para revisar**, con el peso sugerido aparte. Si aparecen los kilos por caja en el lugar de la cantidad, es un error y hay que avisarlo |
| Pie | neto, IVA, percepción y **TOTAL** |

Y una trampa que conviene comprobar a propósito: abajo de todo, el comprobante
trae un **«Saldo Actual»**, que es el saldo de la cuenta corriente con el
proveedor. Ése **no** es el total de la factura, y está impreso más abajo y en
el mismo formato. Si ese número aparece donde va el total, es un error y hay
que avisarlo.

## Para traer la evidencia sin traer la factura

Si la lectura vuelve a fallar, lo que sirve para diagnosticar **no es la foto**:
es el texto que sacó el lector. En el detalle del comprobante, cada intento de
lectura queda guardado con su texto crudo. De ahí se puede copiar el texto de la
tabla y del pie, **tapando antes nombre, CUIT, domicilio, importes y el saldo de
la cuenta corriente**, y con eso alcanza para reproducir el análisis sin que la
imagen salga del teléfono.

## Por qué no se puede comprobar Safari desde el contenedor

En el contenedor sólo hay Chromium. Y este repositorio tiene
`tests/fixtures/errecalde-safari.ts` justamente porque **la salida de Tesseract
en Safari no es la de Chromium**: lo dice el propio fixture, «no peor,
distinto». El recorte del pie cae en otro lado y el análisis de disposición
parte las filas en otros puntos.

Reproducir en Chromium un fallo de Safari probaría otra cosa. Lo que sí se midió
acá, sobre la foto real y con el mismo Tesseract y el mismo `spa.traineddata`
que usa la aplicación, está en `docs/OCR-FACTURA-QUE-NO-SE-LEIA.md`.
