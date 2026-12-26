// Run with node --test docker/install.test.mjs. Only Compose config uses the
// real CLI when available. No test starts a container or opens a network port.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  symlinkSync,
  unlinkSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const read = (file) => readFileSync(file, 'utf8');

function existingDatabase(file) {
  const db = new DatabaseSync(file);
  db.exec(`CREATE TABLE "User" (id TEXT); INSERT INTO "User" VALUES ('owner')`);
  db.close();
}

async function fixture(t) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'platter-install-'));
  const socket = join(root, 'docker.sock');
  const daemon = createServer();
  daemon.listen(socket);
  await once(daemon, 'listening');
  t.after(() => {
    daemon.close();
    rmSync(root, { recursive: true, force: true });
  });
  const script = (name, body) =>
    writeFileSync(join(root, name), '#!/bin/sh\n' + body + '\n', { mode: 0o700 });
  script('ss', 'exit 0');
  script('df', 'printf "Filesystem\\nfake 0 0 20000000\\n"');
  script('curl', 'echo "curl $*" >>"$TRACE"');
  // Run the production entrypoint in a private tree with a stand-in for
  // Prisma. It records every migration attempt, including failed attempts.
  const entry = join(root, 'entrypoint.sh');
  writeFileSync(
    entry,
    read(join(repo, 'docker/entrypoint.sh')).replaceAll('cd /app', 'cd "$ROOT"'),
  );
  const api = join(root, 'apps/api');
  mkdirSync(join(api, 'node_modules/prisma/build'), { recursive: true });
  mkdirSync(join(api, 'prisma/migrations'), { recursive: true });
  writeFileSync(join(api, 'prisma/migrations/fixture.sql'), '');
  writeFileSync(
    join(api, 'node_modules/prisma/build/index.js'),
    `
    const fs = require('node:fs');
    const {DatabaseSync} = require('node:sqlite');
    fs.appendFileSync(process.env.TRACE,'migrate\\n');
    if (process.env.FAIL === 'migration') process.exit(1);
    const db = new DatabaseSync(process.env.DATABASE_URL.slice(5));
    db.exec('CREATE TABLE IF NOT EXISTS "User" (id TEXT)');
    db.close();
  `,
  );
  // Run the installer’s actual UID probe against isolated stand-ins. Never
  // invoke the real Docker daemon or change any directory ownership here.
  script(
    'platter-storage',
    `
    cat >"$ROOT/storage-request"
    [ "$FAIL" != storage ] || exit 1
    echo '{"ok":true,"data":{"entries":0,"bytes":0}}'
  `,
  );
  script(
    'platter-modpacks',
    `
    cat >"$ROOT/modpack-request"
    if [ "$FAIL" = modpacks ]; then echo '{"ok":false}'; else echo '{"ok":true,"data":{"hits":[]}}'; fi
  `,
  );
  script(
    'platter-diagnostics',
    `
    cat >"$ROOT/diagnostics-request"
    if [ "$FAIL" = diagnostics ]; then echo '{"ok":true,"data":{"findings":[]}}'; else echo '{"ok":true,"data":{"findings":[{"code":"jvm_out_of_memory","line":0}]}}'; fi
  `,
  );
  script(
    'platter-query',
    `
    cat >"$ROOT/query-request"
    if [ "$FAIL" = query ]; then echo '{"ok":true,"data":{}}'; else echo '{"ok":true,"data":{"kind":"unavailable","reason":"unreachable"}}'; fi
  `,
  );
  script(
    'docker',
    `
    echo "docker $*" >>"$TRACE"
    case "$*" in
      context*) echo "unix://$SOCKET" ;;
      "container inspect"*) [ -n "$ACTIVE" ] && echo "$ACTIVE" ;;
      "run "*"--entrypoint /usr/bin/stat "*)
        [ "$FAIL" != stat ] || exit 1
        echo "$SOCKET_GID" ;;
      "build "*) [ "$FAIL" != build ] ;;
      "run "*"--user 0:0"*)
        for arg; do
          case "$arg" in
            type=bind,source=*) data=$(printf '%s' "$arg" | cut -d, -f2 | cut -d= -f2-) ;;
            .platter-new.*) case "$data" in "$ROOT"/*) unlink "$data/$arg" ;; *) exit 12 ;; esac ;;
          esac
        done ;;
      "run "*"--user 1001:1001"*)
        [ "$FAIL" != write ] || exit 1
        while [ "$#" -gt 0 ] && [ "$1" != -ec ]; do shift; done
        body=$(printf '%s' "$2" | sed "s|/app/target/release/|$ROOT/|g;s|/usr/local/bin/entrypoint.sh|$ROOT/entrypoint.sh|g")
        shift 2
        exec sh -ec "$body" "$@" ;;
      "compose --env-file "*)
        test -z "$PLATTER_BIND$JWT_SECRET$PLATTER_DATA_DIR$PLATTER_IMAGE$DATABASE_URL$PLATTER_STORAGE_ID$PLATTER_CS2_IMAGE_ID" || exit 15
        data=$(sed -n 's/^PLATTER_DATA_DIR=//p' .env)
        case "$data" in "$ROOT"/*) ;; *) exit 16 ;; esac
        case "$*" in
          *" up "*)
            [ "$FAIL" != startup ] || exit 1
            identity=$(sed -n 's/^PLATTER_STORAGE_ID=//p' .env)
            database=$(sed -n 's/^DATABASE_URL=//p' .env)
            [ -n "$identity" ] || exit 17
            [ -n "$database" ] || database="file:$data/platter.db"
            DATA_DIR="$data" DATABASE_URL="$database" PLATTER_STORAGE_ID="$identity" sh "$ROOT/entrypoint.sh" true ;;
          *" exec "*) [ "$FAIL" != socket ] ;;
        esac ;;
    esac
  `,
  );
  const trace = join(root, 'log');
  const dir = join(root, 'platter');
  const run = (args = [], extra = {}) => {
    writeFileSync(trace, '');
    const result = spawnSync(
      'sh',
      [join(repo, 'install.sh'), '--yes', '--public-host', 'play.example.org', ...args],
      {
        cwd: root,
        env: {
          PATH: root + ':' + process.env.PATH,
          TRACE: trace,
          SOCKET: socket,
          SOCKET_GID: '1000',
          ROOT: root,
          ...extra,
        },
        encoding: 'utf8',
        timeout: 10000,
      },
    );
    assert.ifError(result.error);
    return { status: result.status, log: read(trace), output: result.stdout + result.stderr };
  };
  const data = join(dir, 'data');
  const env = join(dir, '.env');
  const identity = () => read(env).match(/^PLATTER_STORAGE_ID=(.*)$/m)[1];
  const restart = (extra = {}) => {
    writeFileSync(trace, '');
    const result = spawnSync('sh', [entry, 'true'], {
      cwd: root,
      encoding: 'utf8',
      timeout: 10_000,
      env: {
        PATH: process.env.PATH,
        TRACE: trace,
        ROOT: root,
        DATA_DIR: data,
        DATABASE_URL: 'file:' + join(data, 'platter.db'),
        PLATTER_STORAGE_ID: identity(),
        ...extra,
      },
    });
    assert.ifError(result.error);
    return { status: result.status, output: result.stdout + result.stderr, log: read(trace) };
  };
  return { run, socket, root, dir, env, data, identity, restart };
}

