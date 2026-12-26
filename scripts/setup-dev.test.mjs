import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { parseEnv } from 'node:util';

const read = (path) => readFileSync(path, 'utf8');

function fixture(t) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'platter dev-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const api = join(root, 'apps/api');
  const env = join(api, '.env');
  const data = join(api, 'data/dev');
  const db = join(data, 'platter.db');
  const script = join(root, 'scripts/setup-dev.mjs');
  const trace = join(root, 'commands');
  mkdirSync(join(root, 'scripts'));
  copyFileSync(new URL('./setup-dev.mjs', import.meta.url), script);
  mkdirSync(join(api, 'prisma/migrations/000_init'), { recursive: true });
  writeFileSync(join(api, 'prisma/schema.prisma'), '');
  writeFileSync(join(api, 'prisma/migrations/000_init/migration.sql'), '');
  // This is the only executable on PATH. No pnpm builds or database calls.
  writeFileSync(
    join(root, 'pnpm'),
    `#!/bin/sh
    printf '%s|%s|%s|%s\\n' "$*" "$DATABASE_URL" "$DEFAULT_NODE_DRIVER" "$HOST" >> commands
    test -z "$JWT_SECRET$DIRECT_URL$PRISMA_SCHEMA_ENGINE_BINARY$OTHER_SECRET" || exit 3
    if [ -e fail ] && [ "$1" = db:generate ]; then exit 2; fi
    if [ -e change ] && [ "$1" = db:generate ]; then
      echo 'DATABASE_URL=file:/foreign.db' >> apps/api/.env
    fi
  `,
    { mode: 0o700 },
  );
  function run(extra = {}) {
    writeFileSync(trace, '');
    const result = spawnSync(process.execPath, [script], {
      cwd: api,
      env: { PATH: root, ...extra },
      encoding: 'utf8',
      timeout: 10_000,
    });
    assert.ifError(result.error);
    return { status: result.status, output: result.stdout + result.stderr, commands: read(trace) };
  }
  return { root, api, env, data, db, run };
}

test('fresh checkout builds and migrates only the local mock API database', (t) => {
  const f = fixture(t);
  const result = f.run({
    DIRECT_URL: 'other',
    PRISMA_SCHEMA_ENGINE_BINARY: 'other',
    OTHER_SECRET: 'other',
  });
  assert.equal(result.status, 0, result.output);
  const settings = parseEnv(read(f.env));
  assert.equal(settings.DATA_DIR, f.data);
  assert.equal(settings.BACKUP_DIR, join(f.data, 'backups'));
  assert.equal(settings.DATABASE_URL, 'file:' + f.db);
  assert.equal(settings.NODE_ENV, 'development');
  assert.equal(settings.PORT, '8080');
  assert.match(settings.JWT_SECRET, /^[a-f0-9]{64}$/);
  assert.equal(result.output.includes(settings.JWT_SECRET), false);
  for (const file of [f.env, f.db]) assert.equal(statSync(file).mode & 0o777, 0o600);
  for (const dir of [f.data, settings.BACKUP_DIR, join(f.data, 'servers')])
    assert.equal(statSync(dir).mode & 0o777, 0o700);
  const steps = ['--filter @platter/shared build', 'build:native', 'db:generate', 'db:migrate'];
  assert.deepEqual(
    result.commands.trim().split('\n'),
    steps.map((step) => step + '|' + settings.DATABASE_URL + '|mock|127.0.0.1'),
  );
  assert.match(result.output, /pnpm dev/);
});

test('a fresh checkout records a custom port and reprints the proxy setting on rerun', (t) => {
  const f = fixture(t);
  const result = f.run({ PORT: '8123' });
  assert.equal(result.status, 0, result.output);
  assert.equal(parseEnv(read(f.env)).PORT, '8123');
  const again = f.run();
  assert.equal(again.status, 0);
  assert.match(again.output, /VITE_API_TARGET=http:\/\/127.0.0.1:8123/);
});

