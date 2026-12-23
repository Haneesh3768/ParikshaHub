import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { URL, fileURLToPath } from 'node:url';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const envPath = path.join(rootDir, '.env');

if (existsSync(envPath)) {
  const lines = readFileSync(envPath, 'utf8').split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eqIdx = line.indexOf('=');
    if (eqIdx === -1) continue;
    const key = line.slice(0, eqIdx).trim();
    const val = line.slice(eqIdx + 1).trim();
    if (!(key in process.env)) {
      process.env[key] = val;
    }
  }
}

const args = process.argv.slice(2);
if (args[0] === 'migrate' && process.env.DATABASE_URL_MIGRATION) {
  const schemaArg = args.find((arg) => arg.startsWith('--schema='));
  if (!schemaArg) throw new Error('Migration requires an explicit --schema path.');
  const schemaPath = path.resolve(process.cwd(), schemaArg.slice('--schema='.length));
  const schemaSource = readFileSync(schemaPath, 'utf8');
  const datasourceEnv = schemaSource.match(/url\s*=\s*env\("([A-Z0-9_]+)"\)/)?.[1];
  if (!datasourceEnv) throw new Error(`Unable to find datasource URL env in ${schemaPath}`);

  const pathSchema = schemaArg
    .replace(/\\/g, '/')
    .split('/')
    .filter((part) =>
      [
        'application',
        'payment',
        'examination',
        'admit-card',
        'scanning',
        'scoring',
        'result',
        'notification',
      ].includes(part),
    )
    .at(-1);
  const serviceSchema = path
    .basename(process.cwd())
    .replace(/-service$/, '')
    .replace('-', '_');
  const schema = pathSchema === 'admit-card' ? 'admit_card' : (pathSchema ?? serviceSchema);
  const migrationUrl = new URL(process.env.DATABASE_URL_MIGRATION);
  migrationUrl.searchParams.set('schema', schema);
  process.env[datasourceEnv] = migrationUrl.toString();
}
const prismaCmd = process.platform === 'win32' ? 'prisma.cmd' : 'prisma';
const localBin = path.join(process.cwd(), 'node_modules', '.bin', prismaCmd);
const result = spawnSync(localBin, args, {
  stdio: 'inherit',
  shell: process.platform === 'win32',
  env: process.env,
});

process.exit(result.status ?? 1);
