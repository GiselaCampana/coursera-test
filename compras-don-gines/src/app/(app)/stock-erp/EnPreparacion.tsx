import type { ReactNode } from 'react';
import Link from 'next/link';

/**
 * El encabezado de **todas** las pantallas de Stock ERP: el aviso y la vuelta.
 *
 * Vive en un componente y no copiado en cada página por una razón concreta: si
 * el texto estuviera escrito cuatro veces, alcanzaría con olvidarse de una para
 * que exista una pantalla que muestra saldos sin decir que están incompletos. Y
 * la pantalla que se olvida es siempre la que alguien mira.
 *
 * La frase es la misma en todas y dice lo que hay que decir: los saldos SUBEN
 * con las compras y todavía no BAJAN con las ventas. Un inventario que sólo
 * crece no es un inventario, y quien mire un número acá tiene que saberlo antes
 * de usarlo para pedir mercadería.
 *
 * Y debajo del aviso, la vuelta al índice del módulo. Va acá por lo mismo que
 * el aviso: es el único lugar que todas las pantallas comparten, así que es el
 * único lugar donde no puede faltar en una. Sin ella, cada pantalla enlazaba
 * sólo a las vecinas que alguien eligió al escribirla, y desde varias no había
 * forma de volver a ninguna parte sin escribir la dirección a mano.
 *
 * El propio índice la apaga con `volver={false}`: un enlace a la pantalla en la
 * que uno ya está no es una ayuda, es una duda.
 */
export function EnPreparacion({
  children,
  volver = true,
}: {
  children?: ReactNode;
  volver?: boolean;
}) {
  return (
    <>
      <p className="mensaje mensaje-aviso" data-prueba="stock-erp-en-preparacion">
        <strong>Stock ERP en preparación</strong> — los saldos todavía no incluyen ventas y no
        representan existencias operativas completas.
        {children ? <> {children}</> : null}
      </p>
      {volver ? (
        <p className="chico" data-prueba="volver-a-stock-erp">
          <Link href="/stock-erp">← Todo Stock ERP</Link>
        </p>
      ) : null}
    </>
  );
}
