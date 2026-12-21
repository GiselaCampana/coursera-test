import 'server-only';
import { headers } from 'next/headers';
import { prisma, type Prisma } from '@/lib/db';

/**
 * Auditoría de operaciones sensibles.
 *
 * Nunca hace fallar la operación que está auditando: si el registro no se puede
 * escribir, se deja constancia en el log del servidor y la operación sigue. Un
 * problema al auditar no puede convertirse en una factura que no se guarda.
 */

export const AUDIT_ACTIONS = {
  LOGIN: 'sesion.ingreso',
  PRODUCT_BACKFILL: 'productos.reasignados',
  CATALOG_IMPORTED: 'catalogo.importado',
  DOCUMENT_REPAIRED: 'comprobante.derivados_reparados',
  LOGIN_FAILED: 'sesion.ingreso_fallido',
  LOGOUT: 'sesion.salida',
  DOCUMENT_CREATED: 'comprobante.creado',
  DOCUMENT_READ: 'comprobante.leido',
  CENTAVOS_CONCILIADOS: 'comprobante.centavos_conciliados',
  DOCUMENT_CONFIRMED: 'comprobante.confirmado',
  /**
   * Lo que una persona corrigió a mano sobre lo que había leído el OCR.
   *
   * Es un asiento aparte del de confirmación a propósito: «se confirmó el
   * comprobante» y «se cambiaron estos siete valores respecto de lo leído» son
   * dos preguntas distintas, y la segunda es la que hay que poder contestar
   * meses después, cuando alguien discute un costo.
   */
  DOCUMENT_CORRECTED: 'comprobante.corregido_a_mano',
  DOCUMENT_OVERRIDDEN: 'comprobante.forzado',
  DOCUMENT_VOIDED: 'comprobante.anulado',
  DOCUMENT_REJECTED: 'comprobante.rechazado',
  CREDIT_NOTE_CONFIRMED: 'nota_credito.confirmada',
  PAYMENT_CONFIRMED: 'pago.confirmado',
  PAYMENT_RESCHEDULED: 'pago.reprogramado',
  PAYMENT_CANCELLED: 'pago.cancelado',
  PRICE_APPROVED: 'precio.aprobado',
  PRICE_REVIEW_DECIDED: 'precio.revision_decidida',
  ARTICULO_VINCULADO_A_VENTAS: 'articulo.vinculado_a_ventas',
  COSTO_DEVUELTO_A_LA_COLA: 'costo_a_ventas.devuelto_a_la_cola',
  USER_CREATED: 'usuario.creado',
  USER_UPDATED: 'usuario.modificado',
  PASSWORD_CHANGED: 'usuario.contrasena_cambiada',
  PASSWORD_CHANGE_FAILED: 'usuario.contrasena_cambio_fallido',
  PASSWORD_RECOVERED_BY_SEED: 'usuario.contrasena_restablecida_seed',
  ROLE_UPDATED: 'rol.modificado',
  BRANCH_UPDATED: 'sucursal.modificada',
  SUPPLIER_UPDATED: 'proveedor.modificado',
  SUPPLIER_CREATED_FROM_READING: 'proveedor.creado_desde_lectura',
  PRODUCT_UPDATED: 'producto.modificado',
  PRODUCT_ALIAS_LEARNED: 'producto.alias_aprendido',
  FAMILY_MARKUPS_UPDATED: 'familia.marcajes_modificados',
  GENERAL_MARKUPS_UPDATED: 'regla_general.marcajes_modificados',
  STOCK_SYNCED: 'catalogo.sincronizado_con_stock',
  IMAGENES_ARCHIVADAS: 'imagenes.archivadas',
  STOCK_DESPACHADO: 'stock.movimientos_despachados',
  /// Reenvío manual de un evento de integración agotado o en revisión.
  INTEGRATION_EVENT_REQUEUED: 'integracion.evento_reencolado',

  /* --- Stock ERP, fase 2: unidades y presentaciones --------------------- */
  STOCKERP_CONFIG_CREADA: 'stockerp.configuracion_creada',
  STOCKERP_UNIDAD_APROBADA: 'stockerp.unidad_aprobada',
  STOCKERP_UNIDAD_MODIFICADA: 'stockerp.unidad_modificada',
  STOCKERP_PRESENTACION_GUARDADA: 'stockerp.presentacion_guardada',
  /**
   * Alguien miró una diferencia entre el catálogo y la unidad aprobada y dijo
   * «ya sé, está bien así».
   *
   * Se audita porque es una decisión, no un descarte: la advertencia deja de
   * mostrarse y queda constancia de quién se hizo cargo de que las dos
   * unidades no coincidan.
   */
  STOCKERP_DISCREPANCIA_RECONOCIDA: 'stockerp.discrepancia_reconocida',
  /**
   * Un intento que el permiso frenó.
   *
   * Un rechazo por falta de permiso es justamente lo que hay que poder mirar
   * después: dice quién quiso tocar la unidad de existencia de un artículo.
   */
  STOCKERP_INTENTO_RECHAZADO: 'stockerp.intento_rechazado',

  /* --- Stock ERP, fase 3: la apertura --------------------------------- */
  STOCKERP_APERTURA_PREPARADA: 'stockerp.apertura_preparada',
  STOCKERP_APERTURA_SNAPSHOT: 'stockerp.apertura_snapshot_actualizado',
  STOCKERP_CONTEO_GUARDADO: 'stockerp.conteo_guardado',
  STOCKERP_CERO_CONFIRMADO: 'stockerp.cero_confirmado',
  STOCKERP_NO_SE_MANEJA: 'stockerp.no_se_maneja',
  STOCKERP_APERTURA_CONFIRMADA: 'stockerp.apertura_confirmada',
  STOCKERP_CONTROL_PESADO: 'stockerp.control_pesado',
  STOCKERP_CONTROL_ALTA: 'stockerp.control_alta',
  STOCKERP_APERTURA_SIMULTANEA: 'stockerp.apertura_simultanea',
  STOCKERP_CONFLICTO_DE_HUELLA: 'stockerp.conflicto_de_huella',
  STOCKERP_BLOQUEADO_INTERRUPTOR: 'stockerp.bloqueado_por_interruptor',
  STOCKERP_BLOQUEADO_UNIDAD: 'stockerp.bloqueado_por_unidad',
  STOCKERP_INTERRUPTOR_CAMBIADO: 'stockerp.interruptor_cambiado',

  /* --- Stock ERP, fase 9: las ventas descuentan ------------------------ */
  /**
   * Una venta de Ventas y Caja movió el saldo.
   *
   * Se registra sin usuario a propósito: no hubo ninguna persona de Compras en
   * el medio, el actor es la otra aplicación. Lo que queda escrito es qué se
   * movió y de qué venta salió, nunca la firma del sobre.
   */
  STOCKERP_VENTA_ASENTADA: 'stockerp.venta_asentada',
  STOCKERP_ELABORACION_ASENTADA: 'stockerp.elaboracion_asentada',
  /** Se encendió o se apagó el interruptor de ventas reales. */
  STOCKERP_VENTAS_INTERRUPTOR: 'stockerp.ventas_interruptor',

  /* --- Stock ERP, fase 4: la recepción de una compra ------------------- */
  /**
   * Se decidió qué pasa con la mercadería de un comprobante.
   *
   * Cubre las tres resoluciones, incluidas las dos que NO escriben libro:
   * «ya estaba en la apertura» y «no tiene mercadería con impacto». Auditar una
   * decisión sin movimiento es justamente lo que hace falta, porque después
   * nadie puede deducirla mirando el libro: ahí no hay nada que mirar.
   */
  STOCKERP_RECEPCION_DECIDIDA: 'stockerp.recepcion_decidida',
  /** La recepción asentó movimientos de mercadería en el libro. */
  STOCKERP_RECEPCION_APLICADA: 'stockerp.recepcion_aplicada',
  /**
   * Dos confirmaciones de la misma recepción al mismo tiempo.
   *
   * Una aplicó y la otra no. Se audita después del rollback, en una transacción
   * nueva, porque la que aborta no puede dejar rastro dentro de la suya.
   */
  STOCKERP_RECEPCION_SIMULTANEA: 'stockerp.recepcion_simultanea',
  /** El interruptor de recepciones reales se encendió o apagó. */
  STOCKERP_RECEPCIONES_INTERRUPTOR: 'stockerp.recepciones_interruptor_cambiado',
  /**
   * Alguien declaró a qué sucursales se reparte la mercadería de una compra.
   *
   * Se audita aunque todavía no mueva nada: el reparto es la decisión de quién
   * se queda con qué, y cuando la recepción se aplique los movimientos van a
   * decir sólo el resultado. Quién lo decidió, cuándo y qué repartió antes
   * —porque un reparto se corrige— no está en ningún otro lado.
   */
  STOCKERP_RECEPCION_REPARTIDA: 'stockerp.recepcion_repartida',

  /* --- Fase 6: traslados entre sucursales ------------------------------- */

  /** Se creó un borrador de traslado. Todavía no mueve nada. */
  STOCKERP_TRASLADO_CREADO: 'stockerp.traslado_creado',
  /**
   * Cambió un renglón del borrador: se agregó, se modificó o se retiró.
   *
   * Uno por cambio y con los valores de antes y de después. Sin esto, la
   * pregunta «quién puso tres kilos donde había uno» no tiene respuesta: el
   * borrador no deja rastro en el libro porque no escribe en el libro.
   */
  STOCKERP_TRASLADO_RENGLON: 'stockerp.traslado_renglon_cambiado',
  /** El borrador se descartó. No tocó el libro. */
  STOCKERP_TRASLADO_CANCELADO: 'stockerp.traslado_cancelado',
  /** El despacho asentó las salidas: la mercadería salió del origen. */
  STOCKERP_TRASLADO_DESPACHADO: 'stockerp.traslado_despachado',
  /** La recepción asentó las entradas y cerró el traslado. */
  STOCKERP_TRASLADO_RECIBIDO: 'stockerp.traslado_recibido',
  /**
   * Dos despachos —o dos recepciones— del mismo traslado al mismo tiempo.
   *
   * Uno aplicó y el otro no. Se audita después del rollback, en una transacción
   * nueva, porque la que aborta no puede dejar rastro dentro de la suya.
   */
  STOCKERP_TRASLADO_SIMULTANEO: 'stockerp.traslado_simultaneo',
  /** Se quiso despachar más de lo que hay en origen. No se escribió nada. */
  STOCKERP_TRASLADO_BLOQUEADO_SALDO: 'stockerp.traslado_bloqueado_por_saldo',
  /** La recepción no coincidía con lo despachado: sigue en tránsito. */
  STOCKERP_TRASLADO_DIFERENCIA: 'stockerp.traslado_diferencia_fisica',
  /** El interruptor de traslados reales se encendió o apagó. */
  STOCKERP_TRASLADOS_INTERRUPTOR: 'stockerp.traslados_interruptor_cambiado',

  /* --- Fase 7: mermas, recuentos correctivos y reversiones -------------- */

  /** Se miró la vista previa de una merma. No escribió existencias. */
  STOCKERP_MERMA_PREPARADA: 'stockerp.merma_preparada',
  /** La merma se asentó: el saldo bajó con su causa registrada. */
  STOCKERP_MERMA_CONFIRMADA: 'stockerp.merma_confirmada',
  /**
   * Se vinculó un renglón de remito con uno de factura de la misma compra. Desde
   * ese momento esas unidades entran al libro por uno solo de los dos papeles.
   */
  STOCKERP_VINCULO_REMITO_FACTURA: 'stockerp.vinculo_remito_factura',
  /** Salió físicamente la mercadería de una nota de crédito por devolución. */
  STOCKERP_DEVOLUCION_PROVEEDOR: 'stockerp.devolucion_proveedor',
  /** Se abrió una sesión de recuento correctivo. */
  STOCKERP_RECUENTO_INICIADO: 'stockerp.recuento_iniciado',
  /** Alguien cargó la cantidad física de un artículo. */
  STOCKERP_RECUENTO_CONTADO: 'stockerp.recuento_contado',
  /** El servidor calculó una diferencia entre lo contado y el saldo. */
  STOCKERP_RECUENTO_DIFERENCIA: 'stockerp.recuento_diferencia_detectada',
  /** El ajuste de la diferencia se asentó. */
  STOCKERP_RECUENTO_AJUSTADO: 'stockerp.recuento_ajuste_confirmado',
  /** Se contó y coincidía: queda constancia y NO se escribe movimiento. */
  STOCKERP_RECUENTO_SIN_DIFERENCIA: 'stockerp.recuento_sin_diferencia',
  /** El saldo cambió entre el conteo y la confirmación: se frenó. */
  STOCKERP_RECUENTO_SALDO_CAMBIADO: 'stockerp.recuento_saldo_cambiado',
  /** Los propietarios pidieron una auditoría de existencias. */
  STOCKERP_AUDITORIA_SOLICITADA: 'stockerp.auditoria_solicitada',
  /** El colaborador envió la auditoría que le pidieron. */
  STOCKERP_AUDITORIA_ENVIADA: 'stockerp.auditoria_enviada',
  /** Se pidió contar algo que no estaba en la lista de la auditoría. */
  STOCKERP_AUDITORIA_FUERA_DE_LISTA: 'stockerp.auditoria_fuera_de_lista',
  /**
   * Alguien fijó, cambió o dio de baja una tolerancia.
   *
   * Se registra siempre y con el valor anterior al lado, porque subir una
   * tolerancia es la forma barata de hacer desaparecer un faltante: la
   * diferencia sigue ahí, pero deja de avisar. Quién la subió y desde cuánto
   * tiene que poder leerse después.
   */
  STOCKERP_TOLERANCIA_FIJADA: 'stockerp.tolerancia_fijada',
  /** Los propietarios decidieron qué hacer con una diferencia contada. */
  STOCKERP_AUDITORIA_RESUELTA: 'stockerp.auditoria_resuelta',
  /** Se creó o se cambió un programa de auditorías. */
  STOCKERP_PROGRAMA_CONFIGURADO: 'stockerp.programa_de_auditoria_configurado',
  /** El reloj generó una auditoría programada. */
  STOCKERP_AUDITORIA_PROGRAMADA_GENERADA: 'stockerp.auditoria_programada_generada',
  /**
   * Algo no se cumplió: una auditoría venció sin enviarse, un recuento llegó
   * tarde, o un artículo viene dando diferencias una y otra vez.
   */
  STOCKERP_INCUMPLIMIENTO: 'stockerp.auditoria_incumplimiento',
  /** Una reversión se asentó, con sus movimientos inversos. */
  STOCKERP_REVERSION_CONFIRMADA: 'stockerp.reversion_confirmada',
  /** Se intentó repetir algo ya aplicado: se contestó lo guardado. */
  STOCKERP_CORRECCION_DUPLICADA: 'stockerp.correccion_intento_duplicado',
  /** No había saldo para la corrección. No se escribió nada. */
  STOCKERP_CORRECCION_SIN_SALDO: 'stockerp.correccion_bloqueada_por_saldo',
  /** El interruptor de correcciones reales se encendió o apagó. */
  STOCKERP_CORRECCIONES_INTERRUPTOR: 'stockerp.correcciones_interruptor_cambiado',
} as const;

