import 'server-only';
import { Prisma as Sql } from '@prisma/client';
import { prisma } from '@/lib/db';
import { Decimal } from '@/lib/money';
import { hasPermission, type AuthUser } from '@/lib/auth/session';
import { PERMISSIONS } from '@/lib/auth/permissions';

export function puedeVerPreciosAbonados(user: AuthUser) {
  const propietarios = (process.env.COMPRAS_EMAILS_PROPIETARIOS ?? '')
    .split(',')
    .map((email) => email.trim().toLowerCase());
  return hasPermission(user, PERMISSIONS.PRECIOS_GESTIONAR) &&
    propietarios.includes(user.email.trim().toLowerCase());
}

export async function ultimosPreciosAbonados(user: AuthUser, proveedorId: string) {
  if (!puedeVerPreciosAbonados(user)) return [];

  const sucursal = user.scopeAllBranches
    ? Sql.empty
    : Sql.sql`AND m."branchId" = ${user.branchId ?? ''}`;

  const filas = await prisma.$queryRaw<{
    productoId: string;
    unidad: 'KG' | 'UNIT';
    neto: Decimal;
    cantidad: Decimal;
  }[]>(Sql.sql`
    SELECT DISTINCT ON (m."productId", m.unit)
      m."productId" AS "productoId", m.unit::text AS unidad,
      m."netAmount" AS neto, m.quantity AS cantidad
    FROM purchase_movements m
    JOIN documents d ON d.id = m."documentId"
    JOIN payment_schedules p ON p."documentId" = d.id
    JOIN LATERAL (
      SELECT MAX(e."effectiveDate") AS fecha
      FROM payment_events e
      WHERE e."scheduleId" = p.id AND e.kind = 'CONFIRMACION'
        AND e."effectiveDate" <= CURRENT_DATE
    ) ultimo_pago ON ultimo_pago.fecha IS NOT NULL
    WHERE m."supplierId" = ${proveedorId} AND m."productId" IS NOT NULL
      AND m.quantity > 0 AND m."netAmount" > 0
      AND d.status = 'VALIDADO' AND d."docType" = 'FACTURA'
      AND p.status = 'PAGADO' AND p."paidAmount" >= p."plannedAmount"
      ${sucursal}
    ORDER BY m."productId", m.unit, ultimo_pago.fecha DESC, m.date DESC, m.id DESC
  `);

  return filas.map(({ productoId, unidad, neto, cantidad }) => ({
    productoId,
    unidad,
    precioNeto: new Decimal(neto.toString()).div(cantidad.toString()).toFixed(4),
  }));
}
