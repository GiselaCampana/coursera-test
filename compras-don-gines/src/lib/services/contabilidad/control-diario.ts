import 'server-only';
import { prisma, type Prisma } from '@/lib/db';
import { Decimal } from '@/lib/money';
import { clave, type Sobre } from '@/lib/services/contabilidad/sobre';
import { destinoDeContabilidad, cuitDelComprador } from '@/lib/services/contabilidad/configuracion';
import { encolar } from '@/lib/services/contabilidad/bandeja';

/**
 * El control diario de conciliación de Compras.
 *
 * QUÉ ES, Y POR QUÉ NO ES UN RESUMEN BONITO
 *
 * Contabilidad no puede saber si le falta algo. Si una factura nunca sale de
 * nuestra bandeja —porque el servicio estaba dormido, porque el envío falló y
 * se quedó sin reintentos, porque alguien apagó el publicador— del otro lado
 * no pasa nada: no hay un hueco visible, simplemente hay una factura menos. El
 * silencio y el «no hubo movimiento» se ven idénticos.
 *
 * Este evento es lo que los distingue. Dice, por día y por sucursal, qué
 * operaciones generó Compras y en qué estado quedó cada una en la bandeja. Con
 * eso Contabilidad compara contra lo que recibió y puede decir «me faltan
 * estas tres», con nombre y apellido. Sin él, su control de integridad queda en
 * CON_ERRORES por «nunca envió su control», que es lo correcto: no saber es
 * peor que saber que falta.
 *
 * NO GENERA ASIENTO. Es un control, no un hecho económico.
 *
 * QUÉ SE INFORMA, Y QUÉ NO
 *
 * Se informa **lo que Compras generó**, con el estado real de su envío,
 * incluidos los que fallaron. Informar sólo lo enviado convertiría este control
 * en un espejo de lo que el otro lado ya tiene, que no sirve para nada: lo
 * único que importa es justamente lo que NO llegó.
 *
 * UNO POR DÍA Y POR SUCURSAL
 *
 * Porque así lo lee Contabilidad y porque es la unidad en la que alguien puede
 * actuar: una sucursal que no cerró el día es un llamado telefónico, un total
 * de la cadena no es nada.
 *
 * LA CLAVE NO LLEVA RELOJ
 *
 * `compras:control-conciliacion:<fecha>|<sucursal>` más la generación. Dos
 * generaciones del mismo día son dos fotos del mismo control —la segunda
 * después de que se reenviaron los pendientes— y Contabilidad se queda con la
 * última. Si la clave llevara la hora, cada reintento sería un control nuevo y
 * no deduplicaría nada.
 */

/**
 * Los tipos de evento de Compras que entran en el control.
 *
 * **`RECEPCION_APLICADA` no está, y es a propósito.** El contrato lo pone en
 * `contabilidad.stock`, no en `contabilidad.compras`: la recepción es el
 * movimiento físico, y el movimiento físico lo informa Stock. Compras informa
 * las facturas, las obligaciones, las notas de crédito y los pagos.
 *
 * Estaba en esta lista, y era el principio de un problema real. Compras nunca
 * lo emitió, así que hoy no duplicaba nada; pero un control que dice cubrir un
 * tipo que no le corresponde es una invitación a que mañana alguien lo emita
 * «para completar el control». El día que Stock publique sus recepciones,
 * Contabilidad tendría el mismo movimiento informado por dos módulos y dos
 * controles diarios reclamándolo cada uno como suyo. Esa es exactamente la
 * confusión que la división de responsabilidades existe para evitar.
 *
 * Quitarlo no deja ningún hueco: un control sólo informa lo que hay en la
 * bandeja, y no hay ni hubo recepciones de Compras en la bandeja.
 */
const TIPOS_DE_COMPRAS = [
  'FACTURA_PROVEEDOR',
  'NOTA_CREDITO_PROVEEDOR',
  'PAGO_PROVEEDOR',
  'COMPROBANTE_ANULADO',
] as const;

