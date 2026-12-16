/**
 * El punto de entrada que llama Next al arrancar cada proceso de servidor.
 *
 * Acá adentro no se importa nada del dominio, y el motivo es de empaquetado:
 * Next compila este archivo **para los dos runtimes**, y el del borde no sabe
 * leer `node:crypto`, que es lo que usa la firma del sobre. Con la condición
 * escrita en positivo, el empaquetador del borde ve una rama muerta y no sigue
 * el import; escrita al revés —salir temprano si no es Node— lo seguiría igual
 * y la aplicación entera deja de compilar.
 */
export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME === 'nodejs') {
    const { arrancarLaBandeja } = await import('./instrumentation-node');
    arrancarLaBandeja();
  }
}
