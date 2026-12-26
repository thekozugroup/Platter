// Fed to Node over stdin by smoke-deploy.sh inside the freshly installed panel.
// Only static phase names go to CI. Never print daemon responses or server logs.
import assert from 'node:assert/strict';
import { access, mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import Docker from 'dockerode';
import { filterLogs } from './dist/mcp/log-filter.js';
import { DockerDriver } from './dist/orchestration/docker.js';
import { serverBackupDir, serverDataDir } from './dist/lib/paths.js';
import {
  createServerArchive,
  finishServerArchive,
  removeServerStorage,
  restoreServerFiles,
  verifyServerArchive,
} from './dist/lib/storage.js';

const fixture = process.argv[2];
assert.match(fixture, /^[0-9a-f]{16}$/);
const serverId = 'srv_' + fixture;
const nodeId = 'nod_' + fixture;
const endpoint = '/var/run/docker.sock';
const root = serverDataDir(serverId);
const backupRoot = serverBackupDir(serverId);
const docker = new Docker({ socketPath: endpoint });
const driver = new DockerDriver({ endpoint, nodeId });
// If the local image is missing, fail before the driver's normal registry fallback.
driver.pullImage = async () => assert.fail();
setTimeout(() => process.exit(1), 90_000).unref();

// This process never listens on a port. The marker exercises both directions
// of the /data bind, including a synchronous save before clean shutdown.
const program = `
  const fs = require('node:fs');
  if (process.getuid() !== 1001 || process.cwd() !== '/app') process.exit(1);
  process.on('SIGTERM', () => {
    fs.appendFileSync('/data/world', '!');
    process.exit(0);
  });
  require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
    if (line !== 'A' && line !== 'B') process.exit(2);
    fs.appendFileSync('/data/world', line);
    process.stderr.write('saved ' + line + '\\n');
  });
  process.stdout.write(process.env.BUILD + ' ' + fs.readFileSync('/data/world', 'utf8') + '\\n');
`;
const spec = {
  serverId,
  name: 'Console smoke',
  image: 'platter:smoke-' + fixture,
  command: ['-e', program],
  env: { BUILD: 'first' },
  dataHostPath: root,
  dataPath: '/data',
  ports: [],
  interactive: true,
  labels: { 'sh.platter.smoke': fixture, 'platter.blueprint.key': 'satisfactory' },
  limits: { memoryMb: 128, swapMb: 0, cpuCores: 0.5, ioWeight: 500, pidsLimit: 64 },
};

async function expectLog(stream, content) {
  const signal = AbortSignal.timeout(10_000);
  for await (const line of driver.streamLogs(serverId, { signal })) {
    if (line.stream === stream && line.content === content) {
      const filtered = await filterLogs([{ content: '' }, line], '\\S', true, signal);
      assert.deepEqual(filtered, { indices: [1], scanned: 2, gaveUp: false });
      return;
    }
  }
  assert.fail();
}

async function expectHealth(expected) {
  const deadline = Date.now() + 15_000;
  do {
    const state = await driver.inspect(serverId);
    assert(state.running);
    if (state.satisfactoryHealth === expected) return;
    await sleep(200);
  } while (Date.now() < deadline);
  assert.fail('The synthetic health check did not change state');
}

async function start(id, message) {
  await driver.start(serverId);
  await expectLog('stdout', message);
  const state = await driver.inspect(serverId);
  assert.equal(state.id, id);
  assert(state.running);
  assert.equal(state.satisfactoryHealth, 'pending');
  await driver.assertDataMount(serverId);
}

async function stop(saved) {
  await driver.stop(serverId, { signal: 'SIGTERM', timeoutSeconds: 5 });
  assert.equal((await driver.inspect(serverId)).exitCode, 0);
  assert.equal(await readFile(root + '/world', 'utf8'), saved);
}

process.stdout.write('Checking the shared data mount and container limits\n');
// A cold probe can outlive the driver's short request timeout.
for (let attempt = 0; attempt < 6; attempt++) {
  const proof = await driver.dataMountStatus();
  if (!proof.skipped) break;
  await sleep(250);
}
await driver.assertDataMount();
await mkdir(root);
await writeFile(root + '/world', 'seed', { flag: 'wx' });
try {
  const first = await driver.create(spec);
  const info = await docker.getContainer(first).inspect();
  assert.equal(info.Config.WorkingDir, '/app');
  assert.equal(info.Config.Labels['platter.data.path'], '/data');
  assert.equal(info.HostConfig.Memory, 128 * 1024 * 1024);
  assert.equal(info.HostConfig.NanoCpus, 500_000_000);
  assert.equal(info.HostConfig.PidsLimit, 64);
  assert.equal(Object.keys(info.HostConfig.PortBindings ?? {}).length, 0);
  assert.deepEqual(await driver.listOrphans(), [{ serverId, containerId: first }]);
  assert.equal((await driver.inspect(serverId)).state, 'created');

  process.stdout.write('Checking console input, both log streams and graceful restart\n');
  await start(first, 'first seed');
  // Only the daemon can arbitrate a start racing a replacement. A refused
  // replace must leave this very process available and able to save.
  await assert.rejects(driver.recreate(spec), { code: 'invalid_state' });
  assert.equal((await driver.inspect(serverId)).id, first);
  process.stdout.write('Checking readiness against a changing Docker health probe\n');
  for (const line of ['A', 'B']) {
    await driver.writeStdin(serverId, line);
    await expectLog('stderr', 'saved ' + line);
    await expectHealth(line === 'A' ? 'ready' : 'pending');
  }
  // Docker continues reporting healthy for several failures. Platter
  // already saw the new nonzero result and stopped reporting readiness.
  const health = (await docker.getContainer(first).inspect()).State.Health;
  assert.equal(health.Status, 'healthy');
  assert.equal(health.Log.at(-1).ExitCode, 1);
  await stop('seedAB!');

  // Use the installed binaries, mounted storage and runtime UID. The
  // original container must see the restored tree when started again.
  process.stdout.write(
    'Checking backup publication, verification and restore on the live bind mount\n',
  );
  const id = 'bak_' + fixture;
  const archive = backupRoot + '/' + id + '.tar.gz';
  const maxBytes = 1024 * 1024;
  const staged = await createServerArchive({
    root,
    archive: archive + '.part',
    ignore: [],
    maxBytes,
  });
  const published = await finishServerArchive(backupRoot, id, staged.receipt, true);
  assert.equal(published.warning, undefined);
  const input = { root, archive, maxBytes, checksum: staged.checksum };
  const verified = await verifyServerArchive({ ...input, sizeBytes: staged.bytes });
  assert.equal(verified.bytes, 7);
  assert.equal(verified.entries, 1);
  await writeFile(root + '/world', 'changed after snapshot');
  const restored = await restoreServerFiles({ ...input, truncate: true });
  assert.equal(restored.warning, undefined);
  await start(first, 'first seedAB!');
  await stop('seedAB!!');
  assert.equal(await driver.diskUsage(serverId), 8);

  process.stdout.write('Checking recreation, changed environment and retained files\n');
  const next = await driver.recreate({ ...spec, env: { BUILD: 'second' } });
  assert.notEqual(next, first);
  await start(next, 'second seedAB!!');
  await driver.kill(serverId);
  assert.equal((await driver.inspect(serverId)).exitCode, 137);
} finally {
  await driver.remove(serverId, { removeVolume: true });
}
assert.equal((await driver.inspect(serverId)).exists, false);
assert.equal(await readFile(root + '/world', 'utf8'), 'seedAB!!');

process.stdout.write('Checking server and backup cleanup on the installed filesystem\n');
for (let attempt = 0; attempt < 2; attempt++) {
  await removeServerStorage(dirname(root), dirname(backupRoot), serverId);
  await assert.rejects(access(root), { code: 'ENOENT' });
  await assert.rejects(access(backupRoot), { code: 'ENOENT' });
}
