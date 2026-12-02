import 'server-only';
import { createHash } from 'node:crypto';
import { prisma } from '@/lib/db';
import { Decimal } from '@/lib/money';
import type { AuthUser } from '@/lib/auth/session';
import { hasPermission } from '@/lib/auth/session';
import { PERMISSIONS } from '@/lib/auth/permissions';
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from '@/lib/errors';
import { AUDIT_ACTIONS, recordAudit } from '@/lib/services/audit';
import { instanteDesdeHoraArgentina } from '@/lib/datetime';
import { esUnaBaseDePruebas } from '@/lib/base-de-pruebas';
import { convertirAUnidadDeExistencia } from '@/lib/services/stock-erp-unidades';
import { interruptorDeRecepcionesReales } from '@/lib/services/stock-erp-recepcion';

/**
 * **Devolución al proveedor: la salida física de una nota de crédito.**
 *
 * Una nota de crédito siempre resta plata, y sólo los renglones marcados
 * «volvió mercadería» (`stockReturn`) mueven existencias. Antes esa salida no
 * se escribía nunca —`SUPPLIER_RETURN_OUT` existía en el enum y nadie lo
 * usaba—, así que lo devuelto seguía en el saldo.
 *
 * Igual que la recepción, salir es un acto aparte de validar el papel, con su
 * fecha física, su permiso y su doble confirmación. Una sola salida por nota
 * (`stock_supplier_return.creditNoteId` es UNIQUE), vinculada a la factura
 * original, en la sucursal donde esa mercadería había entrado.
 *
 * Una nota financiera (bonificación, diferencia de precio) no pasa por acá: no
 * mueve un kilo y su efecto es sólo de importe.
 */

export const VERSION_DE_LA_HUELLA_DE_DEVOLUCION = 1;

export function claveDeDevolucion(creditNoteId: string) {
  return `devolucion-proveedor:${creditNoteId}`;
}

export interface RenglonDeDevolucion {
  documentItemId: string;
  lineNumber: number;
  descripcion: string;
  productId: string;
  plu: string;
  cantidadDelPapel: string;
  unidadDelPapel: string;
  cantidadDeExistencia: string;
  unidadDeExistencia: string;
  factorUsado: string | null;
  saldoAnterior: string;
  saldoPrevisto: string;
}

export interface VistaPreviaDeDevolucion {
  creditNoteId: string;
  numero: string;
  facturaOriginalId: string | null;
  facturaOriginal: string | null;
  branchId: string | null;
  renglones: RenglonDeDevolucion[];
  /** Renglones de la nota que sólo corrigen importe: no se mueven. */
  renglonesFinancieros: number;
  impedimentos: string[];
  yaRegistrada: { returnedAt: Date; branchId: string } | null;
  aperturaFicticia: boolean | null;
}

function exigir(user: AuthUser, permiso: string) {
  if (!hasPermission(user, permiso)) {
    throw new ForbiddenError(`Tu usuario no tiene el permiso «${permiso}». Se pide a un administrador desde Configuración → Roles.`);
  }
}

/**
 * Sucursal de la que sale: donde había entrado la mercadería de la factura
 * original (su recepción o la de los remitos vinculados). Si no es una sola, la
 * elige una persona.
 */
async function sucursalDeOrigen(facturaId: string): Promise<{ branchId: string | null; motivo: string | null }> {
  const factura = await prisma.document.findUnique({
    where: { id: facturaId },
    include: {
      stockReceipt: { select: { resolution: true, branchId: true } },
      items: { select: { deliveryLinksAsInvoice: { select: { deliveryItem: { select: { document: { select: { branchId: true, stockReceipt: { select: { resolution: true } } } } } } } } } },
    },
  });
  if (!factura) return { branchId: null, motivo: 'La factura original no existe.' };
  const sucursales = new Set<string>();
  if (factura.stockReceipt?.resolution === 'APLICADA') sucursales.add(factura.stockReceipt.branchId);
  for (const it of factura.items) {
    for (const v of it.deliveryLinksAsInvoice) {
      if (v.deliveryItem.document.stockReceipt?.resolution === 'APLICADA') sucursales.add(v.deliveryItem.document.branchId);
    }
  }
  if (sucursales.size === 1) return { branchId: [...sucursales][0]!, motivo: null };
  if (sucursales.size === 0) {
    return { branchId: null, motivo: 'La mercadería de la factura original no tiene una recepción aplicada en Stock ERP: indicá de qué sucursal sale.' };
  }
  return { branchId: null, motivo: 'La mercadería de la factura original entró en más de una sucursal: indicá de cuál sale.' };
}

