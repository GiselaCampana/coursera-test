/**
 * Catálogo de permisos.
 *
 * Los roles viven en la base y guardan una lista de estos códigos, así que se
 * pueden crear roles nuevos (supervisor, encargado, contador) desde
 * Configuración sin tocar el código. Lo único que exige código nuevo es
 * inventar una capacidad que hoy no existe.
 */
export const PERMISSIONS = {
  COMPROBANTES_CARGAR: 'comprobantes.cargar',
  COMPROBANTES_VER: 'comprobantes.ver',
  COMPROBANTES_VALIDAR: 'comprobantes.validar',
  COMPROBANTES_ANULAR: 'comprobantes.anular',
  PAGOS_VER: 'pagos.ver',
  PAGOS_CONFIRMAR: 'pagos.confirmar',
  PAGOS_REPROGRAMAR: 'pagos.reprogramar',
  PRODUCTOS_GESTIONAR: 'productos.gestionar',
  PROVEEDORES_GESTIONAR: 'proveedores.gestionar',
  SUCURSALES_GESTIONAR: 'sucursales.gestionar',
  USUARIOS_GESTIONAR: 'usuarios.gestionar',
  ROLES_GESTIONAR: 'roles.gestionar',
  PRECIOS_VER: 'precios.ver',
  PRECIOS_GESTIONAR: 'precios.gestionar',
  REPORTES_VER: 'reportes.ver',
  AUDITORIA_VER: 'auditoria.ver',
  ALMACENAMIENTO_GESTIONAR: 'almacenamiento.gestionar',
  /**
   * Mandar a Control de Stock la mercadería de una compra.
   *
   * Es su propio permiso y no cuelga de «validar comprobantes» a propósito:
   * mueve existencias en OTRA aplicación, que es una consecuencia distinta de
   * la misma compra. Quien revisa facturas no tiene por qué poder tocar el
   * stock del local, y quien lo toca tiene que estar nombrado.
   */
  STOCK_SINCRONIZAR: 'stock.sincronizar',

  /* ---------------------------------------------------------------------- *
   * Stock ERP. Módulo propio de Compras, con sus propias tablas. Nada de
   * esto habla con Control de Stock, que sigue siendo otra aplicación.
   * ---------------------------------------------------------------------- */

  /** Entrar al módulo y mirar. No aprueba ni cambia nada. */
  STOCKERP_VER: 'stockerp.ver',
  /**
   * Aprobar la unidad de existencia de un artículo, y administrar sus
   * presentaciones de compra.
   *
   * Es la decisión que fija qué significa «uno» para ese artículo en el libro
   * de existencias. Una vez que haya movimientos, cambiarla reinterpretaría el
   * pasado, así que no cuelga de «administrar productos»: se otorga a dedo.
   */
  STOCKERP_UNIDADES_CONFIGURAR: 'stockerp.unidades.configurar',
  /** Ver el historial y la auditoría del módulo. */
  STOCKERP_AUDITORIA_VER: 'stockerp.auditoria.ver',

  /**
   * Consultar el libro de existencias: movimientos, saldos y su recorrido.
   *
   * Separado de `stockerp.ver` porque son dos cosas distintas. `stockerp.ver`
   * deja entrar al módulo y mirar configuración; esto deja leer CUÁNTO hay y
   * cuánto hubo, que en una fiambrería es información comercial: revela
   * volúmenes de compra, qué se mueve y qué no.
   *
   * Es de LECTURA y no otorga ninguna capacidad de modificación. Eso no es una
   * promesa del nombre: ninguna función que lo exige escribe una fila de
   * existencias, y hay una prueba que lo comprueba.
   */
  STOCKERP_MOVIMIENTOS_VER: 'stockerp.movimientos.ver',

  /**
   * Ver el diagnóstico de integridad.
   *
   * Aparte de los movimientos porque contesta otra pregunta y la contesta de
   * otra manera: compara la proyección contra el libro y expone divergencias.
   * Una divergencia es información delicada —dice que algo no cierra— y
   * conviene que quien la mire sepa qué está mirando.
   *
   * También de lectura. El diagnóstico DETECTA y jamás repara: no hay botón, no
   * hay función y no hay camino.
   */
  STOCKERP_INTEGRIDAD_VER: 'stockerp.integridad.ver',

  /**
   * Preparar una apertura y cargar conteos.
   *
   * Separado de confirmarla a propósito: contar es el trabajo de recorrer la
   * góndola con el teléfono, y lo hace quien está ahí. Confirmar es el acto que
   * escribe el libro, y ése lo firma otra persona. Que sean el mismo permiso
   * haría que cualquiera que cuenta pueda también inaugurar el inventario.
   */
  STOCKERP_APERTURA_PREPARAR: 'stockerp.apertura.preparar',

  /**
   * Encender o apagar el interruptor de aperturas reales.
   *
   * Es el permiso más sensible del módulo: gobierna si una apertura con datos
   * de verdad puede asentarse en el libro.
   */
  STOCKERP_MODULO_CONFIGURAR: 'stockerp.modulo.configurar',

  /**
   * Confirmar la apertura de existencias de una sucursal.
   *
   * En la fase 2 era una capacidad declarada y vacía; la fase 3 la implementa.
   * Escribe el libro, fija el corte y deja la sucursal operativa, así que se
   * otorga a dedo y nunca por ser administrador.
   */
  STOCKERP_APERTURA_CONFIRMAR: 'stockerp.apertura.confirmar',

  /** Marcar que una sucursal no maneja un artículo, o habilitarlo. */
  STOCKERP_ACTIVACION_HABILITAR: 'stockerp.activacion.habilitar',

  /**
   * Preparar la recepción de una compra: abrir la vista previa, ver qué
   * renglones impactarían y con qué conversiones, cargar la fecha y hora en que
   * llegó la mercadería.
   *
   * NO es sensible, y la razón es la misma que en la apertura: mirar y preparar
   * no escribe el libro. Quien recibe el camión tiene que poder ver qué va a
   * entrar antes de que entre; si eso exigiera el permiso sensible, en la
   * práctica nadie revisaría nada y se confirmaría a ciegas.
   */
  STOCKERP_RECEPCION_PREPARAR: 'stockerp.recepcion.preparar',

  /**
   * Ver las recepciones: la bandeja de lo que hay para recibir y la vista previa
   * de un comprobante antes de confirmarlo.
   *
   * Existe aparte de `stockerp.ver` porque el perfil operativo necesita esto y
   * NO puede tener aquello. `stockerp.ver` abre el módulo entero: las mermas
   * registradas vienen con su saldo anterior y su saldo resultante, los
   * recuentos muestran el saldo esperado y la diferencia, y las aperturas
   * muestran lo contado. Con cualquiera de esas tres, quien va a contar ya sabe
   * qué le va a dar: el recuento deja de ser ciego.
   *
   * Recibir mercadería contra una factura o un remito es otra cosa: ahí el
   * papel dice cuánto tiene que haber llegado, y controlar que llegó eso no
   * revela ninguna existencia. Por eso esta puerta se abre sola.
   */
  STOCKERP_RECEPCION_VER: 'stockerp.recepcion.ver',

  /**
   * Confirmar la recepción: el acto que asienta los movimientos de mercadería,
   * o que registra que el comprobante ya estaba comprendido en la apertura.
   *
   * Sensible. Es la única puerta por la que entra mercadería al libro, y una
   * recepción de más no se ve hasta el siguiente recuento.
   */
  STOCKERP_RECEPCION_CONFIRMAR: 'stockerp.recepcion.confirmar',

  /**
   * Documentar una decisión sobre mercadería anterior o igual al corte.
   *
   * ES LO QUE **NO** HABILITA lo que su nombre sugiere. No deja registrar un
   * movimiento con fecha efectiva anterior al corte: eso sumaría historia vieja
   * sobre un saldo de apertura que ya la contiene, y duplicaría existencias. El
   * disparador `stock_ingreso_posterior_al_corte` lo frena en la base y no
   * tiene puerta de escape, ni para quien tenga este permiso.
   *
   * Lo único que habilita es dejar constancia auditada de la decisión —con
   * motivo, sin movimientos— sobre un comprobante que llegó antes del corte.
   * Si alguien sostiene que esa mercadería no se contó, la recepción se bloquea
   * y se resuelve con un `INVENTORY_CORRECTION` en una fase futura, que todavía
   * no existe.
   */
  STOCKERP_EXCEPCION_HISTORICA: 'stockerp.excepcion.historica',

  /**
   * Preparar un traslado: armar el borrador, elegir origen y destino, agregar
   * renglones, mirar la revisión previa y cancelar un borrador.
   *
   * NO es sensible, por lo mismo que preparar una apertura o una recepción: un
   * borrador no escribe el libro y no mueve una sola existencia. Quien arma el
   * pedido para la otra sucursal tiene que poder verlo entero antes de que
   * alguien lo despache.
   */
  STOCKERP_TRASLADO_PREPARAR: 'stockerp.traslado.preparar',

  /**
   * Despachar: el acto que saca la mercadería del origen.
   *
   * Sensible. Baja el saldo de una sucursal de verdad, y la mercadería queda en
   * tránsito hasta que alguien la reciba: un despacho de más deja faltante en
   * origen y nada en destino, que es la forma más incómoda de perder existencias.
   */
  STOCKERP_TRASLADO_DESPACHAR: 'stockerp.traslado.despachar',

  /**
   * Recibir: el acto que ingresa la mercadería al destino y cierra el traslado.
   *
   * Sensible, y separado del despacho a propósito. Son dos personas en dos
   * sucursales distintas, y que la misma pueda hacer las dos cosas es una
   * decisión de la cadena, no un detalle técnico: acá lo que corresponde es que
   * el permiso lo permita nombrar por separado.
   */
  STOCKERP_TRASLADO_RECIBIR: 'stockerp.traslado.recibir',

  /*
   * Los dos de abajo siguen nombrando capacidades que TODAVÍA NO EXISTEN: no
   * hay ajustes ni reversiones. Se declaran por una sola razón, y es la que
   * importa: la lista de permisos sensibles que NO entran en el rol
   * administrador tiene que poder nombrarlos, y una prueba tiene que poder
   * comprobar que no entran. Un permiso que no existe no se puede dejar afuera,
   * y el día que la capacidad llegue nadie se acordaría de excluirlo.
   */
  /**
   * Abrir un recuento correctivo y cargar las cantidades físicas contadas.
   *
   * NO es sensible, por lo mismo que preparar una apertura, una recepción o un
   * traslado: contar no escribe el libro. Quien recorre la góndola con el
   * teléfono tiene que poder anotar lo que ve; confirmar el ajuste que surge de
   * esa cuenta es otro acto, con otro permiso.
   */
  STOCKERP_RECUENTO_PREPARAR: 'stockerp.recuento.preparar',

  /**
   * Pedir una auditoría de existencias: qué contar, en qué sucursal, quién y
   * cuándo. Es de los propietarios.
   *
   * No escribe el libro ni toca ningún saldo, así que no es sensible. Lo que
   * decide es a quién le aparece una tarea de contar, y esa decisión no puede
   * estar del lado del que cuenta: si el empleado eligiera qué auditar y
   * cuándo, la auditoría dejaría de serlo.
   */
  STOCKERP_RECUENTO_SOLICITAR: 'stockerp.recuento.solicitar',

  /**
   * Contar lo que a uno le pidieron, y nada más.
   *
   * Es el permiso del perfil operativo. Habilita ver las auditorías asignadas,
   * cargar cantidades y enviarlas; NO habilita abrir un recuento por cuenta
   * propia, ni ver el saldo esperado, ni la diferencia, ni resolver nada. El
   * corte lo hace el servicio, no este nombre: ver `stock-erp-auditoria.ts`.
   *
   * Se llama «recuento» y no «auditoría» a propósito: `stockerp.auditoria.ver`
   * ya existe y significa otra cosa —el registro de auditoría del módulo—, y
   * dos permisos que se leen igual y hacen cosas distintas es una trampa.
   */
  STOCKERP_RECUENTO_CONTAR: 'stockerp.recuento.contar',

  /**
   * Fijar qué desvío es normal para un artículo, una familia o un rubro.
   *
   * De los propietarios. No escribe el libro ni mueve un saldo, pero decide
   * cuándo una diferencia deja de llamar la atención, y eso no puede estar del
   * lado del que cuenta: quien pudiera subir su propia tolerancia tendría una
   * forma de hacer desaparecer un faltante sin tocar una sola existencia.
   *
   * No está en `PERMISOS_SENSIBLES_DE_STOCK_ERP` porque el criterio de esa
   * lista es otro —capacidades que reinterpretan existencias sin un papel
   * detrás—, y una tolerancia no cambia ninguna cantidad: la diferencia
   * completa se sigue guardando y se sigue viendo, junto con la tolerancia que
   * se le aplicó y quién la fijó.
   */
  STOCKERP_TOLERANCIA_CONFIGURAR: 'stockerp.tolerancia.configurar',

  /**
   * Resolver una diferencia de auditoría: aceptarla, mandar a contar de nuevo,
   * dejarla en investigación o clasificar qué pasó.
   *
   * De los propietarios, y de nadie más. Nada de esto mueve el saldo: **aprobar
   * el ajuste, que sí lo mueve, sigue exigiendo `stockerp.ajuste`**, que es
   * sensible y se otorga por nombre. Son dos actos distintos a propósito —decir
   * qué pasó y cambiar el libro— y por eso son dos permisos.
   */
  STOCKERP_RECUENTO_RESOLVER: 'stockerp.recuento.resolver',

  /**
   * Configurar los programas de auditoría: qué se cuenta solo, dónde, cada
   * cuánto y entre qué horas.
   *
   * De los propietarios, y por una razón más fuerte que la costumbre: **quien
   * pudiera leer un programa sabría cuándo le va a tocar**. Toda la
   * programación está construida para que eso no se pueda deducir —la hora se
   * sortea, el día cambia de una semana a la otra, la elección aleatoria se
   * siembra—, y dejar que el que cuenta lea la configuración tiraría todo eso
   * abajo de una.
   *
   * Habilita también las sugerencias por riesgo, que dicen qué artículos vienen
   * dando diferencias: saber cuáles son los mirados es casi tan útil, para
   * quien quiera que le dé bien, como saber cuándo.
   */
  STOCKERP_AUDITORIA_PROGRAMAR: 'stockerp.auditoria.programar',

  /**
   * Registrar una merma: mercadería que se perdió, con su causa.
   *
   * Sensible. Baja el saldo de una sucursal real sin ningún comprobante detrás, y
   * una merma de más es indistinguible de un faltante no declarado.
   */
  STOCKERP_MERMA: 'stockerp.merma',

  /** Ajustar existencias sin un comprobante que lo respalde. */
  STOCKERP_AJUSTE: 'stockerp.ajuste',
  /** Reversar un movimiento ya asentado en el libro. */
  STOCKERP_REVERSAR: 'stockerp.reversar',
} as const;

