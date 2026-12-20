'use client';

import { useActionState } from 'react';
import { resolverPendiente } from './acciones';

/** Asentar un pendiente (cuando ya hay saldo) o darlo por absorbido en un recuento, con motivo. */
export function Resolver({ id }: { id: string }) {
  const [estado, accion, enviando] = useActionState(resolverPendiente, null);
  return (
    <form action={accion} className="fila" data-prueba="resolver-pendiente-caja">
      <input type="hidden" name="id" value={id} />
      <select name="accion" defaultValue="ASENTAR" aria-label="Qué hacer">
        <option value="ASENTAR">Asentar ahora (ya hay saldo)</option>
        <option value="ABSORBIDO_EN_RECUENTO">Ya lo refleja un recuento</option>
      </select>
      <input name="motivo" required minLength={5} placeholder="Motivo" aria-label="Motivo" />
      <button type="submit" disabled={enviando}>
        Resolver
      </button>
      {estado && (
        <span className={estado.ok ? 'mensaje mensaje-ok' : 'mensaje mensaje-error'}>
          {estado.mensaje}
        </span>
      )}
    </form>
  );
}