export async function vistaPreviaDeDevolucion(
  user: AuthUser,
  input: { creditNoteId: string; branchId?: string | null },
): Promise<VistaPreviaDeDevolucion> {
  exigir(user, PERMISSIONS.STOCKERP_VER);
  const nota = await prisma.document.findUnique({
    where: { id: input.creditNoteId },
    include: {
      relatedDocument: { select: { id: true, fullNumber: true, docType: true } },
      supplierReturn: true,
      items: { orderBy: { lineNumber: 'asc' }, include: { product: { select: { internalCode: true, active: true } } } },
    },
  });
  if (!nota) throw new NotFoundError('No existe ese comprobante.');
  const impedimentos: string[] = [];
  if (nota.docType !== 'NOTA_CREDITO') impedimentos.push('Sólo una nota de crédito registra una devolución al proveedor.');
  if (nota.status !== 'VALIDADO') impedimentos.push(`La nota de crédito está en ${nota.status}: sólo se registra la de una nota validada.`);
  const conDevolucion = nota.items.filter((i) => i.stockReturn);
  if (conDevolucion.length === 0) impedimentos.push('La nota no tiene renglones con devolución física: su efecto es sólo de importe y no mueve existencias.');
  if (!nota.relatedDocument) impedimentos.push('La nota no indica la factura original: no se sabe de qué compra sale la mercadería.');

  let branchId = input.branchId ?? null;
  if (!branchId && nota.relatedDocument) {
    const origen = await sucursalDeOrigen(nota.relatedDocument.id);
    branchId = origen.branchId;
    if (origen.motivo) impedimentos.push(origen.motivo);
  }

  const apertura = branchId
    ? await prisma.stockCountSession.findFirst({ where: { branchId, kind: 'APERTURA', status: 'CONFIRMADA' }, select: { ficticia: true } })
    : null;
  if (branchId && !apertura) impedimentos.push('La sucursal no tiene apertura de Stock ERP confirmada: no hay saldo del cual descontar.');

  const renglones: RenglonDeDevolucion[] = [];
  const acumulado = new Map<string, Decimal>();
  for (const it of conDevolucion) {
    if (!it.productId || !it.product) {
      impedimentos.push(`Renglón ${it.lineNumber}: sin artículo asociado.`);
      continue;
    }
    const conv = await convertirAUnidadDeExistencia({
      productId: it.productId,
      unidadFacturada: it.unit,
      cantidad: it.quantity.toString(),
      proveedorId: nota.supplierId,
      codigoDelProveedor: it.supplierCode,
    });
    if (!conv.ok) {
      impedimentos.push(`Renglón ${it.lineNumber}: ${conv.motivo}`);
      continue;
    }
    const cantidad = conv.cantidadEnUnidadDeExistencia;
    if (!cantidad.equals(cantidad.toDecimalPlaces(3))) {
      impedimentos.push(`Renglón ${it.lineNumber}: la cantidad convertida tiene más de tres decimales.`);
      continue;
    }
    const saldo = branchId
      ? await prisma.stockBalance.findUnique({ where: { productId_branchId: { productId: it.productId, branchId } } })
      : null;
    const anterior = acumulado.get(it.productId) ?? new Decimal(saldo?.quantity.toString() ?? '0');
    const previsto = anterior.minus(cantidad);
    acumulado.set(it.productId, previsto);
    if (branchId && previsto.lessThan(0)) {
      impedimentos.push(`Renglón ${it.lineNumber}: no hay saldo suficiente (quedan ${anterior.toString()} ${conv.unidad} y salen ${cantidad.toString()}).`);
    }
    renglones.push({
      documentItemId: it.id,
      lineNumber: it.lineNumber,
      descripcion: it.description,
      productId: it.productId,
      plu: it.product.internalCode,
      cantidadDelPapel: it.quantity.toString(),
      unidadDelPapel: it.unit,
      cantidadDeExistencia: cantidad.toString(),
      unidadDeExistencia: conv.unidad,
      factorUsado: conv.factor,
      saldoAnterior: anterior.toString(),
      saldoPrevisto: previsto.toString(),
    });
  }

  return {
    creditNoteId: nota.id,
    numero: nota.fullNumber,
    facturaOriginalId: nota.relatedDocument?.id ?? null,
    facturaOriginal: nota.relatedDocument?.fullNumber ?? null,
    branchId,
    renglones,
    renglonesFinancieros: nota.items.length - conDevolucion.length,
    impedimentos,
    yaRegistrada: nota.supplierReturn ? { returnedAt: nota.supplierReturn.returnedAt, branchId: nota.supplierReturn.branchId } : null,
    aperturaFicticia: apertura?.ficticia ?? null,
  };
}