export type Permission = (typeof PERMISSIONS)[keyof typeof PERMISSIONS];

export const ALL_PERMISSIONS: Permission[] = Object.values(PERMISSIONS);

export const PERMISSION_LABEL: Record<Permission, string> = {
  'comprobantes.cargar': 'Cargar comprobantes',
  'comprobantes.ver': 'Consultar comprobantes',
  'comprobantes.validar': 'Revisar y confirmar comprobantes',
  'comprobantes.anular': 'Anular comprobantes (con motivo)',
  'pagos.ver': 'Consultar la agenda de pagos',
  'pagos.confirmar': 'Confirmar pagos',
  'pagos.reprogramar': 'Reprogramar o cancelar pagos',
  'productos.gestionar': 'Administrar productos y alias',
  'proveedores.gestionar': 'Administrar proveedores y condiciones',
  'sucursales.gestionar': 'Administrar sucursales',
  'usuarios.gestionar': 'Administrar usuarios',
  'roles.gestionar': 'Administrar roles y permisos',
  'precios.ver': 'Consultar precios y costos',
  'precios.gestionar': 'Definir márgenes y aprobar precios de venta',
  'reportes.ver': 'Ver reportes de compras',
  'auditoria.ver': 'Consultar la auditoría',
  'almacenamiento.gestionar': 'Archivar comprobantes y liberar espacio',
  'stock.sincronizar': 'Enviar movimientos de mercadería a Control de Stock',
  'stockerp.ver': 'Ver el módulo Stock ERP',
  'stockerp.unidades.configurar': 'Aprobar unidades de existencia y presentaciones de compra',
  'stockerp.auditoria.ver': 'Ver el historial y la auditoría de Stock ERP',
  'stockerp.movimientos.ver': 'Consultar saldos y movimientos del libro de existencias',
  'stockerp.integridad.ver': 'Ver el diagnóstico de integridad del libro (sólo lectura)',
  'stockerp.apertura.preparar': 'Preparar aperturas de Stock ERP y cargar conteos',
  'stockerp.apertura.confirmar': 'Confirmar la apertura de existencias de una sucursal',
  'stockerp.activacion.habilitar': 'Decidir qué artículos maneja cada sucursal',
  'stockerp.modulo.configurar':
    'Encender o apagar las aperturas y recepciones reales de Stock ERP',
  'stockerp.recepcion.preparar': 'Preparar recepciones de compras y ver su vista previa',
  'stockerp.recepcion.ver': 'Ver las recepciones pendientes de su sucursal',
  'stockerp.recepcion.confirmar': 'Confirmar la recepción de mercadería de una compra',
  'stockerp.excepcion.historica':
    'Documentar una decisión sobre mercadería anterior al corte (sin movimientos)',
  'stockerp.traslado.preparar': 'Preparar traslados entre sucursales y ver su revisión previa',
  'stockerp.traslado.despachar': 'Despachar un traslado: sacar la mercadería del origen',
  'stockerp.traslado.recibir': 'Recibir un traslado en destino y cerrarlo',
  'stockerp.recuento.preparar': 'Abrir recuentos correctivos y cargar cantidades contadas',
  'stockerp.recuento.solicitar': 'Pedir auditorías de existencias y asignarlas',
  'stockerp.recuento.contar': 'Contar las auditorías asignadas, a ciegas',
  'stockerp.tolerancia.configurar':
    'Fijar qué desvío es normal por artículo, familia o rubro',
  'stockerp.recuento.resolver': 'Resolver las diferencias de una auditoría de existencias',
  'stockerp.auditoria.programar':
    'Configurar auditorías programadas, aleatorias y por riesgo',
  'stockerp.merma': 'Registrar mermas de mercadería, con su causa',
  'stockerp.ajuste': 'Confirmar recuentos correctivos y sus ajustes de existencias',
  'stockerp.reversar': 'Reversar una merma, un ajuste o el despacho de un traslado',
};