test('reruns preserve settings, edited secrets, local ports and data', (t) => {
  const f = fixture(t);
  assert.equal(f.run().status, 0);
  const updated =
    read(f.env)
      .replace('PORT=8080', 'PORT=8123')
      .replace(/^JWT_SECRET=.*/m, 'JWT_SECRET=' + 'x'.repeat(42)) + 'LOG_LEVEL=debug\n';
  writeFileSync(f.env, updated);
  writeFileSync(f.db, 'existing data');
  const result = f.run();
  assert.equal(result.status, 0, result.output);
  assert.match(result.output, /VITE_API_TARGET=http:\/\/127.0.0.1:8123/);
  assert.doesNotMatch(result.output, /xxxxxxxx/);
  assert.equal(read(f.env), updated);
  assert.equal(read(f.db), 'existing data');
});

test('unmanaged files and exported production values never trigger commands', (t) => {
  const f = fixture(t);
  for (const override of [
    { DATABASE_URL: 'file:/outside.db' },
    { HOST: '0.0.0.0' },
    { DEFAULT_NODE_DRIVER: 'docker' },
    { NODE_ENV: 'production' },
    { DATA_DIR: '/elsewhere' },
    { JWT_SECRET: 'do-not-print' },
    { VITE_API_TARGET: 'https://outside.example' },
  ]) {
    const result = f.run(override);
    assert.equal(result.status, 1);
    assert.equal(result.commands, '');
    assert.doesNotMatch(result.output, /do-not-print|outside.db/);
    assert.equal(existsSync(f.env), false);
  }
  mkdirSync(f.data, { recursive: true });
  writeFileSync(f.db, 'unrelated');
  assert.equal(f.run().commands, '');
  assert.equal(existsSync(f.env), false);
  writeFileSync(f.env, 'DATABASE_URL=file:/production.db');
  const result = f.run();
  assert.equal(result.status, 1);
  assert.equal(result.commands, '');
  assert.equal(read(f.env), 'DATABASE_URL=file:/production.db');
  assert.equal(read(f.db), 'unrelated');
});

test('edited database targets and a second Prisma environment are rejected', (t) => {
  const f = fixture(t);
  assert.equal(f.run().status, 0);
  const settings = read(f.env);
  writeFileSync(f.env, settings.replace(/^DATABASE_URL=.*/m, 'DATABASE_URL=file:/foreign.db'));
  assert.equal(f.run().commands, '');
  writeFileSync(f.env, settings);
  writeFileSync(join(f.api, 'prisma/.env'), 'DATABASE_URL=file:/production.db');
  assert.equal(f.run().commands, '');
});

test('links at the env, data parent, database and SQLite sidecars are refused', (t) => {
  for (const name of [
    '.env',
    'data',
    'data/dev/platter.db',
    'data/dev/platter.db-wal',
    'data/dev/backups',
    'prisma/migrations/000_init/migration.sql',
  ]) {
    const f = fixture(t);
    assert.equal(f.run().status, 0);
    const existing = join(f.api, name);
    const outside = join(f.root, 'outside');
    writeFileSync(outside, 'untouched');
    rmSync(existing, { recursive: true, force: true });
    symlinkSync(outside, existing);
    const result = f.run();
    assert.equal(result.status, 1, name);
    assert.equal(result.commands, '', name);
    assert.equal(read(outside), 'untouched');
  }
  const f = fixture(t);
  assert.equal(f.run().status, 0);
  linkSync(f.db, join(f.root, 'other.db'));
  assert.equal(f.run().commands, '');
});

test('generation failure blocks migrations and allows retry with the same settings', (t) => {
  const f = fixture(t);
  const flag = join(f.root, 'fail');
  writeFileSync(flag, '');
  const failed = f.run();
  assert.equal(failed.status, 1);
  assert.doesNotMatch(failed.commands, /db:migrate/);
  const original = read(f.env);
  rmSync(flag);
  assert.equal(f.run().status, 0);
  assert.equal(read(f.env), original);
});

test('rechecks the local file before migration if settings changed during the build', (t) => {
  const f = fixture(t);
  writeFileSync(join(f.root, 'change'), '');
  const result = f.run();
  assert.equal(result.status, 1, result.output);
  assert.match(result.commands, /db:generate/);
  assert.doesNotMatch(result.commands, /db:migrate/);
});