test('checkout build uses a local tag, private settings, UID probe and loopback first claim', async (t) => {
  const f = await fixture(t);
  const result = f.run(['--build']);
  assert.equal(result.status, 0, result.output);
  assert.ok(result.log.includes('docker build --tag platter:local ' + repo));
  assert.doesNotMatch(result.log, /docker pull|compose .* pull /);
  assert.match(result.log, /--network none .*--cap-drop ALL .*--user 0:0 --cap-add CHOWN/);
  assert.match(result.log, /--user 1001:1001 --group-add/);
  assert.ok(result.log.includes(`source=${f.data},target=${f.data} --user 1001:1001`));
  assert.match(result.log, /up --pull never -d/);
  assert.match(result.log, /http:\/\/127\.0\.0\.1:8080\/api\/v1\/system\/ready/);
  const env = read(f.env);
  assert.equal(statSync(f.env).mode & 0o777, 0o600);
  assert.match(env, /^JWT_SECRET=[a-zA-Z0-9+/=]{64}$/m);
  assert.match(env, /^PLATTER_BIND=127\.0\.0\.1$/m);
  assert.ok(env.includes('PLATTER_DATA_DIR=' + f.data));
  assert.ok(env.includes('PLATTER_DOCKER_SOCKET=' + f.socket));
  assert.match(env, /^DOCKER_GID=1000$/m);
  assert.match(
    result.log,
    /--user 1001:1001 --entrypoint \/usr\/bin\/stat .*docker\.sock,readonly platter:local -Lc %g/,
  );
  assert.doesNotMatch(result.output, /JWT_SECRET/);
  assert.match(env, /^PLATTER_STORAGE_ID=\.platter-store\.[A-Za-z0-9]{12}$/m);
  const storage = JSON.parse(read(join(f.root, 'storage-request')));
  assert.equal(storage.op, 'usage');
  assert.equal(dirname(storage.root), f.data);
  assert.equal(existsSync(storage.root), false);
  assert.deepEqual(JSON.parse(read(join(f.root, 'diagnostics-request'))), {
    game: 'minecraft-java',
    lines: ['java.lang.OutOfMemoryError: Java heap space'],
  });
  assert.deepEqual(JSON.parse(read(join(f.root, 'query-request'))), {
    host: '127.0.0.1',
    port: 25565,
    session: 0,
    full: false,
    timeoutMs: 1000,
    denyLoopback: true,
  });
  assert.deepEqual(JSON.parse(read(join(f.root, 'modpack-request'))), {
    op: 'search',
    response: { hits: [], total_hits: 0, offset: 0, limit: 1 },
  });
  const changed = f.run(['--build', '--port', '9000'], {
    PLATTER_BIND: '0.0.0.0',
    PLATTER_IMAGE: 'other:latest',
    PLATTER_CS2_IMAGE_ID: 'discard-this-shell-override',
    PLATTER_DATA_DIR: '/tmp/unrelated',
    JWT_SECRET: 'wrong',
    DATABASE_URL: 'file:/other.db',
    PLATTER_STORAGE_ID: 'wrong',
  });
  assert.equal(changed.status, 0, changed.output);
  assert.equal(read(f.env), env);
  assert.doesNotMatch(changed.log, /chown|--cap-add|--user 0:0/);
  assert.match(changed.log, /127\.0\.0\.1:8080/);
});