export const AUDIT_ACTION_LABEL: Record<string, string> = {
  'sesion.ingreso': 'Inicio de sesión',
  'sesion.ingreso_fallido': 'Intento de ingreso fallido',
  'sesion.salida': 'Cierre de sesión',
  'comprobante.creado': 'Comprobante creado',
  'comprobante.leido': 'Comprobante leído',
  'comprobante.centavos_conciliados': 'Centavos conciliados automáticamente por OCR',
  'comprobante.confirmado': 'Comprobante confirmado',
  'comprobante.forzado': 'Comprobante forzado por un administrador',
  'comprobante.anulado': 'Comprobante anulado',
  'comprobante.rechazado': 'Comprobante rechazado',
  'nota_credito.confirmada': 'Nota de crédito confirmada',
  'pago.confirmado': 'Pago confirmado',
  'pago.reprogramado': 'Pago reprogramado',
  'pago.cancelado': 'Pago cancelado',
  'precio.aprobado': 'Precio de venta aprobado',
  'precio.revision_decidida': 'Suba de costo: decisión del propietario',
  'articulo.vinculado_a_ventas': 'Artículo vinculado al maestro de Ventas',
  'usuario.creado': 'Usuario creado',
  'usuario.modificado': 'Usuario modificado',
  'usuario.contrasena_cambiada': 'Contraseña cambiada por el propio usuario',
  'usuario.contrasena_cambio_fallido': 'Intento fallido de cambio de contraseña',
  'usuario.contrasena_restablecida_seed': 'Contraseña administrativa restablecida por recuperación',
  'stockerp.configuracion_creada': 'Stock ERP: configuración de unidad creada',
  'stockerp.unidad_aprobada': 'Stock ERP: unidad de existencia aprobada',
  'stockerp.unidad_modificada': 'Stock ERP: unidad de existencia modificada',
  'stockerp.presentacion_guardada': 'Stock ERP: presentación de compra guardada',
  'stockerp.discrepancia_reconocida': 'Stock ERP: discrepancia de unidad reconocida',
  'stockerp.intento_rechazado': 'Stock ERP: intento rechazado por falta de permiso',
  'stockerp.apertura_preparada': 'Stock ERP: apertura preparada',
  'stockerp.apertura_snapshot_actualizado': 'Stock ERP: catálogo del borrador actualizado',
  'stockerp.conteo_guardado': 'Stock ERP: conteo guardado',
  'stockerp.cero_confirmado': 'Stock ERP: artículo contado en cero',
  'stockerp.no_se_maneja': 'Stock ERP: artículo marcado como no manejado en la sucursal',
  'stockerp.apertura_confirmada': 'Stock ERP: apertura confirmada',
  'stockerp.apertura_simultanea': 'Stock ERP: confirmación simultánea resuelta',
  'stockerp.conflicto_de_huella': 'Stock ERP: conflicto de huella en la apertura',
  'stockerp.bloqueado_por_interruptor': 'Stock ERP: apertura bloqueada por el interruptor',
  'stockerp.bloqueado_por_unidad': 'Stock ERP: intento bloqueado por falta de unidad',
  'stockerp.interruptor_cambiado': 'Stock ERP: interruptor de aperturas reales cambiado',
  'stockerp.recepcion_decidida': 'Stock ERP: recepción de una compra decidida',
  'stockerp.recepcion_aplicada': 'Stock ERP: recepción aplicada al libro de existencias',
  'stockerp.recepcion_simultanea': 'Stock ERP: recepción simultánea resuelta',
  'stockerp.recepciones_interruptor_cambiado':
    'Stock ERP: interruptor de recepciones reales cambiado',
  'stockerp.traslado_creado': 'Stock ERP: borrador de traslado creado',
  'stockerp.traslado_renglon_cambiado': 'Stock ERP: renglón de un traslado cambiado',
  'stockerp.traslado_cancelado': 'Stock ERP: borrador de traslado cancelado',
  'stockerp.traslado_despachado': 'Stock ERP: traslado despachado (salida del origen)',
  'stockerp.traslado_recibido': 'Stock ERP: traslado recibido y cerrado',
  'stockerp.traslado_simultaneo': 'Stock ERP: traslado simultáneo resuelto',
  'stockerp.traslado_bloqueado_por_saldo': 'Stock ERP: traslado bloqueado por saldo insuficiente',
  'stockerp.traslado_diferencia_fisica':
    'Stock ERP: recepción de traslado con diferencia física, sigue en tránsito',
  'stockerp.traslados_interruptor_cambiado':
    'Stock ERP: interruptor de traslados reales cambiado',
  'stockerp.merma_preparada': 'Stock ERP: merma preparada (sin escribir existencias)',
  'stockerp.merma_confirmada': 'Stock ERP: merma confirmada y asentada',
  'stockerp.recuento_iniciado': 'Stock ERP: recuento correctivo iniciado',
  'stockerp.recuento_contado': 'Stock ERP: cantidad física cargada en un recuento',
  'stockerp.recuento_diferencia_detectada': 'Stock ERP: diferencia detectada en un recuento',
  'stockerp.recuento_ajuste_confirmado': 'Stock ERP: ajuste de recuento confirmado',
  'stockerp.recuento_sin_diferencia': 'Stock ERP: recuento sin diferencia, sin movimiento',
  'stockerp.recuento_saldo_cambiado':
    'Stock ERP: recuento frenado porque el saldo cambió durante el conteo',
  'stockerp.reversion_confirmada': 'Stock ERP: reversión confirmada',
  'stockerp.correccion_intento_duplicado': 'Stock ERP: intento duplicado de una corrección',
  'stockerp.correccion_bloqueada_por_saldo':
    'Stock ERP: corrección bloqueada por saldo insuficiente',
  'stockerp.correcciones_interruptor_cambiado':
    'Stock ERP: interruptor de correcciones reales cambiado',
  'rol.modificado': 'Rol modificado',
  'sucursal.modificada': 'Sucursal modificada',
  'proveedor.modificado': 'Proveedor modificado',
  'proveedor.creado_desde_lectura': 'Proveedor dado de alta desde una factura',
  'producto.modificado': 'Producto modificado',
  'imagenes.archivadas': 'Imágenes de comprobantes archivadas',
  'stock.movimientos_despachados': 'Movimientos de mercadería enviados a Control de Stock',
  'producto.alias_aprendido': 'Alias de producto aprendido',
  'familia.marcajes_modificados': 'Marcajes de una familia modificados',
  'regla_general.marcajes_modificados': 'Marcajes de la regla general modificados',
  'catalogo.sincronizado_con_stock': 'Catálogo sincronizado con Control de Stock',
};

