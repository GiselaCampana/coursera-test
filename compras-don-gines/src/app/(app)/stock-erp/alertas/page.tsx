import type { Metadata } from 'next';
import Link from 'next/link';
import { requireUserOrRedirect, hasPermission } from '@/lib/auth/session';
import { PERMISSIONS } from '@/lib/auth/permissions';
import { alertasDeAuditoria } from '@/lib/services/stock-erp-auditoria-alertas';
import { formatARS } from '@/lib/money';
import { formatDateTimeAr } from '@/lib/datetime';
import { EnPreparacion } from '../EnPreparacion';

export const metadata: Metadata = { title: 'Alertas' };
export const dynamic = 'force-dynamic';

const COMO_SE_LEE: Record<string, { texto: string; clase: string }> = {
  FALTANTE_FUERA_DE_TOLERANCIA: { texto: 'Faltante fuera de tolerancia', clase: 'estado-error' },
  SOBRANTE_ANORMAL: { texto: 'Sobrante anormal', clase: 'estado-error' },
  SIN_TOLERANCIA: { texto: 'Sin tolerancia definida', clase: 'estado-aviso' },
  DENTRO_DE_TOLERANCIA: { texto: 'Dentro de lo tolerado', clase: 'estado-ok' },
};

const DE_DONDE_SALE: Record<string, string> = {
  ARTICULO: 'por artículo',
  FAMILIA: 'por familia',
  RUBRO: 'por rubro',
};

/**
 * **Las alertas.** Pantalla de propietarios.
 *
 * Es la respuesta a «¿qué pasó mientras no estaba mirando?». Lo que la hace
 * útil no es que exista: es que **sigue existiendo aunque el push no se haya
 * entregado**. Cuando el aviso no salió, la fila lo dice y dice por qué, en vez
 * de parecer que nadie avisó nada.
 */
export default async function PaginaAlertas() {
  const user = await requireUserOrRedirect();

  if (!hasPermission(user, PERMISSIONS.STOCKERP_RECUENTO_RESOLVER)) {
    return (
      <main className="contenido">
        <h1>Alertas</h1>
        <p className="mensaje mensaje-error" data-prueba="sin-permiso">
          Las alertas de auditoría las miran los propietarios. El permiso
          «stockerp.recuento.resolver» se asigna desde Configuración → Roles.
        </p>
      </main>
    );
  }

  const alertas = await alertasDeAuditoria(user);
  const pendientes = alertas.filter((a) => a.estado === 'PENDIENTE');
  const sinAvisar = pendientes.filter((a) => !a.avisada);

  return (
    <main className="contenido">
      <EnPreparacion />
      <h1>Alertas</h1>
      <p className="medio">
        Las diferencias que alguien tiene que mirar. Aparecen acá apenas se envía el recuento, hayan
        llegado o no al teléfono.
      </p>

      {sinAvisar.length > 0 && (
        <p className="mensaje mensaje-aviso" data-prueba="aviso-pendiente">
          {sinAvisar.length === 1
            ? 'Una de estas alertas no se pudo avisar todavía'
            : `${sinAvisar.length} de estas alertas no se pudieron avisar todavía`}
          : {sinAvisar[0]!.avisoPendientePor}. Están acá igual.
        </p>
      )}

      {alertas.length === 0 ? (
        <p className="mensaje" data-prueba="sin-alertas">
          No hay ninguna. Cuando un recuento enviado traiga una diferencia que se pase de la
          tolerancia —o una de un artículo al que nadie le fijó una—, aparece acá.
        </p>
      ) : (
        <ul className="lista" data-prueba="lista-alertas">
          {alertas.map((a) => {
            const lectura = COMO_SE_LEE[a.clase] ?? { texto: a.clase, clase: 'estado-neutro' };
            const falta = a.diferencia.startsWith('-');
            const unidad = a.unidad === 'KG' ? 'kg' : 'u';
            return (
              <li
                key={a.id}
                className="fila-dato"
                data-prueba="alerta"
                data-estado={a.estado}
              >
                <div className="fila-dato-cabecera">
                  <span className="fila-dato-titulo">
                    {a.plu} · {a.articulo}
                  </span>
                  <span
                    className={`etiqueta-estado ${a.estado === 'RESUELTA' ? 'estado-neutro' : lectura.clase}`}
                  >
                    {a.estado === 'RESUELTA' ? 'Resuelta' : lectura.texto}
                  </span>
                </div>
                <div className="fila-dato-meta">
                  <span>{a.sucursal}</span>
                  <span data-prueba="diferencia">
                    {falta ? 'Falta' : 'Sobra'} {a.diferencia.replace('-', '')} {unidad}
                    {a.diferenciaPct && ` (${a.diferenciaPct.replace('-', '')} %)`}
                  </span>
                  <span>
                    Libro {a.esperado} · Contado {a.contado}
                  </span>
                  {a.tolerancia ? (
                    <span>
                      Se toleran {a.tolerancia} {unidad}
                      {a.toleranciaDefinidaPor &&
                        ` (${DE_DONDE_SALE[a.toleranciaDefinidaPor] ?? a.toleranciaDefinidaPor})`}
                    </span>
                  ) : (
                    <span data-prueba="sin-margen">Nadie fijó qué desvío es normal acá</span>
                  )}
                  {a.valorAlCosto && (
                    <span data-prueba="al-costo">
                      Al costo: {formatARS(a.valorAlCosto.replace('-', ''))}
                    </span>
                  )}
                  {a.valorDeVenta && (
                    <span data-prueba="a-venta">
                      A precio de venta: {formatARS(a.valorDeVenta.replace('-', ''))}
                    </span>
                  )}
                  {a.colaborador && <span>Contó {a.colaborador}</span>}
                  {a.contadoEl && <span>{formatDateTimeAr(a.contadoEl)}</span>}
                  {!a.avisada && a.estado === 'PENDIENTE' && (
                    <span data-prueba="no-avisada">Sin avisar al teléfono</span>
                  )}
                </div>
                {a.estado === 'PENDIENTE' && (
                  <div className="fila-dato-acciones">
                    <Link
                      href={`/stock-erp/diferencias/${a.requestId}`}
                      className="boton boton-secundario"
                      data-prueba="ir-a-resolver"
                    >
                      Resolver
                    </Link>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}

      <p className="medio">
        <Link href="/stock-erp/diferencias">Ver las auditorías enviadas →</Link>{' '}
        <Link href="/stock-erp/tolerancias">Tolerancias →</Link>{' '}
        <Link href="/stock-erp/cumplimiento">Cumplimiento y pérdidas →</Link>
      </p>
    </main>
  );
}