test('rootless daemon, explicit IPv4 bind and saved release settings survive upgrades', async (t) => {
  const f = await fixture(t);
  const result = f.run(
    ['--image', 'example/platter:pin', '--bind', '192.0.2.7', '--port', '8090'],
    {
      DOCKER_HOST: 'unix://' + f.socket,
      SOCKET_GID: '0',
    },
  );
  assert.equal(result.status, 0, result.output);
  assert.match(result.log, /docker pull example\/platter:pin/);
  assert.match(result.log, /http:\/\/192\.0\.2\.7:8090/);
  const env = read(f.env).replace('PLATTER_PORT=8090', 'PLATTER_PORT="8090" # saved');
  assert.match(env, /^DOCKER_GID=0$/m);
  writeFileSync(f.env, env);
  const upgrade = f.run(['--image', 'other:later']);
  assert.equal(upgrade.status, 0, upgrade.output);
  assert.equal(read(f.env), env);
  assert.match(upgrade.log, /docker pull example\/platter:pin/);
  assert.match(upgrade.log, /192\.0\.2\.7:8090/);
  assert.doesNotMatch(upgrade.log, /--entrypoint \/usr\/bin\/stat/);
  const blocked = f.run(['--build']);
  assert.equal(blocked.status, 1);
  assert.doesNotMatch(blocked.log, /docker build|docker pull|docker run/);
  assert.equal(read(f.env), env);
});

