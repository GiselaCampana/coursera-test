import { NextResponse } from 'next/server';
import { branchScopeFilter, requirePermission } from '@/lib/auth/session';
import { PERMISSIONS } from '@/lib/auth/permissions';
import { prisma } from '@/lib/db';
import { handle } from '@/lib/api';
import { toISODate } from '@/lib/datetime';
import { creditoAplicadoA } from '@/lib/services/notas-credito';

/**
 * Las facturas confirmadas del proveedor, para relacionarles una nota de
 * crédito.
 *
 * Trae también cuánto crédito tiene aplicada cada una: elegir la factura a la
 * que la nota corresponde es una decisión que se toma mejor viendo si ya tiene
 * otra nota encima, sobre todo cuando llegan de a varias a fin de mes.
 */
export async function GET(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  return handle(async () => {
    /*
     * El permiso y la sucursal, acá y no sólo en la pantalla que la consume.
     *
     * Antes bastaba con estar adentro: cualquier usuario con sesión pedía esta dirección con el
     * identificador de un proveedor y recibía sus últimas cincuenta facturas con los importes, de
     * las tres sucursales. Es justo la información económica que el perfil operativo no tiene que
     * ver, servida por una dirección que ninguna pantalla suya ofrece —y que por eso nadie miró—.
     *
     * Queda con el mismo permiso que la lista de comprobantes, `comprobantes.ver`, y con el mismo
     * alcance por sucursal: quien carga una nota de crédito en su local ve las facturas de su
     * local, que son las únicas a las que se la podría relacionar.
     */
    const user = await requirePermission(PERMISSIONS.COMPROBANTES_VER);
    const { id } = await params;

    const facturas = await prisma.document.findMany({
      where: {
        ...branchScopeFilter(user),
        supplierId: id,
        status: 'VALIDADO',
        docType: { in: ['FACTURA', 'REMITO'] },
      },
      orderBy: [{ issueDate: 'desc' }],
      take: 50,
      select: { id: true, fullNumber: true, issueDate: true, total: true, docType: true },
    });
    const creditos = await creditoAplicadoA(facturas.map((f) => f.id));

    return NextResponse.json({
      facturas: facturas.map((f) => ({
        id: f.id,
        numero: f.fullNumber || 'sin número',
        tipo: f.docType,
        fecha: f.issueDate ? toISODate(f.issueDate) : null,
        total: f.total?.toString() ?? '0',
        creditoAplicado: (creditos.get(f.id) ?? '0').toString(),
      })),
    });
  });
}