/**
 * Los tipos de Stock que entran en SU control.
 *
 * Stock lleva su propio control diario, con su propio contrato, su propia clave
 * y su propio secreto. No es una copia por prolijidad: si los dos sistemas
 * compartieran un control, el de Compras informaría operaciones que Compras no
 * generó, y ninguno de los dos podría usarse para contestar «¿falta algo de lo
 * tuyo?», que es la única pregunta que un control diario sirve para contestar.
 *
 * `VALUACION_PERIODO` no está, y no por olvido: no se publica. El contrato
 * exige el `valor` de cada existencia y no lo admite nulo, así que publicarlo
 * obligaría a inventar la valuación de todo el inventario. Queda afuera hasta
 * que el promedio ponderado móvil se valide en homologación.
 */
const TIPOS_DE_STOCK = [
  'RECEPCION_APLICADA',
  'SALIDA_VENTA',
  'DEVOLUCION_PROVEEDOR',
  'VINCULO_REMITO_FACTURA',
] as const;

/** Lo que cambia entre el control de Compras y el de Stock. */
const POR_SISTEMA = {
  COMPRAS: {
    tipos: TIPOS_DE_COMPRAS as readonly string[],
    contrato: 'contabilidad.compras',
    prefijoDeClave: 'compras' as const,
  },
  STOCK: {
    tipos: TIPOS_DE_STOCK as readonly string[],
    contrato: 'contabilidad.stock',
    prefijoDeClave: 'stock' as const,
  },
} as const;

export type SistemaDelControl = keyof typeof POR_SISTEMA;

/**
 * Nuestros estados de bandeja, dichos en el vocabulario del contrato.
 *
 * No coinciden, y eso no es un detalle de nombres. El contrato admite
 * PENDIENTE, ENVIADO, ERROR, REVISION, CERRADO, EXCLUIDO_POR_CORTE y
 * ESPERA_CORRESPONDENCIA; nuestra bandeja tiene PENDIENTE, ENVIADO, REVISION y
 * **AGOTADO**, que no está en esa lista. Un control que informara «AGOTADO»
 * sería rechazado entero por el validador de Contabilidad, y el control existe
 * justamente para que no se pierda nada: rechazado, no informa nada.
 *
 * AGOTADO —se acabaron los reintentos— es un error del envío desde donde se
 * lo mire, así que viaja como ERROR. Lo que lo distingue de un error
 * cualquiera no se pierde: va en `motivo`, con el último error que devolvió el
 * receptor.
 */
const ESTADO_PARA_EL_CONTRATO: Record<string, string> = {
  PENDIENTE: 'PENDIENTE',
  ENVIADO: 'ENVIADO',
  REVISION: 'REVISION',
  AGOTADO: 'ERROR',
};

interface OperacionDelControl {
  tipo: string;
  clave: string;
  operacionTipo?: string;
  operacionId: string;
  sucursal: string | null;
  importe?: string;
  proveedorId?: string;
  estadoEnvio: string;
  motivo?: string;
}

export interface ControlDiario {
  fecha: string;
  sucursal: string | null;
  generacion: number;
  operaciones: number;
  sobre: Sobre;
}

/** El importe del sobre, para poder totalizar sin volver a la base. */
function importeDelSobre(sobre: unknown): Decimal {
  const contenido = (sobre as { contenido?: Record<string, unknown> })?.contenido;
  const total = contenido?.total ?? contenido?.importe ?? null;
  if (typeof total !== 'string') return new Decimal(0);
  try {
    return new Decimal(total);
  } catch {
    return new Decimal(0);
  }
}

/**
 * Arma y encola el control de un día y una sucursal.
 *
 * `fecha` es el día económico en hora argentina, "YYYY-MM-DD", y `sucursal` es
 * la clave de sucursal tal como viaja en los sobres (null para los eventos que
 * no la llevan).
 *
 * Es idempotente por clave: llamarlo dos veces el mismo día con la misma
 * generación no encola dos controles. Para mandar una foto nueva —después de
 * reenviar los pendientes— se pasa una generación mayor.
 */