test('a failed or malformed socket measurement stops before creating storage', async (t) => {
  const f = await fixture(t);
  for (const extra of [{ FAIL: 'stat' }, { SOCKET_GID: '' }, { SOCKET_GID: 'admin' }]) {
    const result = f.run(['--build'], extra);
    assert.equal(result.status, 1);
    assert.match(result.output, /Docker socket group/);
    assert.doesNotMatch(result.log, /--user 0:0| up /);
    assert.equal(existsSync(f.dir), false);
  }
});

test('unwritable existing directory fails without ownership changes, start or config writes', async (t) => {
  const f = await fixture(t);
  mkdirSync(f.data, { recursive: true });
  const save = join(f.data, 'world');
  writeFileSync(save, 'unchanged');
  const result = f.run(['--build'], { FAIL: 'write' });
  assert.equal(result.status, 1);
  assert.match(result.output, /UID 1001/);
  assert.doesNotMatch(result.log, /chown|--cap-add|--user 0:0| up /);
  assert.equal(read(save), 'unchanged');
  assert.equal(existsSync(f.env), false);
});

test('invalid inputs, a remote daemon and a failed build leave no install behind', async (t) => {
  const f = await fixture(t);
  for (const args of [
    ['--data-dir', 'relative'],
    ['--data-dir', '/'],
    ['--data-dir', '/tmp/a/../b'],
    ['--data-dir', '/tmp/a\nKEY=value'],
    ['--bind', '999.1.2.3'],
    ['--bind', '127.0.0.1:8080'],
    ['--public-host', 'host\nPLATTER_BIND=0.0.0.0'],
    ['--image', 'custom:tag'],
  ]) {
    const result = f.run(['--build', ...args]);
    assert.equal(result.status, 1, result.output);
    assert.doesNotMatch(result.log, /docker build|docker pull|docker run/);
  }
  for (const extra of [
    { DOCKER_HOST: 'tcp://remote.invalid' },
    { PLATTER_DOCKER_SOCKET: '/missing.sock' },
    { FAIL: 'build' },
  ]) {
    const result = f.run(['--build'], extra);
    assert.equal(result.status, 1, result.output);
    assert.doesNotMatch(result.log, /docker run| up /);
  }
  assert.equal(existsSync(f.dir), false);
});

test('upgrades fail closed on missing data, and inaccessible socket after boot never reports success', async (t) => {
  const f = await fixture(t);
  const failed = f.run(['--build'], { FAIL: 'socket' });
  assert.equal(failed.status, 1);
  assert.match(failed.output, /cannot access the Docker socket/);
  assert.doesNotMatch(failed.output, /Platter is running/);
  const env = read(f.env).replace(f.data, f.data + '-missing');
  writeFileSync(f.env, env);
  const result = f.run(['--build']);
  assert.equal(result.status, 1);
  assert.match(result.output, /data directory is missing/);
  assert.equal(existsSync(f.data + '-missing'), false);
});

test('the same container name cannot replace a different installation', async (t) => {
  const f = await fixture(t);
  const blocked = f.run(['--build'], { ACTIVE: '/another/install' });
  assert.equal(blocked.status, 1);
  assert.match(blocked.output, /outside this install/);
  assert.doesNotMatch(blocked.log, /docker build|docker pull|docker run/);
  assert.equal(f.run(['--build']).status, 0);
  const upgrade = f.run(['--build'], { ACTIVE: f.dir });
  assert.equal(upgrade.status, 0, upgrade.output);
});

