import type { Metadata } from 'next';
import Link from 'next/link';
import { prisma } from '@/lib/db';
import { requireUserOrRedirect, hasPermission } from '@/lib/auth/session';
import { PERMISSIONS } from '@/lib/auth/permissions';
import { tolerancias } from '@/lib/services/stock-erp-tolerancias';
import { Tolerancias } from './Tolerancias';
import { EnPreparacion } from '../EnPreparacion';

export const metadata: Metadata = { title: 'Tolerancias' };
export const dynamic = 'force-dynamic';

/**
 * **Qué desvío es normal.** Pantalla de propietarios.
 *
 * El control de permiso está en el servicio, no acá: esta comprobación es para
 * que la persona vea un mensaje en vez de un error. Quien entre por la URL sin
 * el permiso no ve ninguna tolerancia igual, porque `tolerancias()` lo rechaza.
 */
export default async function PaginaTolerancias() {
  const user = await requireUserOrRedirect();

  if (!hasPermission(user, PERMISSIONS.STOCKERP_TOLERANCIA_CONFIGURAR)) {
    return (
      <main className="contenido">
        <h1>Tolerancias</h1>
        <p className="mensaje mensaje-error" data-prueba="sin-permiso">
          Definir qué desvío es normal lo deciden los propietarios. El permiso
          «stockerp.tolerancia.configurar» se asigna desde Configuración → Roles.
        </p>
      </main>
    );
  }

  const [fijadas, articulos, familias, rubrosCrudos] = await Promise.all([
    tolerancias(user),
    prisma.product.findMany({
      where: { active: true, stockConfig: { status: 'APROBADA' } },
      select: { id: true, internalCode: true, normalizedName: true },
      orderBy: { internalCode: 'asc' },
    }),
    prisma.productFamily.findMany({
      where: { active: true },
      select: { id: true, name: true },
      orderBy: { name: 'asc' },
    }),
    prisma.product.findMany({
      where: { active: true, category: { not: null } },
      select: { category: true },
      distinct: ['category'],
      orderBy: { category: 'asc' },
    }),
  ]);

  return (
    <main className="contenido">
      <EnPreparacion />
      <h1>Tolerancias</h1>
      <p className="medio">
        Cuánto puede diferir un recuento de lo que dice el libro sin que eso signifique que falta
        mercadería. Se define por artículo, por familia o por rubro.
      </p>
      <p className="medio">
        <strong>No hay una tolerancia general, y no se puede poner una.</strong> Lo que es razonable
        para un queso que se fetea no lo es para una botella: un número único sería o demasiado
        estricto para el primero o una licencia para la segunda.
      </p>

      <Tolerancias
        fijadas={fijadas}
        articulos={articulos.map((a) => ({
          id: a.id,
          plu: a.internalCode,
          nombre: a.normalizedName,
        }))}
        familias={familias.map((f) => ({ id: f.id, nombre: f.name }))}
        rubros={rubrosCrudos.map((r) => r.category!).filter(Boolean)}
      />

      <p className="medio">
        <Link href="/stock-erp/diferencias">Ver las diferencias para resolver →</Link>
      </p>
    </main>
  );
}
