import type { Metadata } from 'next';
import Link from 'next/link';
import { prisma } from '@/lib/db';
import { requireUserOrRedirect, hasPermission } from '@/lib/auth/session';
import { PERMISSIONS } from '@/lib/auth/permissions';
import {
  programas,
  articulosRiesgosos,
  proximasOcurrencias,
} from '@/lib/services/stock-erp-auditoria-programas';
import { formatARS } from '@/lib/money';
import { formatDateTimeAr } from '@/lib/datetime';
import { Programas } from './Programas';
import { EnPreparacion } from '../EnPreparacion';

export const metadata: Metadata = { title: 'Programas de auditoría' };
export const dynamic = 'force-dynamic';

/**
 * **Auditorías programadas.** Pantalla de propietarios.
 *
 * Tres cosas juntas porque se usan juntas: los programas, lo que el sistema
 * sugiere auditar, y el calendario de lo que ya quedó planificado.
 *
 * El calendario está acá y en ningún otro lado. Es la pieza más sensible de la
 * entrega: quien lo vea sabe cuándo le va a tocar a cada uno.
 */
export default async function PaginaProgramas() {
  const user = await requireUserOrRedirect();

  if (!hasPermission(user, PERMISSIONS.STOCKERP_AUDITORIA_PROGRAMAR)) {
    return (
      <main className="contenido">
        <h1>Programas de auditoría</h1>
        <p className="mensaje mensaje-error" data-prueba="sin-permiso">
          Configurar auditorías automáticas lo deciden los propietarios. El permiso
          «stockerp.auditoria.programar» se asigna desde Configuración → Roles.
        </p>
      </main>
    );
  }

  const [lista, sugeridos, calendario, sucursales, familias, rubrosCrudos, personas, articulos] =
    await Promise.all([
      programas(user),
      articulosRiesgosos(user, { limite: 8 }),
      proximasOcurrencias(user),
      prisma.branch.findMany({ select: { id: true, name: true }, orderBy: { name: 'asc' } }),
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
      prisma.user.findMany({
        where: { active: true },
        select: { id: true, name: true, branch: { select: { name: true } } },
        orderBy: { name: 'asc' },
      }),
      prisma.product.findMany({
        where: { active: true, stockConfig: { status: 'APROBADA' } },
        select: { id: true, internalCode: true, normalizedName: true },
        orderBy: { internalCode: 'asc' },
      }),
    ]);

  return (
    <main className="contenido">
      <EnPreparacion />
      <h1>Programas de auditoría</h1>
      <p className="medio">
        Auditorías que salen solas, sin que nadie se acuerde de pedirlas. El colaborador recibe una
        tarea igual a cualquier otra: <strong>no ve el programa, ni cada cuánto corre, ni por qué
        le tocaron esos artículos.</strong>
      </p>

      <Programas
        lista={lista}
        sucursales={sucursales}
        familias={familias.map((f) => ({ id: f.id, nombre: f.name }))}
        rubros={rubrosCrudos.map((r) => r.category!).filter(Boolean)}
        personas={personas.map((p) => ({
          id: p.id,
          nombre: p.name,
          sucursal: p.branch?.name ?? null,
        }))}
        articulos={articulos.map((a) => ({
          id: a.id,
          plu: a.internalCode,
          nombre: a.normalizedName,
        }))}
      />

      <h2>Qué conviene mirar</h2>
      <p className="medio">
        Ordenado por diferencias repetidas, plata perdida y plata parada en la góndola. Un programa
        «por riesgo» usa exactamente esta lista.
      </p>
      {sugeridos.length === 0 ? (
        <p className="mensaje" data-prueba="sin-sugerencias">
          Todavía no hay historia suficiente. Después de las primeras auditorías, acá aparecen los
          artículos que más conviene controlar.
        </p>
      ) : (
        <ul className="lista" data-prueba="sugerencias">
          {sugeridos.map((s) => (
            <li key={s.productId} className="fila-dato" data-prueba="sugerido">
              <div className="fila-dato-cabecera">
                <span className="fila-dato-titulo">
                  {s.plu} · {s.articulo}
                </span>
              </div>
              <div className="fila-dato-meta">
                <span data-prueba="diferencias">
                  {s.diferencias} {s.diferencias === 1 ? 'diferencia' : 'diferencias'}
                </span>
                {s.perdidaAlCosto && <span>Perdido: {formatARS(s.perdidaAlCosto)}</span>}
                {s.valorEnGondola && <span>En góndola: {formatARS(s.valorEnGondola)}</span>}
              </div>
            </li>
          ))}
        </ul>
      )}

      <h2>Lo que viene</h2>
      {calendario.length === 0 ? (
        <p className="mensaje" data-prueba="sin-calendario">
          Nada planificado todavía. Cuando el reloj corra, acá aparece cada ocurrencia con su hora.
        </p>
      ) : (
        <ul className="lista" data-prueba="calendario">
          {calendario.slice(0, 15).map((c) => (
            <li key={c.id} className="fila-dato" data-prueba="ocurrencia">
              <div className="fila-dato-cabecera">
                <span className="fila-dato-titulo">{c.programa}</span>
                <span
                  className={`etiqueta-estado ${
                    c.estado === 'GENERADA'
                      ? 'estado-ok'
                      : c.estado === 'OMITIDA'
                        ? 'estado-error'
                        : 'estado-neutro'
                  }`}
                >
                  {c.estado === 'GENERADA'
                    ? 'Generada'
                    : c.estado === 'OMITIDA'
                      ? 'Omitida'
                      : 'Planificada'}
                </span>
              </div>
              <div className="fila-dato-meta">
                <span>{formatDateTimeAr(c.cuando)}</span>
                {c.motivo && <span data-prueba="motivo">{c.motivo}</span>}
              </div>
            </li>
          ))}
        </ul>
      )}

      <p className="medio">
        <Link href="/stock-erp/cumplimiento">Cumplimiento y pérdidas →</Link>{' '}
        <Link href="/stock-erp/alertas">Alertas →</Link>
      </p>
    </main>
  );
}
