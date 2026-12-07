# La factura que no se leía: medición, antes y después

Medido el 06/12/2026 sobre la foto real, con **el mismo `tesseract.js` y el
mismo `spa.traineddata`** que usa la aplicación. La imagen nunca entró al
repositorio; los fixtures que quedaron son sintéticos y conservan sólo la forma
del comprobante.

Fuera de producción: base de pruebas, nada guardado, nada desplegado.

---

## 1. Primero: ¿falla la lectura o falla el análisis?

**Las dos, y en ese orden.** Se midieron por separado.

### La lectura depende del tamaño, y mucho

Catorce datos buscados en el texto crudo (proveedor, número, fecha, los dos
códigos, los dos importes, los dos unitarios, total, neto, IVA, saldo, kilos):

| Variante | Confianza | Datos encontrados |
| --- | --- | --- |
| **completa 1449×2576** | **88,0** | **12 / 14** |
| 1100×1955 | 75,0 | 11 / 14 |
| **864×1536** | **68,0** | **7 / 14** |
| gris + contraste, 1449 | 82,0 | 12 / 14 |
| gris + contraste, 864 | 68,0 | 7 / 14 |

A 864×1536 **se pierde la mitad**, y entre lo que se pierde está el **TOTAL** y
uno de los dos importes de renglón. Subir el contraste y pasar a gris no
recupera nada: a 864 sigue dando 7 de 14. **Lo que falta es resolución, no
tratamiento.**

Conclusión para el circuito: en el segundo intento conviene **volver al
original** antes que insistir sobre la imagen reducida.

### La orientación: ya está resuelta, pero con una puerta abierta

La foto trae **orientación EXIF 6**: los píxeles están guardados apaisados
(2576×1449) y sólo se ven derechos si se respeta la etiqueta. Medido:

| | Confianza |
| --- | --- |
| sin orientar (acostada) | **56,0** — texto ilegible, «NOIIVHOBY13 30 YH934…» |
| derecha | **88,0** |

`mapaDesdeBlob` ya pide `imageOrientation: 'from-image'`, **pero tiene un
camino de reserva** para cuando el navegador no acepta las opciones, y ahí «la
orientación queda como venga». En esta factura la orientación se aplicó bien
—el WebP salió vertical— así que **no fue la causa esta vez**. Queda anotado:
si alguna vez una foto vertical llega acostada, el OCR cae de 88 a 56 y no se
lee nada.

## 2. Lo que el lector devuelve, y lo que el analizador hacía con eso

Las dos filas de la tabla, leídas a tamaño completo:

```
|ART. | CANTIDAD DESCRIPCION KGS. x CAJ. | TOTAL KILOS €
|| <descripcion 1> x SKG.          5        $<unitario 1>  $ <importe 1>
|| <descripcion 2> x 10 KG         10   20  E <unitario 2> $ <importe 2>
```

Lo que el lector **no** trajo:

- el **código** de los dos renglones (`<cod 1>`, `<cod 2>`): la columna `ART.` no se
  leyó en ninguna variante, a ningún tamaño;
- la **CANTIDAD** de cajas (las dos);
- en el primer renglón, **`TOTAL KILOS` = 20**;
- el `$` del segundo unitario salió como `E`, y «x 5KG.» como «x SKG.».

El pie, en cambio, salió **entero y exacto**:

```
$ <neto>  $ 0.00  $ <iva>  <percepción> CABA  $ <total>
Saldo Actual: $ <saldo de cuenta corriente>
```

### El formato de número no era el problema

Se verificó aparte: `parseArNumber` lee bien las dos notaciones, la de coma de
miles y la de punto de miles.

| Entrada | Resultado |
| --- | --- |
| `<importe>` | el valor correcto |
| `<importe>` | el valor correcto |
| `<importe 2>` | el valor correcto |
| `<total>` | el valor correcto |

## 3. Antes y después

Sobre el texto de la página completa, con el analizador del proyecto:

| | Antes | Después |
| --- | --- | --- |
| Renglones reconocidos | **0** | **1** |
| Número de comprobante | ✔ <número del comprobante> | ✔ |
| Fecha | ✔ 2026-12-05 | ✔ |
| Importe del renglón leído | — | ✔ el importe del renglón |

### Qué se arregló

**1. El signo de peso suelto ya no es una columna.** Cuando el OCR separa el
signo del número —`$ <importe 1>`— quedaba una columna que no es ni texto ni
número, y esa columna partía la serie de importes del final del renglón. Sin
tres columnas numéricas contiguas, el renglón se descartaba **entero y en
silencio**. Son los dos únicos renglones que tiene esta factura.

**2. La cantidad y el precio se comprueban, no se suponen.** Esta factura trae
**dos** columnas de cantidad antes del precio —`KGS. x CAJ.` y `TOTAL KILOS`—
y el analizador asumía una sola, por posición. Con posiciones fijas salía
`10 × 20`, que no da el importe impreso. Ahora se busca la pareja de
columnas cuyo producto **dé** el importe impreso, que es el dato más confiable
del renglón.

Y si **ninguna** pareja cierra, no se elige una por parecido: se cae al orden de
siempre y el renglón queda como se leyó, para que después no cierre contra el
neto y se vea. Un renglón de veinte kilos cargado como diez, con el importe
correcto al lado, no lo caza ningún control de totales: el total cierra igual.

**3. Un código que empieza con `ART` ya no borra el renglón** (arreglo
anterior, en el mismo trabajo). El filtro de encabezados comparaba por prefijo.

### Lo que todavía no alcanza

Con estos arreglos se reconoce **un** renglón de los dos. El segundo sigue
afuera porque el OCR leyó `E` donde va `$`, y una `E` suelta no se puede dar por
un signo de peso sin empezar a adivinar.

Y del renglón que sí entra, **la cantidad queda en 5 y no en 20**, porque
`TOTAL KILOS` no se leyó. Eso **no se completó por suposición**: queda como se
leyó, y cantidad × precio no da el importe impreso, así que el control de renglones lo marca.
Es lo correcto —mejor un renglón marcado que uno inventado— pero significa que
**esta factura todavía necesita corrección a mano**.

## 4. Lo que sigue, por orden de rendimiento

1. **Usar el original en el segundo intento.** Es el cambio con más efecto
   medido: 7/14 contra 12/14. Hoy la relectura trabaja sobre la imagen ya
   comprimida.
2. **Recortar la tabla y ampliarla** antes de leer las columnas de la izquierda.
   `ART.` y `CANTIDAD` son columnas angostas contra el borde; el proyecto ya
   tiene `prepararRecorte` con `ANCHO_MINIMO_RECORTE = 2400` para esto, y en
   esta medición no se usó: sólo se leyó la página entera.
3. **El pie por zonas.** El pie se lee exacto pero el analizador no lo
   interpreta: las etiquetas (`NETO`, `I.V.A.`, `TOTAL`) están en una fila de
   cajas y los valores en la de abajo, así que no caen en la misma línea de
   texto. Es la causa de que neto, IVA y total salgan nulos pese a estar bien
   leídos.
4. **Distinguir el TOTAL del «Saldo Actual».** No llegó a probarse porque el
   pie todavía no se interpreta. Está en la lista de lo que hay que verificar en
   el teléfono (`OCR-REPETIR-EN-SAFARI.md`), porque los $<saldo> del saldo
   están impresos más abajo y son un candidato natural a confundirse con el
   total.

## 5. Lo que no se pudo hacer acá

**Safari.** En el contenedor sólo hay Chromium, y este repositorio tiene un
fixture de Safari aparte justamente porque la salida de Tesseract allá es
distinta. Lo medido acá vale para el lector y el analizador; la comprobación en
el teléfono está en `docs/OCR-REPETIR-EN-SAFARI.md`.