/**
 * Los permisos que NO entran solos en el rol administrador.
 *
 * HALLAZGO que obligó a escribir esto: `ADMIN_PERMISSIONS` era
 * `[...ALL_PERMISSIONS]`, así que **todo permiso nuevo caía en el rol
 * administrador por el solo hecho de existir**. Para Compras eso era discutible
 * pero inofensivo; para Stock ERP no lo es. Aprobar la unidad de existencia de
 * un artículo fija qué significa «uno» en el libro, y un ajuste o una reversión
 * cambian existencias sin un papel detrás. Capacidades así se otorgan a una
 * persona por su nombre, no se heredan por ser administrador.
 *
 * Quien las necesite las recibe desde Configuración → Roles, que es una
 * decisión con autor y fecha. Lo que se pierde es comodidad; lo que se gana es
 * que nadie pueda reinterpretar un inventario sin que alguien lo haya decidido.
 */
export const PERMISOS_SENSIBLES_DE_STOCK_ERP: Permission[] = [
  PERMISSIONS.STOCKERP_UNIDADES_CONFIGURAR,
  PERMISSIONS.STOCKERP_APERTURA_CONFIRMAR,
  PERMISSIONS.STOCKERP_ACTIVACION_HABILITAR,
  PERMISSIONS.STOCKERP_MODULO_CONFIGURAR,
  PERMISSIONS.STOCKERP_RECEPCION_CONFIRMAR,
  PERMISSIONS.STOCKERP_TRASLADO_DESPACHAR,
  PERMISSIONS.STOCKERP_TRASLADO_RECIBIR,
  PERMISSIONS.STOCKERP_EXCEPCION_HISTORICA,
  PERMISSIONS.STOCKERP_MERMA,
  PERMISSIONS.STOCKERP_AJUSTE,
  PERMISSIONS.STOCKERP_REVERSAR,
];