test('managed settings and the original storage identity are mandatory on upgrades', async (t) => {
  const f = await fixture(t);
  assert.equal(f.run(['--build']).status, 0);
  const env = read(f.env);
  const missing = () => {
    const result = f.run(['--build'], { ACTIVE: f.dir });
    assert.equal(result.status, 1, result.output);
    assert.doesNotMatch(result.log, / up |--user 0:0/);
    assert.doesNotMatch(result.output, /Platter is running/);
    return result;
  };
  unlinkSync(f.env);
  assert.match(missing().output, /missing/);
  writeFileSync(f.env, env.replace(/^PLATTER_DATA_DIR=.*$/m, ''));
  renameSync(f.data, f.data + '-moved');
  assert.match(missing().output, /Restore PLATTER_DATA_DIR/);
  assert.equal(existsSync(f.data), false);
  writeFileSync(f.env, env);
  mkdirSync(f.data);
  assert.match(missing().output, /Storage identity mismatch/);
  writeFileSync(join(f.data, 'platter.db'), 'another install');
  assert.match(missing().output, /Storage identity mismatch/);
  renameSync(f.data, f.data + '-other');
  renameSync(f.data + '-moved', f.data);
  writeFileSync(f.env, env.replace(/^PLATTER_STORAGE_ID=.*$/m, ''));
  assert.match(missing().output, /Restore the original PLATTER_STORAGE_ID/);
  existingDatabase(join(f.data, 'other.db'));
  writeFileSync(f.env, env + '\nDATABASE_URL=file:' + f.data + '/other.db\n');
  assert.match(missing().output, /Storage identity mismatch/);
  writeFileSync(f.env, env);
  writeFileSync(join(f.data, 'platter.db'), '');
  assert.match(missing().output, /missing or empty/);
  assert.equal(read(f.env), env);
});

test('legacy managed storage is checked before adopting a marker and keeps existing settings', async (t) => {
  const f = await fixture(t);
  mkdirSync(f.data, { recursive: true });
  const before = [
    'JWT_SECRET=' + 's'.repeat(64),
    'PLATTER_DATA_DIR=' + f.data,
    'PLATTER_IMAGE=platter:local',
    'PLATTER_PORT=9234',
  ].join('\n');
  writeFileSync(f.env, before);
  writeFileSync(
    join(f.dir, 'docker-compose.yml'),
    '# Platter. Managed by install.sh — edit .env for configuration, not this file.\n',
  );
  const missing = f.run(['--build']);
  assert.equal(missing.status, 1, missing.output);
  assert.match(missing.output, /missing or empty/);
  assert.equal(read(f.env), before);
  existingDatabase(join(f.data, 'platter.db'));
  const database = readFileSync(join(f.data, 'platter.db'));
  const adopted = f.run(['--build']);
  assert.equal(adopted.status, 0, adopted.output);
  assert.ok(read(f.env).startsWith(before));
  assert.match(read(f.env), /^PLATTER_STORAGE_ID=/m);
  assert.deepEqual(readFileSync(join(f.data, 'platter.db')), database);
  assert.doesNotMatch(adopted.log, /--user 0:0/);
});

test('a failed first start can be retried without switching the secret or data path', async (t) => {
  const f = await fixture(t);
  const failed = f.run(['--build'], { FAIL: 'startup' });
  assert.equal(failed.status, 1, failed.output);
  assert.equal(statSync(join(f.data, 'platter.db')).size, 0);
  const settings = read(f.env);
  assert.match(settings, /^PLATTER_STORAGE_ID=/m);
  const retry = f.run(['--build']);
  assert.equal(retry.status, 0, retry.output);
  assert.ok(read(f.env).startsWith(settings));
  assert.match(read(f.env), /^PLATTER_STORAGE_ID=/m);
  assert.doesNotMatch(retry.log, /--user 0:0/);
});