export function huellaDeDevolucion(d: { creditNoteId: string; branchId: string; returnedAt: Date; renglones: RenglonDeDevolucion[] }) {
  const texto = [
    `v${VERSION_DE_LA_HUELLA_DE_DEVOLUCION}`,
    'tipo:DEVOLUCION_PROVEEDOR',
    `nota:${d.creditNoteId}`,
    `sucursal:${d.branchId}`,
    `salio:${d.returnedAt.toISOString()}`,
    ...[...d.renglones]
      .sort((a, b) => a.documentItemId.localeCompare(b.documentItemId))
      .map((r) => [r.documentItemId, r.productId, r.plu, new Decimal(r.cantidadDeExistencia).toDecimalPlaces(3).toString(), r.unidadDeExistencia].join('|')),
  ].join('\n');
  return createHash('sha256').update(texto).digest('hex');
}

/** Las notas con devolución física que todavía no tienen su salida. */
export async function devolucionesPendientes(user: AuthUser) {
  exigir(user, PERMISSIONS.STOCKERP_VER);
  const notas = await prisma.document.findMany({
    where: { docType: 'NOTA_CREDITO', status: 'VALIDADO', supplierReturn: null, items: { some: { stockReturn: true } } },
    include: { supplier: { select: { tradeName: true } }, relatedDocument: { select: { fullNumber: true } } },
    orderBy: { issueDate: 'asc' },
  });
  return notas.map((n) => ({ creditNoteId: n.id, numero: n.fullNumber, proveedor: n.supplier?.tradeName ?? '—', facturaOriginal: n.relatedDocument?.fullNumber ?? null, issueDate: n.issueDate }));
}

export interface DevolverInput {
  creditNoteId: string;
  /** Fecha y hora argentinas en que salió físicamente la mercadería. */
  fecha: string;
  hora: string;
  confirmado: boolean;
  branchId?: string | null;
}

