import { NextResponse } from 'next/server';
import { timingSafeEqual } from 'node:crypto';
import { enviarPendientes, estadoDeLaBandeja } from '@/lib/services/contabilidad';
import {
  diasSinControl,
  encolarControlDiario,
  type SistemaDelControl,
} from '@/lib/services/contabilidad/control-diario';
import { prisma } from '@/lib/db';
import { addDays, arToday, toISODate } from '@/lib/datetime';

export const dynamic = 'force-dynamic';
export const maxDuration = 300;

/**
 * Dispara el envío de lo pendiente hacia Contabilidad.
 *
 * El envío es asincrónico respecto de la operación que generó el evento, y
 * «asincrónico» necesita algo que lo despierte: acá no hay un proceso de fondo
 * —Render corre una aplicación web— así que lo despierta un pedido, desde una
 * tarea programada o a mano.
 *
 * **No hace falta llamarlo para que Compras funcione.** Si nadie lo llama, los
 * eventos quedan en la bandeja y Compras opera igual; lo único que pasa es que
 * Contabilidad no se entera todavía. Esa es la propiedad que se quería.
 *
 * Con clave propia, distinta de la sesión de la aplicación: lo llama una tarea,
 * no una persona, y una tarea no tiene usuario. Y con GET además del POST
 * porque los programadores de tareas más simples sólo saben hacer GET; el GET
 * no es una consulta inocente —manda eventos— pero tampoco cambia nada de
 * Compras: reintenta lo que ya estaba resuelto encolar.
 */
const NOMBRE_CLAVE = 'CONTABILIDAD_CLAVE_DE_ENVIO';

function noAutorizado() {
  return NextResponse.json({ error: 'No autorizado.' }, { status: 401 });
}

function claveValida(recibida: string, esperada: string): boolean {
  const a = Buffer.from(recibida, 'utf8');
  const b = Buffer.from(esperada, 'utf8');
  // Longitudes distintas: se compara contra sí misma para no filtrar el largo
  // por el tiempo de respuesta, y se devuelve falso igual.
  if (a.length !== b.length) return !timingSafeEqual(a, a) && false;
  return timingSafeEqual(a, b);
}

function autorizado(request: Request): boolean {
  const esperada = process.env[NOMBRE_CLAVE]?.trim();
  if (!esperada) return false;
  const encabezado = request.headers.get('authorization');
  const partes = encabezado ? /^Bearer (\S.*)$/.exec(encabezado) : null;
  if (!partes) return false;
  return claveValida(partes[1], esperada);
}

async function manejar(request: Request) {
  if (!autorizado(request)) return noAutorizado();
  try {
    /*
     * Primero los controles diarios de los días ya cerrados, después el envío.
     *
     * Van juntos y en ese orden a propósito. El control es un evento como
     * cualquier otro: se encola y sale con los demás, así que generarlo acá
     * hace que viaje en este mismo disparo en vez de esperar al siguiente.
     *
     * Sólo hasta AYER. Un control del día en curso diría que faltan las
     * operaciones que todavía no ocurrieron, y Contabilidad lo leería como un
     * día incompleto: el control se manda después del cierre del día.
     */
    const hastaAyer = toISODate(addDays(arToday(), -1));

    /*
     * Un control por sistema, porque son dos contratos y dos bandejas lógicas.
     *
     * El de Stock no se puede deducir del de Compras: informan tipos distintos
     * y Contabilidad los controla por separado. Si Stock no está configurado
     * —falta su secreto— `encolarControlDiario` devuelve el motivo y no lanza,
     * así que el control de Compras se genera igual.
     */
    const controles: {
      sistema: SistemaDelControl;
      fecha: string;
      sucursal: string | null;
      generacion: number;
    }[] = [];
    for (const sistema of ['COMPRAS', 'STOCK'] as const) {
      for (const dia of await diasSinControl(hastaAyer, sistema)) {
        const r = await prisma.$transaction((tx) =>
          encolarControlDiario(tx, dia.fecha, dia.sucursal, dia.generacion, sistema),
        );
        if (r.encolado) controles.push({ sistema, ...dia });
      }
    }

    const resumen = await enviarPendientes();
    const bandeja = await estadoDeLaBandeja();
    return NextResponse.json(
      { ...resumen, controlesGenerados: controles, bandeja },
      { headers: { 'Cache-Control': 'no-store' } },
    );
  } catch (error) {
    /*
     * Un fallo acá no puede tumbar nada: los eventos siguen en la bandeja y el
     * próximo disparo los vuelve a tomar. Se informa el motivo sin el detalle
     * técnico ni, sobre todo, el secreto de firma.
     */
    return NextResponse.json(
      { error: error instanceof Error ? error.message : 'No se pudo enviar.' },
      { status: 500 },
    );
  }
}

export const GET = manejar;
export const POST = manejar;