test('entrypoint permits one bootstrap and refuses invalid storage before any migration', async (t) => {
  const f = await fixture(t);
  const failed = f.run(['--build'], { FAIL: 'migration' });
  assert.equal(failed.status, 1);
  assert.match(failed.log, /migrate\n/);
  const marker = join(f.data, f.identity());
  const file = join(f.data, 'platter.db');
  const pending = read(marker);
  assert.equal(JSON.parse(pending).state, 'pending');
  assert.equal(statSync(file).mode & 0o777, 0o600);
  const retry = f.restart();
  assert.equal(retry.status, 0, retry.output);
  const active = read(marker);
  assert.equal(JSON.parse(active).state, 'active');
  const database = readFileSync(file);
  const blocked = (extra = {}) => {
    const attempt = f.restart(extra);
    assert.equal(attempt.status, 1, attempt.output);
    assert.equal(attempt.log, '', 'Prisma ran on unverified storage');
  };
  blocked({ PLATTER_STORAGE_ID: '../wrong' });
  blocked({ PLATTER_STORAGE_ID: '.platter-store.000000000000' });
  for (const text of ['', 'invalid', active + '\n', pending.replace(f.identity(), 'wrong')]) {
    writeFileSync(marker, text);
    blocked();
  }
  writeFileSync(marker, active);
  for (const target of [marker, file]) {
    const saved = target + '.saved';
    renameSync(target, saved);
    blocked();
    assert.equal(existsSync(target), false);
    symlinkSync(saved, target);
    blocked();
    unlinkSync(target);
    linkSync(saved, target);
    blocked();
    unlinkSync(target);
    mkdirSync(target);
    blocked();
    rmSync(target, { recursive: true });
    renameSync(saved, target);
  }
  for (const content of ['', 'unrelated']) {
    writeFileSync(file, content);
    blocked();
  }
  unlinkSync(file);
  const unrelated = new DatabaseSync(file);
  unrelated.exec('CREATE TABLE Other (id TEXT)');
  unrelated.close();
  blocked();
  writeFileSync(file, database);
  assert.equal(f.restart().status, 0);
  assert.equal(read(marker), active);
  const migrations = join(f.root, 'apps/api/prisma/migrations');
  renameSync(migrations, migrations + '.saved');
  blocked();
  renameSync(migrations + '.saved', migrations);
  // A manual container without installer settings retains its normal boot.
  const manual = join(f.root, 'operator.db');
  assert.equal(f.restart({ PLATTER_STORAGE_ID: '', DATABASE_URL: 'file:' + manual }).status, 0);
  assert.ok(statSync(manual).size);
});

test('can adopt an earlier empty marker only during an upgrade with its original database', async (t) => {
  const f = await fixture(t);
  assert.equal(f.run(['--build']).status, 0);
  const marker = join(f.data, f.identity());
  writeFileSync(marker, '');
  assert.equal(f.run(['--build']).status, 1);
  writeFileSync(
    join(f.dir, 'docker-compose.yml'),
    '# Platter. Managed by install.sh\n# Storage identity is recorded after readiness\n',
  );
  const file = join(f.data, 'platter.db');
  renameSync(file, file + '.saved');
  assert.equal(f.run(['--build']).status, 1);
  assert.equal(read(marker), '');
  renameSync(file + '.saved', file);
  const result = f.run(['--build']);
  assert.equal(result.status, 0, result.output);
  assert.equal(JSON.parse(read(marker)).state, 'active');
});

test('cannot adopt an unclaimed nonempty data directory as a fresh installation', async (t) => {
  const f = await fixture(t);
  mkdirSync(f.data, { recursive: true });
  writeFileSync(join(f.data, 'existing-world'), 'existing');
  const blocked = f.run(['--build']);
  assert.equal(blocked.status, 1, blocked.output);
  assert.doesNotMatch(blocked.log, / up /);
  assert.equal(read(join(f.data, 'existing-world')), 'existing');
  assert.equal(existsSync(join(f.data, 'platter.db')), false);
});

