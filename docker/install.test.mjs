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
import {
  existsSync,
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
      "run "*"--user 1001:1001"*)
        [ "$FAIL" != write ] || exit 1
        while [ "$#" -gt 0 ] && [ "$1" != -ec ]; do shift; done
        body=$(printf '%s' "$2" | sed "s|/app/target/release/|$ROOT/|g")
        shift 2
        exec sh -ec "$body" "$@" ;;
      "compose --env-file "*)
        test -z "$PLATTER_BIND$JWT_SECRET$PLATTER_DATA_DIR$PLATTER_IMAGE$DATABASE_URL" || exit 15
        data=$(sed -n 's/^PLATTER_DATA_DIR=//p' .env)
        case "$data" in "$ROOT"/*) ;; *) exit 16 ;; esac
        case "$*" in
          *" up "*)
            [ "$FAIL" != startup ] || exit 1
            if ! grep -q '^DATABASE_URL=' .env && [ ! -e "$data/platter.db" ]; then
              echo "fixture" > "$data/platter.db"
            fi ;;
          *" exec "*"mktemp .platter-store."*) (cd "$data" && mktemp .platter-store.XXXXXXXXXXXX) ;;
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
  return { run, socket, root, dir, env: join(dir, '.env'), data: join(dir, 'data') };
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
  assert.deepEqual(JSON.parse(read(join(f.root, 'modpack-request'))), {
    op: 'search',
    response: { hits: [], total_hits: 0, offset: 0, limit: 1 },
  });
  const changed = f.run(['--build', '--port', '9000'], {
    PLATTER_BIND: '0.0.0.0',
    PLATTER_IMAGE: 'other:latest',
    PLATTER_DATA_DIR: '/tmp/unrelated',
    JWT_SECRET: 'wrong',
    DATABASE_URL: 'file:/other.db',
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
  writeFileSync(join(f.data, 'platter.db'), 'existing');
  const adopted = f.run(['--build']);
  assert.equal(adopted.status, 0, adopted.output);
  assert.ok(read(f.env).startsWith(before));
  assert.match(read(f.env), /^PLATTER_STORAGE_ID=/m);
  assert.equal(read(join(f.data, 'platter.db')), 'existing');
  assert.doesNotMatch(adopted.log, /--user 0:0/);
});

test('a failed first start can be retried without switching the secret or data path', async (t) => {
  const f = await fixture(t);
  const failed = f.run(['--build'], { FAIL: 'startup' });
  assert.equal(failed.status, 1, failed.output);
  assert.equal(existsSync(join(f.data, 'platter.db')), false);
  const settings = read(f.env);
  assert.doesNotMatch(settings, /^PLATTER_STORAGE_ID=/m);
  const retry = f.run(['--build']);
  assert.equal(retry.status, 0, retry.output);
  assert.ok(read(f.env).startsWith(settings));
  assert.match(read(f.env), /^PLATTER_STORAGE_ID=/m);
  assert.doesNotMatch(retry.log, /--user 0:0/);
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
  writeFileSync(join(f.data, 'custom.db'), 'existing');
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
  assert.equal(read(join(f.data, 'custom.db')), 'existing');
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

test('broken storage and modpack workers fail before starting Compose or configuring an install', async (t) => {
  const f = await fixture(t);
  for (const FAIL of ['storage', 'modpacks']) {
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
  const config = (file) => {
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
  assert.deepEqual(
    manual.volumes.map((v) => [v.source, v.target, Boolean(v.bind?.create_host_path)]),
    [
      [f.data, f.data, false],
      [f.socket, '/var/run/docker.sock', false],
    ],
  );
});