/**
 * Permisos de los dos roles iniciales. Se siembran; después se editan en la app.
 *
 * `stock.sincronizar` sigue acá y no se toca: pertenece al transporte externo
 * retirado y queda congelado hasta que ese código se elimine en otra etapa.
 * Sacarlo ahora cambiaría el significado de un permiso que alguien pudo haber
 * asignado, y eso no es asunto de esta ronda.
 */
export const ADMIN_PERMISSIONS: Permission[] = ALL_PERMISSIONS.filter(
  (p) => !PERMISOS_SENSIBLES_DE_STOCK_ERP.includes(p),
);

/**
 * Lo operativo de Stock ERP: recibir mercadería contra un comprobante. Nada más.
 *
 * Es lo que hace alguien parado frente al camión, con el remito en la mano. **No entra acá**
 * nada que reinterprete el libro sin un papel detrás: ni el ajuste que cierra un recuento, ni la
 * merma, ni la reversión, ni la activación de artículos por sucursal, ni la configuración de
 * unidades. Eso lo deciden Gisela o Mathías y sigue en su lado.
 *
 * **Y tampoco entran `stockerp.ver` ni `stockerp.recuento.preparar`**, que estuvieron acá unas
 * horas y se sacaron antes de desplegar nada. Los dos dejan deducir las existencias teóricas:
 * `stockerp.ver` abre las mermas con su saldo anterior y resultante, los recuentos con su saldo
 * esperado, y las aperturas con lo contado; y el recuento correctivo le devuelve al que cuenta la
 * diferencia contra el libro apenas guarda.
 *
 * Contar sí es del perfil operativo, pero por otra puerta: `stockerp.recuento.contar`, el de la
 * auditoría ciega, que no devuelve ni el saldo esperado ni la diferencia. Esa fue la salida al
 * problema de arriba —no aflojar `recuento.preparar`, sino construir un recuento que no diga
 * nada—. Tampoco entran los dos de la resolución, `stockerp.recuento.resolver` y
 * `stockerp.tolerancia.configurar`: la pantalla de diferencias muestra el saldo del libro de cada
 * línea, y quien pudiera fijar su propia tolerancia tendría cómo tapar un faltante.
 *
 * `stockerp.recepcion.confirmar` está en `PERMISOS_SENSIBLES_DE_STOCK_ERP`, que
 * son los que el rol administrador no hereda por existir. Dárselo acá al
 * operador no contradice esa regla: la regla dice que estos permisos se
 * otorgan por una decisión con autor, y esta es la decisión —quien recibe la
 * mercadería es quien la controla, y pedirle a un propietario que confirme
 * cada recepción desde otra pantalla convertiría el control en un trámite—.
 */