test('resumes only an isolated private pending pair interrupted before .env publication', async (t) => {
  const f = await fixture(t);
  assert.equal(f.run(['--build'], { FAIL: 'startup' }).status, 1);
  const id = f.identity();
  const marker = join(f.data, id);
  const pending = read(marker);
  const file = join(f.data, 'platter.db');
  const compose = join(f.dir, 'docker-compose.yml');
  const blocked = () => {
    const result = f.run(['--build']);
    assert.equal(result.status, 1, result.output);
    assert.doesNotMatch(result.log, / up |^migrate$/m);
    assert.equal(existsSync(f.env), false);
  };
  // A saved managed Compose file without its .env needs explicit recovery.
  unlinkSync(f.env);
  blocked();
  unlinkSync(compose);
  for (const text of [
    '',
    'corrupt',
    pending.replace('pending', 'active'),
    pending.replace('platter.db', 'other.db'),
    pending.replace(id, 'wrong'),
  ]) {
    writeFileSync(marker, text);
    blocked();
    assert.equal(read(marker), text);
  }
  writeFileSync(marker, pending);
  for (const name of ['.platter-store.000000000001', 'world.dat', 'platter.db-wal']) {
    const other = join(f.data, name);
    writeFileSync(other, 'data');
    blocked();
    assert.equal(read(other), 'data');
    unlinkSync(other);
  }
  for (const target of [marker, file]) {
    chmodSync(target, 0o644);
    blocked();
    chmodSync(target, 0o600);
    const saved = join(f.root, 'saved');
    renameSync(target, saved);
    blocked();
    symlinkSync(saved, target);
    blocked();
    unlinkSync(target);
    linkSync(saved, target);
    blocked();
    unlinkSync(target);
    renameSync(saved, target);
  }
  writeFileSync(file, 'preserve me');
  blocked();
  assert.equal(read(file), 'preserve me');
  writeFileSync(file, '');
  const valid = f.run(['--build']);
  assert.equal(valid.status, 0, valid.output);
  assert.equal(f.identity(), id);
  assert.equal(JSON.parse(read(marker)).state, 'active');
  assert.ok(statSync(file).size > 0);
});

test('an existing custom database still requires a matching storage marker', async (t) => {
  const f = await fixture(t);
  mkdirSync(f.data, { recursive: true });
  writeFileSync(
    f.env,
    [
      'JWT_SECRET=' + 's'.repeat(64),
      'PLATTER_DATA_DIR=' + f.data,
      'PLATTER_IMAGE=platter:local',
      'DATABASE_URL=file:' + f.data + '/custom.db',
    ].join('\n'),
  );
  existingDatabase(join(f.data, 'custom.db'));
  const database = readFileSync(join(f.data, 'custom.db'));
  writeFileSync(join(f.dir, 'docker-compose.yml'), '# Platter. Managed by install.sh\n');
  for (let i = 0; i < 2; i++) {
    const result = f.run(['--build']);
    assert.equal(result.status, 0, result.output);
    assert.equal(existsSync(join(f.data, 'platter.db')), false);
  }
  const id = read(f.env).match(/^PLATTER_STORAGE_ID=(.*)$/m)[1];
  const marker = join(f.data, id);
  unlinkSync(marker);
  symlinkSync(join(f.data, 'custom.db'), marker);
  const blocked = f.run(['--build']);
  assert.equal(blocked.status, 1, blocked.output);
  assert.match(blocked.output, /Storage identity mismatch/);
  assert.deepEqual(readFileSync(join(f.data, 'custom.db')), database);
});

test('refuses mismatched sockets and linked data parents while allowing the same socket alias', async (t) => {
  const f = await fixture(t);
  const socket = join(f.root, 'other.sock');
  const other = createServer();
  other.listen(socket);
  await once(other, 'listening');
  t.after(() => other.close());
  const mismatch = f.run(['--build'], { PLATTER_DOCKER_SOCKET: socket });
  assert.equal(mismatch.status, 1, mismatch.output);
  assert.match(mismatch.output, /differs from the active Docker endpoint/);
  const alias = join(f.root, 'alias');
  symlinkSync(f.root, alias);
  const linked = f.run(['--build', '--data-dir', join(alias, 'hidden')]);
  assert.equal(linked.status, 1, linked.output);
  assert.match(linked.output, /symlink/);
  assert.equal(existsSync(join(f.root, 'hidden')), false);
  for (const result of [mismatch, linked])
    assert.doesNotMatch(result.log, /docker build|docker pull|docker run/);
  const accepted = f.run(['--build'], { PLATTER_DOCKER_SOCKET: join(alias, 'docker.sock') });
  assert.equal(accepted.status, 0, accepted.output);
});