export async function registrarDevolucionAProveedor(user: AuthUser, input: DevolverInput) {
  exigir(user, PERMISSIONS.STOCKERP_RECEPCION_CONFIRMAR);
  if (!input.confirmado) throw new ValidationError('Falta la segunda confirmación. La devolución escribe el libro de existencias y no se deshace.');
  const returnedAt = instanteDesdeHoraArgentina(input.fecha, input.hora);
  const previa = await vistaPreviaDeDevolucion(user, { creditNoteId: input.creditNoteId, branchId: input.branchId });
  const clave = claveDeDevolucion(input.creditNoteId);

  if (previa.yaRegistrada) {
    const op = await prisma.stockOperation.findUnique({ where: { operationKey: clave } });
    const huella = huellaDeDevolucion({ creditNoteId: input.creditNoteId, branchId: previa.yaRegistrada.branchId, returnedAt, renglones: previa.renglones.map((r) => ({ ...r })) });
    if (op && op.contentHash === huella) return { ok: true as const, yaEstabaRegistrada: true, operationId: op.id, movimientos: op.movementCount };
    throw new ConflictError('Esta nota de crédito ya tiene registrada su devolución con otro contenido. Una nota tiene una sola salida; no se escribió nada.');
  }
  if (previa.impedimentos.length > 0) throw new ValidationError(`No se puede registrar la devolución: ${previa.impedimentos.join(' · ')}`);
  const branchId = previa.branchId!;

  /* Mismo interruptor que las recepciones: no se mueve mercadería real con el módulo apagado. */
  if (previa.aperturaFicticia) {
    if (!esUnaBaseDePruebas(process.env.DATABASE_URL)) throw new ForbiddenError('Esta base no admite datos de homologación, y la apertura de la sucursal es ficticia.');
  } else if (!(await interruptorDeRecepcionesReales()).encendido) {
    throw new ForbiddenError('El interruptor de recepciones reales de Stock ERP está apagado: tampoco se registran devoluciones reales.');
  }

  const huella = huellaDeDevolucion({ creditNoteId: input.creditNoteId, branchId, returnedAt, renglones: previa.renglones });

  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT id FROM "documents" WHERE id = ${input.creditNoteId} FOR UPDATE`;
    if (await tx.stockSupplierReturn.findUnique({ where: { creditNoteId: input.creditNoteId } })) {
      throw new ConflictError('La devolución de esta nota se registró mientras se confirmaba. No se escribió nada.');
    }
    const productos = [...new Set(previa.renglones.map((r) => r.productId))].sort();
    for (const pid of productos) await tx.$executeRaw`SELECT id FROM "stock_balance" WHERE "productId" = ${pid} AND "branchId" = ${branchId} FOR UPDATE`;

    const operacion = await tx.stockOperation.create({
      data: {
        operationKey: clave,
        kind: 'DEVOLUCION_PROVEEDOR',
        hashVersion: VERSION_DE_LA_HUELLA_DE_DEVOLUCION,
        contentHash: huella,
        documentId: input.creditNoteId,
        branchId,
        requestedById: user.id,
        receivedAt: returnedAt,
      },
    });

    const vivo = new Map<string, Decimal>();
    let movimientos = 0;
    for (const r of [...previa.renglones].sort((a, b) => a.documentItemId.localeCompare(b.documentItemId))) {
      const saldo = await tx.stockBalance.findUnique({ where: { productId_branchId: { productId: r.productId, branchId } } });
      if (!saldo) throw new ConflictError(`El artículo del renglón ${r.lineNumber} no tiene saldo en la sucursal. No se escribió nada.`);
      if (saldo.unit !== r.unidadDeExistencia) throw new ConflictError(`El saldo está en ${saldo.unit} y el renglón en ${r.unidadDeExistencia}. No se escribió nada.`);
      const anterior = vivo.get(r.productId) ?? new Decimal(saldo.quantity.toString());
      const cantidad = new Decimal(r.cantidadDeExistencia);
      if (anterior.lessThan(cantidad)) {
        throw new ValidationError(`No hay saldo suficiente para el renglón ${r.lineNumber}: quedan ${anterior.toString()} y salen ${cantidad.toString()}. No se escribió nada.`);
      }
      const posterior = anterior.minus(cantidad);
      vivo.set(r.productId, posterior);
      const movId = `${operacion.id}-${r.documentItemId}`;
      await tx.$executeRaw`
        INSERT INTO "stock_ledger"
          ("id","txId","productId","pluHistorico","branchId","type","direction",
           "quantity","unit","effectiveAt","operationId","userId","idempotencyKey",
           "balanceAfterSeq","documentId","documentItemId","invoicedQuantity","invoicedUnit",
           "conversionFactorUsed","reason","createdAt")
        VALUES (${movId}, txid_current(), ${r.productId}, ${r.plu}, ${branchId},
                'SUPPLIER_RETURN_OUT'::"StockMovementType", 'OUT'::"StockDirection",
                ${cantidad.toString()}::numeric, ${r.unidadDeExistencia}::"StockUnit",
                ${returnedAt}, ${operacion.id}, ${user.id}, ${`${clave}:${r.documentItemId}`},
                ${posterior.toString()}::numeric, ${input.creditNoteId}, ${r.documentItemId},
                ${new Decimal(r.cantidadDelPapel).toDecimalPlaces(3).toString()}::numeric, ${r.unidadDelPapel}::"StockUnit",
                ${r.factorUsado}::numeric,
                ${`Devolución al proveedor (factura ${previa.facturaOriginal ?? '—'})`}, now())`;
      await tx.stockBalance.update({
        where: { id: saldo.id },
        data: { quantity: posterior.toString(), lastLedgerId: movId, lastOperationId: operacion.id, version: { increment: 1 } },
      });
      movimientos += 1;
    }

    const resultado = {
      nota: previa.numero,
      facturaOriginal: previa.facturaOriginal,
      sucursal: branchId,
      salio: returnedAt.toISOString(),
      movimientos,
      renglones: previa.renglones.map((r) => ({ documentItemId: r.documentItemId, plu: r.plu, cantidad: r.cantidadDeExistencia, unidad: r.unidadDeExistencia })),
    };
    await tx.stockOperation.update({ where: { id: operacion.id }, data: { movementCount: movimientos, result: resultado } });
    await tx.stockSupplierReturn.create({
      data: { creditNoteId: input.creditNoteId, originalDocumentId: previa.facturaOriginalId!, branchId, operationId: operacion.id, returnedAt, createdById: user.id },
    });
    await recordAudit(
      { userId: user.id, action: AUDIT_ACTIONS.STOCKERP_DEVOLUCION_PROVEEDOR, entity: 'StockSupplierReturn', entityId: input.creditNoteId, after: { ...resultado, huella } },
      tx,
    );
    return { ok: true as const, yaEstabaRegistrada: false, operationId: operacion.id, movimientos };
  });
}

