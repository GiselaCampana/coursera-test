import { NextResponse } from 'next/server';
import {
  asentarCambioDeDestino,
  asentarTransformacion,
  verificarSobreDeCaja,
} from '@/lib/services/stock-erp-elaboracion';
import { asentarMovimientoDeVenta } from '@/lib/services/stock-erp-ventas';

export const dynamic = 'force-dynamic';

/**
 * **Por acá entran las ventas al libro de existencias.**
 *
 * La recibe Ventas y Caja, no una persona: no hay sesión, no hay cookie y no hay
 * permiso de usuario. Lo que autoriza es la **firma del sobre**, el mismo
 * HMAC-SHA256 sobre JSON canónico con el que Compras publica sus costos del otro
 * lado. Sin esa firma el pedido no se mira siquiera.
 *
 * El secreto es uno solo entre las dos aplicaciones: de este lado se llama
 * `VENTAS_SECRETO_COMPRAS` y del otro `INTEGRACIONES_SECRETO_FIRMA`. Y el
 * ambiente tiene que coincidir con `VENTAS_AMBIENTE`: un movimiento de
 * homologación no entra nunca a producción, aunque la firma sea impecable. Es la
 * garantía de que una prueba no mueve un saldo real.
 *
 * **Los códigos de respuesta, y por qué importan.** Esta ruta contesta siempre
 * 200 con el veredicto en el cuerpo, porque el que llama no es un navegador sino
 * la bandeja de salida de Ventas, que lee el veredicto y decide si reintenta. Lo
 * único que sale con otro código es lo que ni siquiera es un sobre —400— y lo que
 * no está configurado de este lado —503, que Ventas trata como transitorio y
 * reintenta, que es exactamente lo que corresponde—.
 *
 * Un rechazo **temporal** quiere decir «falta algo acá, volvé a intentar»: el
 * artículo sin vincular, la sucursal sin apertura, el interruptor apagado, el
 * saldo que no alcanza. Ventas lo conserva pendiente y lo reintenta, y cuando se
 * carga lo que faltaba el reintento lo aplica solo. Un rechazo **definitivo** es
 * un problema del mensaje —firma, contrato, ambiente, contenido— que ningún
 * reintento arregla.
 */
export async function POST(request: Request) {
  const secreto = process.env.VENTAS_SECRETO_COMPRAS?.trim() ?? '';
  const ambiente = process.env.VENTAS_AMBIENTE?.trim() ?? '';

  /*
   * Falta configuración de este lado: 503 y no 500.
   *
   * No es un error del mensaje ni del emisor, así que decirle «rechazo
   * definitivo» haría que Ventas mandara a revisión ventas que están
   * perfectamente bien. Con 503 las conserva y las reintenta, y entran solas
   * cuando alguien cargue la variable. Se nombran las variables, nunca sus
   * valores.
   */
  if (!secreto || !ambiente) {
    const faltan = [
      ...(secreto ? [] : ['VENTAS_SECRETO_COMPRAS']),
      ...(ambiente ? [] : ['VENTAS_AMBIENTE']),
    ];
    return NextResponse.json(
      {
        resultado: 'RECHAZO_TEMPORAL',
        codigo: 'SIN_CONFIGURAR',
        mensaje: `Falta configurar ${faltan.join(' y ')} en Compras.`,
      },
      { status: 503, headers: { 'Cache-Control': 'no-store' } },
    );
  }

  let cuerpo: unknown;
  try {
    cuerpo = await request.json();
  } catch {
    return NextResponse.json(
      { resultado: 'RECHAZO_DEFINITIVO', codigo: 'CUERPO_INVALIDO', mensaje: 'El cuerpo no es JSON.' },
      { status: 400, headers: { 'Cache-Control': 'no-store' } },
    );
  }

  // 21/12/2026: además de ventas y devoluciones, la elaboración (STOCK_TRANSFORMACION) y la
  // resolución de una devolución en revisión (STOCK_DESTINO): una sola puerta para la Caja.
  const verificado = verificarSobreDeCaja(cuerpo, { secreto, ambiente });
  if (!verificado.ok) {
    return NextResponse.json(
      {
        resultado: 'RECHAZO_DEFINITIVO',
        codigo: verificado.codigo,
        mensaje: verificado.mensaje,
      },
      { status: 200, headers: { 'Cache-Control': 'no-store' } },
    );
  }

  try {
    const respuesta =
      verificado.clase === 'TRANSFORMACION'
        ? await asentarTransformacion(verificado.sobre, verificado.transformacion)
        : verificado.clase === 'DESTINO'
          ? await asentarCambioDeDestino(verificado.sobre, verificado.destino)
          : await asentarMovimientoDeVenta(verificado);
    return NextResponse.json(respuesta, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    /*
     * Algo falló al escribir: la base, un disparador, una carrera. Se contesta
     * **temporal** a propósito. Una venta que no se pudo asentar por un problema
     * de este lado no es una venta inválida, y perderla sería lo único que no se
     * puede permitir acá. El mensaje va sin detalle técnico: lo que explica qué
     * pasó es la fila del evento y la auditoría, no esta respuesta.
     */
    return NextResponse.json(
      {
        resultado: 'RECHAZO_TEMPORAL',
        codigo: 'NO_SE_PUDO_ASENTAR',
        mensaje:
          error instanceof Error
            ? error.message
            : 'No se pudo asentar el movimiento. Se puede reintentar.',
      },
      { status: 200, headers: { 'Cache-Control': 'no-store' } },
    );
  }
}