test('broken storage, modpack and query workers fail before starting Compose or configuring an install', async (t) => {
  const f = await fixture(t);
  for (const FAIL of ['storage', 'modpacks', 'diagnostics', 'query']) {
    const result = f.run(['--build'], { FAIL });
    assert.equal(result.status, 1, result.output);
    assert.match(result.output, /native workers/);
    assert.doesNotMatch(result.log, / up /);
    assert.equal(existsSync(f.env), false);
    const probe = JSON.parse(read(join(f.root, 'storage-request')));
    assert.equal(existsSync(probe.root), false);
  }
  assert.equal(f.run(['--build']).status, 0);
});

test('checkout and standalone templates resolve identical binds, image and database', async (t) => {
  if (spawnSync('docker', ['compose', 'version']).status !== 0)
    return t.skip('Compose CLI unavailable');
  const f = await fixture(t);
  const result = f.run(['--build']);
  assert.equal(result.status, 0, result.output);
  const config = (file, expectMissingId = false) => {
    const parsed = spawnSync(
      'docker',
      [
        'compose',
        '-p',
        'platter-test',
        '--env-file',
        f.env,
        '-f',
        file,
        'config',
        '--format',
        'json',
      ],
      {
        cwd: f.root,
        encoding: 'utf8',
        env: {
          PATH: process.env.PATH,
          HOME: f.root,
          DOCKER_HOST: 'unix://' + join(f.root, 'unused.sock'),
        },
      },
    );
    if (expectMissingId) {
      assert.notEqual(parsed.status, 0);
      assert.match(parsed.stderr, /PLATTER_STORAGE_ID/);
      return;
    }
    assert.equal(parsed.status, 0, parsed.stderr);
    return JSON.parse(parsed.stdout).services.platter;
  };
  const manual = config(join(repo, 'docker-compose.yml'));
  const installed = config(join(f.dir, 'docker-compose.yml'));
  assert.equal(manual.build.context, repo);
  delete manual.build;
  assert.deepEqual(installed, manual);
  assert.equal(manual.stop_grace_period, '25s');
  assert.equal(manual.ports[0].host_ip, '127.0.0.1');
  assert.equal(manual.environment.DATABASE_URL, 'file:' + f.data + '/platter.db');
  assert.equal(manual.environment.PLATTER_IMAGE, manual.image);
  assert.equal(manual.environment.PLATTER_STORAGE_ID, f.identity());
  assert.equal(manual.environment.PLATTER_CS2_IMAGE_ID, '');
  const imageId = 'sha256:' + 'f'.repeat(64);
  writeFileSync(f.env, read(f.env) + '\nPLATTER_CS2_IMAGE_ID=' + imageId + '\n');
  for (const file of [join(repo, 'docker-compose.yml'), join(f.dir, 'docker-compose.yml')]) {
    assert.equal(config(file).environment.PLATTER_CS2_IMAGE_ID, imageId);
  }
  assert.deepEqual(
    manual.volumes.map((v) => [v.source, v.target, Boolean(v.bind?.create_host_path)]),
    [
      [f.data, f.data, false],
      [f.socket, '/var/run/docker.sock', false],
    ],
  );
  writeFileSync(f.env, read(f.env).replace(/^PLATTER_STORAGE_ID=.*$/m, ''));
  config(join(f.dir, 'docker-compose.yml'), true);
  assert.equal(config(join(repo, 'docker-compose.yml')).environment.PLATTER_STORAGE_ID, '');
});
