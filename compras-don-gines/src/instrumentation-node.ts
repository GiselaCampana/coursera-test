import { seEnviaAVentas } from '@/lib/services/ventas/costos';
import { despacharCostosPendientes } from '@/lib/services/ventas/despacho';

/**
 * **La tarea periódica que vacía la bandeja de salida hacia Ventas.**
 *
 * Next la llama una vez por proceso de servidor, al arrancar. Desde entonces,
 * cada tanto, la aplicación manda sola lo que quedó anotado: confirmar una
 * factura no abre ninguna conexión, y el costo sale después, por su cuenta.
 *
 * Cuatro cuidados, y ninguno es decorativo:
 *
 * 1. **Sólo en el servidor de verdad.** El runtime de borde no tiene ni base ni
 *    `setInterval` útil, y el momento de construir no tiene que mandar nada.
 * 2. **Sólo con el envío encendido.** Hacen falta las cuatro variables de
 *    destino, y la última se pone recién después de verificar el receptor. Sin
 *    eso no se programa nada: ni un temporizador corriendo al vacío.
 * 3. **Una pasada por vez.** Si una tarda más que el intervalo, la siguiente se
 *    saltea en vez de encimarse. Las filas igual se reclaman en la base, así
 *    que ni dos procesos mandarían lo mismo dos veces, pero no hace falta
 *    llegar hasta ahí para evitarlo.
 * 4. **No tumba el servidor.** Cualquier error de una pasada se registra y se
 *    sigue. Una integración que no responde no puede voltear la aplicación con
 *    la que se cargan las facturas.
 */

/** Cada cuánto se mira la bandeja. */
function intervaloMs(): number {
  const crudo = Number(process.env.VENTAS_DESPACHO_INTERVALO_MS ?? '');
  return Number.isFinite(crudo) && crudo >= 1_000 ? crudo : 60_000;
}

export function arrancarLaBandeja(): void {
  if (!seEnviaAVentas()) return;


  let enCurso = false;
  const pasada = async () => {
    if (enCurso) return;
    enCurso = true;
    try {
      const r = await despacharCostosPendientes();
      if (r.candidatas > 0) {
        /* El registro del envío automático: qué miró y cómo terminó. */
        console.info(
          `[ventas] bandeja: ${r.candidatas} candidata(s), ${r.enviados} enviada(s), ` +
            `${r.reintentos} a reintentar, ${r.enRevision} a revisión.`,
        );
      }
    } catch (error) {
      console.error('[ventas] la pasada de la bandeja falló:', (error as Error).message);
    } finally {
      enCurso = false;
    }
  };

  const reloj = setInterval(() => void pasada(), intervaloMs());
  /* Que el temporizador no sea lo único que mantenga vivo al proceso. */
  reloj.unref?.();
  console.info(`[ventas] bandeja de salida: una pasada cada ${intervaloMs()} ms.`);
  void pasada();
}