export const PERMISOS_OPERATIVOS_DE_STOCK_ERP: Permission[] = [
  PERMISSIONS.STOCKERP_RECEPCION_VER,
  PERMISSIONS.STOCKERP_RECEPCION_PREPARAR,
  PERMISSIONS.STOCKERP_RECEPCION_CONFIRMAR,
  PERMISSIONS.STOCKERP_RECUENTO_CONTAR,
];

/**
 * El perfil operativo: Operador y Cajero.
 *
 * Carga comprobantes, los revisa y recibe la mercadería contra el comprobante. **No ve
 * nada económico**: ni vencimientos, ni deuda con proveedores, ni compras
 * valorizadas, ni costos, ni marcajes, ni precios, ni rentabilidad. No es que
 * se le escondan los botones: no tiene los permisos, y las pantallas los exigen
 * en el servidor.
 *
 * Por qué se sacaron `pagos.ver`, `precios.ver` e `informes.ver`: los tenía de
 * una etapa en la que el único usuario era quien administraba. Un empleado de
 * sucursal no necesita saber cuánto se le debe a un proveedor ni con qué
 * marcaje se vende lo que acaba de recibir, y esa información no se le pide que
 * la cuide: directamente no se le muestra.
 */
export const OPERADOR_PERMISSIONS: Permission[] = [
  PERMISSIONS.COMPROBANTES_CARGAR,
  PERMISSIONS.COMPROBANTES_VER,
  PERMISSIONS.COMPROBANTES_VALIDAR,
  ...PERMISOS_OPERATIVOS_DE_STOCK_ERP,
];

/**
 * El cajero hace lo mismo que el operador en lo que toca a esta aplicación:
 * carga lo que llega al local y controla lo que recibe. Es un rol aparte
 * porque en la operatoria son puestos distintos, y porque el día que uno de los
 * dos necesite algo que el otro no, hay dónde ponerlo sin tocar al otro.
 */
export const CAJERO_PERMISSIONS: Permission[] = [...OPERADOR_PERMISSIONS];

/** Ejemplo de rol adicional: mira todo pero no toca nada. */
export const SUPERVISOR_PERMISSIONS: Permission[] = [
  PERMISSIONS.COMPROBANTES_VER,
  PERMISSIONS.PAGOS_VER,
  PERMISSIONS.PRECIOS_VER,
  PERMISSIONS.REPORTES_VER,
];

export function isValidPermission(value: string): value is Permission {
  return (ALL_PERMISSIONS as string[]).includes(value);
}
