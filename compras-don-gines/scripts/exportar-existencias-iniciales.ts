/**
 * Exporta las existencias iniciales contadas, para la planilla de Contabilidad.
 *
 * Sale de las sesiones de apertura —`StockCountSession` con `kind = APERTURA`—
 * y sus renglones contados, por artículo y sucursal.
 *
 * QUÉ SALE Y QUÉ NO, Y POR QUÉ IMPORTA
 *
 * De las nueve columnas que pidió Contabilidad, hoy existen cinco: artículo,
 * sucursal, cantidad, unidad y fecha de corte. Las otras cuatro **no están en
 * la base** y por eso salen vacías:
 *
 *  - `costoUnitario` y `valor`: `StockLedger` y `StockCountLine` guardan
 *    cantidades, no importes. No hay ningún campo de costo ni de valuación.
 *  - `origenDeValuacion`: no existe porque no existe la valuación.
 *  - `cuit`: el recuento no lo tiene. Depende de si las tres sucursales
 *    facturan bajo un mismo CUIT, que es una decisión abierta.
 *
 * **El último precio de compra NO se usa como costo.** Está a mano —Compras lo
 * tiene— y sería la salida fácil, y es justamente la que no corresponde: un
 * precio de compra reciente no es el costo de lo que ya estaba en la heladera,
 * y una vez escrito en la planilla nadie distingue el dato del relleno. Por eso
 * cada fila sale marcada `estadoDeValuacion = PENDIENTE`: la valuación la pone
 * Contabilidad, o queda pendiente, pero no se inventa acá.
 *
 * Uso:  npx tsx scripts/exportar-existencias-iniciales.ts [> existencias.csv]
 */
import { PrismaClient } from '@prisma/client';

const prisma = new PrismaClient();

/** Las comillas y los puntos y comas se escapan como manda el CSV. */
function campo(valor: string | null | undefined): string {
  const v = valor ?? '';
  return /[";\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v;
}

const COLUMNAS = [
  'articulo',
  'articuloNombre',
  'sucursal',
  'cuit',
  'cantidad',
  'unidad',
  'costoUnitario',
  'valor',
  'fechaDeCorte',
  'origenDeValuacion',
  'estadoDeValuacion',
] as const;

async function main() {
  const sesiones = await prisma.stockCountSession.findMany({
    where: { kind: 'APERTURA' },
    include: {
      branch: true,
      countLines: { include: { product: true }, orderBy: { id: 'asc' } },
    },
    orderBy: { createdAt: 'asc' },
  });

  const filas: string[] = [COLUMNAS.join(';')];

  for (const sesion of sesiones) {
    for (const linea of sesion.countLines) {
      filas.push(
        [
          campo(linea.product.internalCode),
          campo(linea.product.normalizedName),
          campo(sesion.branch.name),
          // CUIT: no está en el recuento. Vacío a propósito.
          campo(null),
          campo(linea.countedQuantity.toString()),
          campo(linea.unit),
          // Costo unitario y valor: no existen en la base. Vacíos a propósito.
          campo(null),
          campo(null),
          campo(sesion.cutoffAt ? sesion.cutoffAt.toISOString().slice(0, 10) : null),
          // Origen de la valuación: no hay valuación de la cual decir el origen.
          campo(null),
          'PENDIENTE',
        ].join(';'),
      );
    }
  }

  process.stdout.write(filas.join('\n') + '\n');
  process.stderr.write(
    `\n${filas.length - 1} renglón/es de ${sesiones.length} sesión/es de apertura.\n` +
      'costoUnitario, valor, origenDeValuacion y cuit salen vacíos: no existen en la base.\n' +
      'El último precio de compra no se usa como costo. Valuación: PENDIENTE.\n',
  );
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());