export interface AuditInput {
  userId?: string | null;
  action: string;
  entity: string;
  entityId?: string | null;
  before?: unknown;
  after?: unknown;
  reason?: string | null;
}

/** Dirección y navegador de la request actual, para el registro. */
export async function requestMeta(): Promise<{ ip: string | null; userAgent: string | null }> {
  try {
    const h = await headers();
    const forwarded = h.get('x-forwarded-for');
    return {
      ip: forwarded ? forwarded.split(',')[0]!.trim() : (h.get('x-real-ip') ?? null),
      userAgent: h.get('user-agent')?.slice(0, 500) ?? null,
    };
  } catch {
    return { ip: null, userAgent: null };
  }
}

export async function recordAudit(
  input: AuditInput,
  tx: Prisma.TransactionClient | typeof prisma = prisma,
): Promise<void> {
  try {
    const meta = await requestMeta();
    await tx.auditLog.create({
      data: {
        userId: input.userId ?? null,
        action: input.action,
        entity: input.entity,
        entityId: input.entityId ?? null,
        before: (input.before ?? undefined) as Prisma.InputJsonValue | undefined,
        after: (input.after ?? undefined) as Prisma.InputJsonValue | undefined,
        reason: input.reason ?? null,
        ip: meta.ip,
        userAgent: meta.userAgent,
      },
    });
  } catch (error) {
    console.error('[auditoría] no se pudo registrar la operación', {
      action: input.action,
      entity: input.entity,
      entityId: input.entityId,
      error,
    });
  }
}