export async function encolarControlDiario(
  tx: Prisma.TransactionClient,
  fecha: string,
  sucursal: string | null,
  generacion = 1,
  sistema: SistemaDelControl = 'COMPRAS',
): Promise<{ encolado: boolean; motivo?: string; operaciones: number }> {
  const cfg = POR_SISTEMA[sistema];
  let destino;
  try {
    destino = destinoDeContabilidad(sistema);
  } catch (err) {
    // Falta el secreto de ese sistema, o el ambiente es producción. No es un
    // error del control: es que ese sistema no está configurado para publicar.
    return {
      encolado: false,
      motivo: err instanceof Error ? err.message : String(err),
      operaciones: 0,
    };
  }
  if (!destino) return { encolado: false, motivo: 'la publicación está apagada', operaciones: 0 };

  /*
   * Si el control de este día, esta sucursal y esta generación ya está, no se
   * vuelve a armar.
   *
   * Hay que preguntar ANTES y no intentar y atajar el error. El contenido de
   * un control lleva `generadoEn`, que es un reloj: armarlo de nuevo da un
   * contenido distinto con la misma clave, y la bandeja rechaza eso —con
   * razón, porque misma clave con otro contenido es exactamente lo que no debe
   * pasar—. Preguntando primero, pedir dos veces el control del martes es
   * pedir el mismo control del martes, que es lo que uno espera.
   *
   * Para mandar una foto nueva del mismo día, después de reenviar lo que había
   * quedado pendiente, se usa una generación mayor: ésa sí es otra clave.
   */
  const claveDelControl = clave(
    cfg.prefijoDeClave,
    'control-conciliacion',
    `${fecha}|${sucursal ?? 'sin-sucursal'}`,
    generacion,
  );
  const yaEstaba = await tx.integrationOutbox.findUnique({
    where: { destino_eventKey: { destino: 'CONTABILIDAD', eventKey: claveDelControl } },
    select: { id: true },
  });
  if (yaEstaba) {
    return { encolado: false, motivo: 'el control de ese día ya estaba encolado', operaciones: 0 };
  }

  /*
   * De dónde sale el control: de la bandeja, no de los comprobantes.
   *
   * Podría contarse sobre `documents` y daría parecido. No sería lo mismo: lo
   * que Contabilidad necesita saber es qué **se generó para enviarle** y qué
   * pasó con cada envío, y eso sólo lo sabe la bandeja. Un comprobante que
   * nunca se encoló —porque el publicador estaba apagado— no es una operación
   * que falte enviar: es una que no existe para esta integración, y contarla
   * acá haría que Contabilidad reclamara algo que nadie le va a mandar.
   */
  const filas = await tx.integrationOutbox.findMany({
    where: {
      destino: 'CONTABILIDAD',
      tipo: { in: [...cfg.tipos] },
      sobre: { path: ['metadatos', 'fechaEconomica'], equals: fecha },
    },
    orderBy: { createdAt: 'asc' },
  });

  const delDia = filas.filter((f) => {
    const meta = (f.sobre as { metadatos?: { sucursal?: string | null } })?.metadatos;
    return (meta?.sucursal ?? null) === sucursal;
  });

  const operaciones: OperacionDelControl[] = delDia.map((f) => {
    const meta = (f.sobre as { metadatos?: { operacion?: { tipo?: string; id?: string } } })
      ?.metadatos;
    const op: OperacionDelControl = {
      tipo: f.tipo,
      clave: f.eventKey,
      operacionId: meta?.operacion?.id ?? f.id,
      sucursal,
      estadoEnvio: ESTADO_PARA_EL_CONTRATO[f.estado] ?? 'ERROR',
    };
    if (meta?.operacion?.tipo) op.operacionTipo = meta.operacion.tipo;
    const importe = importeDelSobre(f.sobre);
    if (!importe.isZero()) op.importe = importe.toFixed(2);
    /*
     * El motivo del fallo viaja, recortado.
     *
     * Sin él, «ERROR» obliga a entrar a nuestra base para saber qué pasó, y
     * quien mira el control es del otro lado. El contrato lo limita a 300
     * caracteres: se recorta acá y no se confía en que el error sea corto.
     */
    if (f.ultimoError) op.motivo = f.ultimoError.slice(0, 300);
    return op;
  });

  const porTipo = [...cfg.tipos]
    .map((tipo) => {
      const suyas = operaciones.filter((o) => o.tipo === tipo);
      const importe = suyas.reduce((acc, o) => acc.plus(o.importe ?? '0'), new Decimal(0));
      return { tipo, operaciones: suyas.length, importe: importe.toFixed(2) };
    })
    /*
     * Los tipos sin una sola operación no se informan.
     *
     * Un «PAGO_PROVEEDOR: 0 operaciones, $ 0,00» no dice que no hubo pagos:
     * dice lo mismo que no decir nada, y encima ocupa lugar en un control que
     * se lee para encontrar lo que falta. Si un día no hubo eventos de ningún
     * tipo, no se manda el control.
     */
    .filter((t) => t.operaciones > 0);

  if (operaciones.length === 0) {
    return { encolado: false, motivo: 'no hubo operaciones ese día en esa sucursal', operaciones: 0 };
  }

  const sobre: Sobre = {
    contrato: cfg.contrato,
    version: 1,
    ambiente: destino.ambiente,
    sintetico: destino.sintetico,
    clave: claveDelControl,
    tipo: 'CONTROL_CONCILIACION',
    emitidoEn: new Date().toISOString(),
    metadatos: {
      sistemaOrigen: sistema,
      operacion: { tipo: 'CONTROL_CONCILIACION', id: `${fecha}|${sucursal ?? 'sin-sucursal'}` },
      // Un control diario no tiene comprobante: no es un hecho económico.
      comprobante: null,
      sucursal,
      entidadCuit: cuitDelComprador(),
      fechaEconomica: fecha,
      fechaRegistro: new Date().toISOString(),
    },
    contenido: {
      fecha,
      sucursal,
      generacion,
      generadoEn: new Date().toISOString(),
      tipos: porTipo.map((t) => t.tipo),
      operaciones,
      totales: { porTipo },
    },
  };

  const resultado = await encolar(tx, 'CONTABILIDAD', sobre, {});
  return { ...resultado, operaciones: operaciones.length };
}

