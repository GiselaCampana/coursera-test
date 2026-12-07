/**
 * Levanta el entorno de prueba para abrir la aplicación desde el teléfono.
 *
 * Existe porque la prueba de lectura en Safari **no puede hacerse contra
 * producción**: para cuando aparece «Revisar los datos» ya se escribieron el
 * comprobante con su auditoría, la foto en el almacenamiento y el texto
 * reconocido completo. Ver docs/OCR-REPETIR-EN-SAFARI.md.
 *
 * Lo que hace, en orden:
 *
 *  1. carga `.env.e2e` y se niega a seguir si la base no es de prueba;
 *  2. aplica las migraciones —el sembrado NO las aplica, y sin esto la base
 *     queda atrás y lo que falla después es la pantalla, no la lectura—;
 *  3. siembra los datos de prueba;
 *  4. compila, salvo que se pase --sin-compilar;
 *  5. imprime la dirección y los usuarios, y levanta el servidor escuchando en
 *     toda la red local, que es lo que `npm run e2e:server` no hace: ese ata el
 *     servidor a 127.0.0.1 y desde el teléfono no se alcanza.
 *
 * Uso:  node scripts/prueba-en-telefono.mjs [--sin-compilar]
 */
import { execSync, spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { networkInterfaces } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const raiz = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PUERTO = 3100;

const ruta = path.join(raiz, '.env.e2e');
if (!existsSync(ruta)) {
  console.error('Falta .env.e2e. Copiá .env.example y apuntá DATABASE_URL a una base de prueba.');
  process.exit(1);
}
for (const linea of readFileSync(ruta, 'utf8').split('\n')) {
  const limpia = linea.trim();
  if (limpia === '' || limpia.startsWith('#')) continue;
  const corte = limpia.indexOf('=');
  if (corte < 0) continue;
  process.env[limpia.slice(0, corte).trim()] = limpia
    .slice(corte + 1)
    .trim()
    .replace(/^["']|["']$/g, '');
}

/*
 * La guarda, antes que nada.
 *
 * Este script borra y vuelve a sembrar. Apuntado por error a la base de
 * trabajo —o peor— haría exactamente eso, así que el nombre de la base tiene
 * que decir que es de prueba.
 */
const url = process.env.DATABASE_URL ?? '';
if (!/e2e|test/i.test(url)) {
  console.error(
    'Por seguridad esto sólo corre contra una base cuyo nombre contenga "e2e" o "test".\n' +
      `DATABASE_URL apunta a: ${url.replace(/\/\/[^@]*@/, '//***@')}`,
  );
  process.exit(1);
}
if (!/^\.\/|^\//.test(process.env.STORAGE_LOCAL_DIR ?? '') || process.env.STORAGE_DRIVER !== 'local') {
  console.error(
    'El almacenamiento tiene que ser local y propio de la prueba ' +
      '(STORAGE_DRIVER=local y STORAGE_LOCAL_DIR a un directorio de prueba).',
  );
  process.exit(1);
}

const correr = (comando) => {
  console.log(`\n> ${comando}`);
  execSync(comando, { cwd: raiz, stdio: 'inherit', env: process.env });
};

correr('npx prisma migrate deploy');
correr('npx tsx tests/e2e/sembrar.ts');
if (!process.argv.includes('--sin-compilar')) correr('npm run build');

/** Las direcciones IPv4 de la máquina, que son las que el teléfono puede abrir. */
function direcciones() {
  const salida = [];
  for (const [nombre, lista] of Object.entries(networkInterfaces())) {
    for (const i of lista ?? []) {
      if (i.family !== 'IPv4' || i.internal) continue;
      salida.push({ nombre, ip: i.address });
    }
  }
  return salida;
}

const ips = direcciones();
console.log('\n' + '═'.repeat(66));
console.log('  ENTORNO DE PRUEBA LISTO');
console.log('═'.repeat(66));
console.log(`  Base            ${url.replace(/\/\/[^@]*@/, '//***@')}`);
console.log(`  Almacenamiento  ${process.env.STORAGE_LOCAL_DIR}`);
console.log('\n  Desde el teléfono, en la misma red Wi-Fi:');
if (ips.length === 0) {
  console.log('    (no se encontró ninguna dirección de red; conectá la máquina a la Wi-Fi)');
} else {
  for (const { nombre, ip } of ips) console.log(`    http://${ip}:${PUERTO}      (${nombre})`);
}
console.log('\n  Usuarios de prueba (los siembra tests/e2e/sembrar.ts):');
console.log('    Administración   admin@e2e.local     PruebasDonGines1');
console.log('    Operador         devoto@e2e.local    PruebasDonGines1');
console.log('\n  Al terminar, para no dejar nada:');
console.log('    Ctrl-C, después  set -a; . ./.env.e2e; set +a');
console.log(`    npx prisma migrate reset --force  &&  rm -rf ${process.env.STORAGE_LOCAL_DIR}`);
console.log('═'.repeat(66) + '\n');

/*
 * Va en HTTP y en la red local. Dos cosas esperables que NO son el fallo que
 * se busca: Safari no expone crypto.subtle fuera de un contexto seguro, así
 * que la huella del archivo se calcula por nombre y tamaño —el servidor igual
 * verifica el SHA-256—, y el navegador puede avisar que el sitio no es seguro.
 * La cámara y la galería funcionan igual: la pantalla usa un <input type=file>
 * y no pide acceso a la cámara por JavaScript.
 */
const servidor = spawn('npx', ['next', 'start', '-p', String(PUERTO), '-H', '0.0.0.0'], {
  cwd: raiz,
  stdio: 'inherit',
  env: process.env,
});
servidor.on('exit', (codigo) => process.exit(codigo ?? 0));
for (const senal of ['SIGINT', 'SIGTERM']) {
  process.on(senal, () => servidor.kill(senal));
}
