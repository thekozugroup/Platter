// Run from a checkout after pnpm install --frozen-lockfile. No Docker or seed account.
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';

const root = fileURLToPath(new URL('../', import.meta.url));
const api = join(root, 'apps/api');
const settings = join(api, '.env');
const prisma = join(api, 'prisma');
const data = join(api, 'data/dev');
const db = join(data, 'platter.db');
const header = '# Platter local development (pnpm setup:dev)';
const fixed = {
  NODE_ENV: 'development',
  HOST: '127.0.0.1',
  DEFAULT_NODE_DRIVER: 'mock',
  DATA_DIR: data,
  BACKUP_DIR: join(data, 'backups'),
  DATABASE_URL: 'file:' + db.split(sep).join('/'),
};
const stat = (path) => lstatSync(path, { throwIfNoEntry: false });
const fail = (message) => {
  console.error('setup:dev — ' + message);
  process.exit(1);
};
const existing = () =>
  fail(
    'Existing settings or data need manual setup. Keep your files and follow the development guide, or use a separate checkout.',
  );

function checkFile(path) {
  const entry = stat(path);
  if (entry && (!entry.isFile() || entry.nlink !== 1))
    fail('Expected a regular file without links at ' + path);
}

function checkFiles() {
  const migrations = join(prisma, 'migrations');
  for (const dir of [
    join(root, 'apps'),
    api,
    prisma,
    migrations,
    join(api, 'data'),
    data,
    fixed.BACKUP_DIR,
    join(data, 'servers'),
  ]) {
    const entry = stat(dir);
    if (entry && !entry.isDirectory()) fail('Expected a local directory without links at ' + dir);
  }
  if (stat(join(prisma, '.env')))
    fail('Resolve the conflicting apps/api/prisma/.env before using setup:dev.');
  checkFile(settings);
  checkFile(join(prisma, 'schema.prisma'));
  for (const migration of readdirSync(migrations, { withFileTypes: true })) {
    if (migration.isSymbolicLink()) fail('Unexpected link in Prisma migrations.');
    if (migration.isDirectory()) checkFile(join(migrations, migration.name, 'migration.sql'));
  }
  for (const name of ['platter.db', 'metrics.db']) {
    for (const suffix of ['', '-wal', '-shm', '-journal']) checkFile(join(data, name + suffix));
  }
}

function checkSettings() {
  const text = readFileSync(settings, 'utf8');
  if (text.split(/\r?\n/, 1)[0] !== header || !stat(db)) existing();
  const values = parseEnv(text);
  if (Object.entries(fixed).some(([key, value]) => values[key] !== value)) existing();
  if ((values.JWT_SECRET?.trim().length ?? 0) < 32)
    fail('Keep a private JWT_SECRET of at least 32 characters in apps/api/.env.');
  return values;
}

function configure() {
  // dotenv lets exported values override the file when pnpm dev runs later.
  for (const [key, value] of Object.entries(fixed)) {
    if (process.env[key] !== undefined && process.env[key] !== value) {
      fail('Unset ' + key + ' in this shell before running setup:dev or dev.');
    }
  }
  if (process.env.JWT_SECRET !== undefined)
    fail('Unset JWT_SECRET in this shell before running setup:dev or dev.');
  if (/[$#%"?\\\p{Cc}]/u.test(root.split(sep).join('/')))
    fail('Use a checkout path without dotenv or SQLite URL special characters.');
  checkFiles();
  const current = stat(settings) ? checkSettings() : null;
  const port = process.env.PORT ?? current?.PORT ?? '8080';
  if (!/^\d+$/.test(port) || Number(port) < 1 || Number(port) > 65535)
    fail('Choose a local PORT from 1 to 65535.');
  const target = 'http://127.0.0.1:' + port;
  if (process.env.VITE_API_TARGET && process.env.VITE_API_TARGET !== target)
    fail('Unset VITE_API_TARGET to use the local API.');
  if (current) return target;
  // Never infer that an existing world, database or backup belongs to this setup.
  if (stat(data) && readdirSync(data).length) existing();
  mkdirSync(data, { recursive: true, mode: 0o700 });
  const options = { flag: 'wx', mode: 0o600 };
  const lines = Object.entries(fixed).map(([key, value]) => key + '=' + JSON.stringify(value));
  lines.push(
    'PORT=' + port,
    'REGISTRATION_ENABLED=false',
    'JWT_SECRET=' + randomBytes(32).toString('hex'),
  );
  writeFileSync(db, '', options);
  writeFileSync(settings, [header, ...lines, ''].join('\n'), options);
  return target;
}

try {
  const target = configure();
  for (const dir of [fixed.BACKUP_DIR, join(data, 'servers')])
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  // Keep local toolchain and network configuration. Never forward application
  // secrets, Prisma overrides or unrelated database URLs to build commands.
  const env = { ...fixed };
  for (const key of [
    'PATH',
    'HOME',
    'TMPDIR',
    // Prisma caches downloaded engines here. A clean install and setup
    // must agree on this path, including in offline environments.
    'XDG_CACHE_HOME',
    'PNPM_HOME',
    'COREPACK_HOME',
    'CARGO_HOME',
    'RUSTUP_HOME',
    'HTTPS_PROXY',
    'HTTP_PROXY',
    'NO_PROXY',
    'SSL_CERT_FILE',
    'NODE_EXTRA_CA_CERTS',
  ]) {
    if (process.env[key]) env[key] = process.env[key];
  }
  for (const args of [
    ['--filter', '@platter/shared', 'build'],
    ['build:native'],
    ['db:generate'],
    ['db:migrate'],
  ]) {
    if (args[0] === 'db:migrate') {
      checkFiles();
      checkSettings();
    }
    const child = spawnSync('pnpm', args, { cwd: root, env, stdio: 'inherit' });
    if (child.status !== 0)
      fail('pnpm ' + args.join(' ') + ' failed. Fix the issue above and rerun pnpm setup:dev.');
  }
  const prefix = target === 'http://127.0.0.1:8080' ? '' : 'VITE_API_TARGET=' + target + ' ';
  process.stdout.write(
    'Local mock setup ready. Run ' + prefix + 'pnpm dev and open http://localhost:5173.\n',
  );
} catch (error) {
  fail(
    'Could not prepare the checkout (' +
      (error.code ?? 'invalid configuration') +
      '). Check file permissions and local settings.',
  );
}
