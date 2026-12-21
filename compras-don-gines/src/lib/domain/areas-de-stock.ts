import { PERMISSIONS, type Permission } from '@/lib/auth/permissions';

/**
 * **Las áreas de Stock ERP, en una sola lista.**
 *
 * El módulo quedó con quince pantallas y ninguna puerta: cada una enlazaba a
 * dos o tres vecinas, elegidas a mano cuando se escribió, así que había
 * pantallas a las que sólo se llegaba escribiendo la dirección —y escribir una
 * dirección desde el teléfono, parado en una sucursal, no es una forma de
 * navegar—. Esta lista es esa puerta, y vive acá y no dentro de la pantalla
 * que la dibuja por dos razones:
 *
 * 1. La portada de áreas (`/admin`) necesita saber si una persona tiene algo
 *    que hacer en Stock ERP **antes** de ofrecerle el enlace, y eso es la misma
 *    pregunta que responde esta lista.
 * 2. Una pantalla nueva se agrega en un solo lugar. Si cada índice tuviera su
 *    propia copia, la pantalla nueva aparecería en uno y no en el otro, que es
 *    exactamente el estado del que venimos.
 *
 * Los permisos de cada área son los que **esa pantalla exige en el servidor**,
 * no una lista paralela: mostrar un enlace que después se cierra es peor que no
 * mostrarlo, porque parece una falla del sistema y no una decisión. Esconder el
 * enlace tampoco es la defensa —cada pantalla vuelve a exigir lo suyo—; acá
 * sólo se evita ofrecer una puerta que está cerrada.
 */
export type AreaDeStock = {
  /** El grupo con el que se agrupa en el índice. */
  grupo: 'El día a día' | 'Auditoría de existencias' | 'Control y configuración';
  ruta: string;
  titulo: string;
  descripcion: string;
  /** Alcanza con **uno** de estos permisos para que la pantalla abra. */
  permisos: Permission[];
};

