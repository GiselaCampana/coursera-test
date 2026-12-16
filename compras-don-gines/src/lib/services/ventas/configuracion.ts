import 'server-only';

/**
 * **La salida hacia Ventas y Caja: apagada hasta que el contrato esté verificado.**
 *
 * Ventas es el maestro de artículos, rubros y precios de venta. Compras le debe
 * dos cosas: el costo de cada artículo comprado y el pedido de revisión de
 * precio cuando un propietario lo decide. Las dos salen por la misma bandeja
 * persistente que ya usa Contabilidad, con clave estable y reintentos.
 *
 * Y las dos están **apagadas por omisión**, con un interruptor más que el de
 * Contabilidad: `VENTAS_CONTRATO_VERIFICADO`. El motivo es concreto y no es
 * prudencia abstracta. La bandeja guarda el sobre **armado y firmado**, y no lo
 * reconstruye al reenviar —si lo reconstruyera, un reintento de la semana que
 * viene cambiaría la firma y el receptor lo rechazaría—. Así que encolar un
 * sobre con la forma equivocada no es un error que se arregle después: deja
 * filas que van a ser rechazadas para siempre, con la clave ya tomada.
 *
 * `compras.catalogo` v1 existe del lado de Ventas y desde esta aplicación no se
 * puede leer su esquema. Hasta que alguien lo verifique contra el receptor
 * —campos, unidad y respuesta— no se encola nada. Lo que sí queda construido es
 * el circuito completo, probado contra la bandeja, para que encenderlo sea
 * configurar tres variables y no escribir código.
 */

export const CONTRATO_CATALOGO = { nombre: 'compras.catalogo', version: 1 } as const;

export interface DestinoVentas {
  url: string;
  secreto: string;
  ambiente: string;
  sintetico: boolean;
}

/** Ambientes donde esto puede correr. Producción todavía no está acordada. */
const AMBIENTES_PERMITIDOS = ['desarrollo', 'pruebas', 'homologacion'] as const;

export function destinoDeVentas(): DestinoVentas | null {
  const url = process.env.VENTAS_EVENTOS_URL?.trim();
  if (!url) return null;

  const verificado = (process.env.VENTAS_CONTRATO_VERIFICADO ?? '').trim();
  if (verificado !== '1') {
    throw new Error(
      'Hay una URL de Ventas configurada pero el contrato compras.catalogo v1 no está ' +
        'verificado contra el receptor (VENTAS_CONTRATO_VERIFICADO distinto de 1). La bandeja ' +
        'guarda el sobre firmado y no lo rearma al reintentar, así que encolar con la forma ' +
        'equivocada deja eventos rechazados para siempre con la clave ya tomada.',
    );
  }

  const ambiente = (process.env.VENTAS_AMBIENTE ?? '').trim().toLowerCase();
  if (!(AMBIENTES_PERMITIDOS as readonly string[]).includes(ambiente)) {
    throw new Error(
      `La publicación a Ventas no puede encenderse con VENTAS_AMBIENTE="${ambiente || '(sin definir)'}".`,
    );
  }

  const secreto = process.env.VENTAS_SECRETO_COMPRAS?.trim();
  if (!secreto) {
    throw new Error(
      'Falta VENTAS_SECRETO_COMPRAS. Sin secreto la firma saldría vacía y Ventas rechazaría ' +
        'todo con 401, que parece un problema del receptor y no lo es.',
    );
  }
  if (secreto.length < 32) {
    throw new Error(`El secreto de Ventas tiene ${secreto.length} caracteres y hacen falta 32.`);
  }

  return { url, secreto, ambiente, sintetico: true };
}

/**
 * ¿Hay que encolar hacia Ventas por esta salida (revisiones de precio y alertas de auditoría)?
 * Se consulta dentro de la transacción del hecho.
 *
 * 16/12/2026: los costos ya no salen por acá sino por el envío de facturas completas
 * (services/ventas/costos.ts), que sí admite producción y usa las mismas variables. Esta salida
 * no está acordada para producción: con `VENTAS_AMBIENTE=produccion` contesta que está apagada,
 * en vez de que `destinoDeVentas()` tire dentro de la transacción y frene la decisión de un
 * propietario.
 */
export function sePublicaAVentas(): boolean {
  const ambiente = (process.env.VENTAS_AMBIENTE ?? '').trim().toLowerCase();
  return (
    Boolean(process.env.VENTAS_EVENTOS_URL?.trim()) &&
    (process.env.VENTAS_CONTRATO_VERIFICADO ?? '').trim() === '1' &&
    ambiente !== 'produccion'
  );
}