/**
 * Los días y sucursales que todavía no tienen control, hasta una fecha.
 *
 * Es lo que usa la ruta de envío para no depender de que alguien se acuerde:
 * se pregunta qué días con movimiento quedaron sin control y se los manda.
 */
export async function diasSinControl(
  hasta: string,
  sistema: SistemaDelControl = 'COMPRAS',
): Promise<{ fecha: string; sucursal: string | null }[]> {
  const cfg = POR_SISTEMA[sistema];

  /*
   * Los controles que ya existen, **de este sistema**.
   *
   * El filtro por contrato no es cosmética. Los dos sistemas usan el mismo tipo
   * `CONTROL_CONCILIACION` en la misma bandeja: sin filtrar, el control de
   * Compras del martes contaría como si Stock también lo hubiera hecho, y el de
   * Stock nunca se generaría. El síntoma del otro lado sería «Stock nunca manda
   * su control», que es justo lo que el control existe para detectar.
   */
  const generados = await prisma.integrationOutbox.findMany({
    where: {
      destino: 'CONTABILIDAD',
      tipo: 'CONTROL_CONCILIACION',
      contrato: cfg.contrato,
    },
    select: { sobre: true },
  });
  const yaHechos = new Set(
    generados.map((g) => {
      const c = (g.sobre as { contenido?: { fecha?: string; sucursal?: string | null } })?.contenido;
      return `${c?.fecha}|${c?.sucursal ?? 'sin-sucursal'}`;
    }),
  );

  const conMovimiento = await prisma.integrationOutbox.findMany({
    where: { destino: 'CONTABILIDAD', tipo: { in: [...cfg.tipos] } },
    select: { sobre: true },
  });

  const pendientes = new Map<string, { fecha: string; sucursal: string | null }>();
  for (const f of conMovimiento) {
    const meta = (f.sobre as { metadatos?: { fechaEconomica?: string; sucursal?: string | null } })
      ?.metadatos;
    const fecha = meta?.fechaEconomica;
    if (!fecha || fecha > hasta) continue;
    const sucursal = meta?.sucursal ?? null;
    const id = `${fecha}|${sucursal ?? 'sin-sucursal'}`;
    if (yaHechos.has(id)) continue;
    pendientes.set(id, { fecha, sucursal });
  }
  return [...pendientes.values()].sort((a, b) => a.fecha.localeCompare(b.fecha));
}