export const AREAS_DE_STOCK: AreaDeStock[] = [
  {
    grupo: 'El día a día',
    ruta: '/stock-erp/existencias',
    titulo: 'Existencias',
    descripcion: 'Qué hay hoy en cada sucursal, artículo por artículo.',
    permisos: [PERMISSIONS.STOCKERP_MOVIMIENTOS_VER],
  },
  {
    grupo: 'El día a día',
    ruta: '/stock-erp/recepciones',
    titulo: 'Recepciones',
    descripcion: 'Recibir la mercadería contra el remito o la factura.',
    permisos: [PERMISSIONS.STOCKERP_RECEPCION_VER, PERMISSIONS.STOCKERP_VER],
  },
  {
    grupo: 'El día a día',
    ruta: '/stock-erp/traslados',
    titulo: 'Traslados',
    descripcion: 'Mandar mercadería de una sucursal a otra, despacharla y recibirla.',
    permisos: [PERMISSIONS.STOCKERP_VER],
  },
  {
    grupo: 'El día a día',
    ruta: '/stock-erp/ventas',
    titulo: 'Ventas que descuentan',
    descripcion: 'Lo que vendió cada caja y qué quedó esperando para descontarse.',
    permisos: [PERMISSIONS.STOCKERP_MOVIMIENTOS_VER],
  },
  {
    grupo: 'El día a día',
    ruta: '/stock-erp/movimientos',
    titulo: 'Movimientos',
    descripcion: 'Cada entrada y cada salida, con su origen y su autor.',
    permisos: [PERMISSIONS.STOCKERP_MOVIMIENTOS_VER],
  },
  {
    grupo: 'El día a día',
    ruta: '/stock-erp/control',
    titulo: 'Control por artículo',
    descripcion:
      'Pesar artículos de a poco y sumarlos al control. Lo no pesado queda sin control y no bloquea.',
    permisos: [PERMISSIONS.STOCKERP_APERTURA_PREPARAR],
  },
  {
    grupo: 'El día a día',
    ruta: '/stock-erp/aperturas',
    titulo: 'Aperturas',
    descripcion: 'El inicio del control de cada sucursal (puede empezar con un solo artículo).',
    permisos: [PERMISSIONS.STOCKERP_VER],
  },
  {
    grupo: 'El día a día',
    ruta: '/stock-erp/correcciones',
    titulo: 'Correcciones',
    descripcion: 'Mermas, recuentos correctivos y reversiones.',
    permisos: [PERMISSIONS.STOCKERP_VER],
  },

  {
    grupo: 'Auditoría de existencias',
    ruta: '/stock-erp/auditorias',
    titulo: 'Recuentos para contar',
    descripcion: 'Lo que hay que contar. No muestra el saldo del libro ni la diferencia.',
    permisos: [PERMISSIONS.STOCKERP_RECUENTO_CONTAR],
  },
  {
    grupo: 'Auditoría de existencias',
    ruta: '/stock-erp/alertas',
    titulo: 'Alertas',
    descripcion: 'Las diferencias que aparecieron y todavía no se resolvieron.',
    permisos: [PERMISSIONS.STOCKERP_RECUENTO_RESOLVER],
  },
  {
    grupo: 'Auditoría de existencias',
    ruta: '/stock-erp/diferencias',
    titulo: 'Diferencias',
    descripcion: 'Resolver cada diferencia: ajustar, volver a contar o investigar.',
    permisos: [PERMISSIONS.STOCKERP_RECUENTO_RESOLVER],
  },
  {
    grupo: 'Auditoría de existencias',
    ruta: '/stock-erp/programas',
    titulo: 'Programas de auditoría',
    descripcion: 'Cada cuánto se cuenta, qué se cuenta y a quién le toca.',
    permisos: [PERMISSIONS.STOCKERP_AUDITORIA_PROGRAMAR],
  },
  {
    grupo: 'Auditoría de existencias',
    ruta: '/stock-erp/cumplimiento',
    titulo: 'Cumplimiento y pérdidas',
    descripcion: 'Qué auditorías no se hicieron y cuánto costaron las diferencias.',
    permisos: [PERMISSIONS.STOCKERP_RECUENTO_RESOLVER],
  },
  {
    grupo: 'Auditoría de existencias',
    ruta: '/stock-erp/tolerancias',
    titulo: 'Tolerancias',
    descripcion: 'Cuánta diferencia es normal en cada artículo antes de dar aviso.',
    permisos: [PERMISSIONS.STOCKERP_TOLERANCIA_CONFIGURAR],
  },

  {
    grupo: 'Control y configuración',
    ruta: '/stock-erp/integridad',
    titulo: 'Integridad',
    descripcion: 'Si el libro cierra: los saldos contra la suma de los movimientos.',
    permisos: [PERMISSIONS.STOCKERP_INTEGRIDAD_VER],
  },
  {
    grupo: 'Control y configuración',
    ruta: '/stock-erp/auditoria',
    titulo: 'Registro de auditoría',
    descripcion: 'Quién hizo qué en Stock ERP, con fecha y hora.',
    permisos: [PERMISSIONS.STOCKERP_AUDITORIA_VER],
  },
  {
    grupo: 'Control y configuración',
    ruta: '/stock-erp/interruptores',
    titulo: 'Interruptores del módulo',
    descripcion: 'Qué partes de Stock ERP escriben el libro de existencias, y quién las encendió.',
    permisos: [PERMISSIONS.STOCKERP_MODULO_CONFIGURAR],
  },
  {
    grupo: 'Control y configuración',
    ruta: '/stock-erp/unidades',
    titulo: 'Unidades',
    descripcion: 'En qué unidad se cuenta cada artículo, y las diferencias con el proveedor.',
    permisos: [PERMISSIONS.STOCKERP_UNIDADES_CONFIGURAR],
  },
];

/** Los grupos, en el orden en que se muestran. */
export const GRUPOS_DE_STOCK = [
  'El día a día',
  'Auditoría de existencias',
  'Control y configuración',
] as const;

/**
 * Los permisos con los que Stock ERP tiene **algo** que ofrecer.
 *
 * Es lo que mira la portada de áreas para decidir si la tarjeta de Stock es un
 * enlace o una explicación. Se deriva de la lista de arriba a propósito: una
 * pantalla nueva con un permiso nuevo entra sola.
 */
export const PERMISOS_QUE_ABREN_STOCK: Permission[] = Array.from(
  new Set(AREAS_DE_STOCK.flatMap((a) => a.permisos)),
);
