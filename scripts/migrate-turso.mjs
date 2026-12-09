// Aplica en Turso (producción) las migraciones que todavía no corrieron allí.
// Uso (PowerShell):
//   $env:TURSO_DATABASE_URL = "libsql://...";  $env:TURSO_AUTH_TOKEN = "...";
//   node scripts/migrate-turso.mjs            -> muestra qué falta y lo aplica (desde la 0018)
//   node scripts/migrate-turso.mjs --dry-run  -> solo muestra qué aplicaría
//   node scripts/migrate-turso.mjs --mark 0018 -> anota una migración como ya aplicada a mano
// Lleva el registro en la tabla _turso_migrations. Cada archivo corre en una transacción.
import { createClient } from '@libsql/client';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const FIRST = '0018';
const url = process.env.TURSO_DATABASE_URL;
const authToken = process.env.TURSO_AUTH_TOKEN;
if (!url || !authToken) {
  console.error('Faltan TURSO_DATABASE_URL y TURSO_AUTH_TOKEN en el entorno.');
  process.exit(1);
}
const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');
const markIdx = args.indexOf('--mark');

const db = createClient({ url, authToken });
await db.execute(
  `CREATE TABLE IF NOT EXISTS _turso_migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')))`,
);

const dir = join(process.cwd(), 'migrations');
const files = readdirSync(dir).filter((f) => /^\d{4}_.*\.sql$/.test(f) && f.slice(0, 4) >= FIRST).sort();

if (markIdx >= 0) {
  const prefix = args[markIdx + 1];
  const file = files.find((f) => f.startsWith(prefix));
  if (!file) throw new Error(`No hay migración ${prefix}`);
  await db.execute({ sql: 'INSERT OR IGNORE INTO _turso_migrations (name) VALUES (?)', args: [file] });
  console.log(`Anotada como aplicada: ${file}`);
  process.exit(0);
}

const done = new Set((await db.execute('SELECT name FROM _turso_migrations')).rows.map((r) => String(r.name)));
const pending = files.filter((f) => !done.has(f));
if (pending.length === 0) {
  console.log('Turso está al día: no hay migraciones pendientes.');
  process.exit(0);
}
console.log('Pendientes en Turso:\n  ' + pending.join('\n  '));
if (dryRun) process.exit(0);

for (const file of pending) {
  const sql = readFileSync(join(dir, file), 'utf8');
  process.stdout.write(`Aplicando ${file} ... `);
  try {
    await db.executeMultiple(`BEGIN;\n${sql}\n;INSERT INTO _turso_migrations (name) VALUES ('${file}');\nCOMMIT;`);
    console.log('OK');
  } catch (e) {
    try {
      await db.execute('ROLLBACK');
    } catch {}
    console.log('ERROR');
    console.error(`\n${file} falló: ${e.message}`);
    console.error('No se aplicó nada de ese archivo. Si ya estaba aplicada a mano, anotala con --mark <número>.');
    process.exit(1);
  }
}
console.log('Listo: Turso al día.');
