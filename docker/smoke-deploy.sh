#!/usr/bin/env bash
# CI only. The panel receives a Docker socket and controls the disposable runner.
set -euo pipefail
[[ ${RUNNER_ENVIRONMENT:-} == github-hosted && ${RUNNER_OS:-} == Linux ]] || exit 1
unset DEFAULT_NODE_DRIVER JWT_SECRET DATABASE_URL PLATTER_BIND PLATTER_DATA_DIR PLATTER_STORAGE_ID
umask 077
work=$(mktemp -d "${RUNNER_TEMP:?}/platter-ci-XXXXXXXX")
fixture=$(openssl rand -hex 8)
fixture_image="platter:smoke-$fixture"
export COMPOSE_PROJECT_NAME="platterci${GITHUB_RUN_ID:?}"
compose() (cd "$work" && docker compose --env-file .env -f docker-compose.yml "$@")

cleanup() {
  local status=$?
  set +e
  # Cover a failed seed, a driver assertion and an interrupted docker exec.
  local leftovers
  leftovers=$(docker ps -aq --filter "label=sh.platter.smoke=$fixture") || status=1
  if [[ -n "$leftovers" ]]; then
    while read -r id; do
      docker rm -fv "$id" >/dev/null 2>&1 || status=1
    done <<< "$leftovers"
  fi
  if docker image inspect "$fixture_image" >/dev/null 2>&1; then
    docker image rm "$fixture_image" >/dev/null 2>&1 || status=1
  fi
  if [[ -f "$work/docker-compose.yml" && -f "$work/.env" ]]; then
    compose down --volumes >/dev/null 2>&1 || status=1
  fi
  # Docker may have mapped the bind directory to a different host UID.
  if [[ -d "$work/data" && ! -w "$work/data" ]]; then
    docker run --rm --pull never --network none --cap-drop ALL --user 1001:1001 \
      --mount "type=bind,src=$work/data,dst=/data" --entrypoint find platter:local \
      /data -mindepth 1 -delete || status=1
  fi
  rm -rf -- "$work" || status=1
  docker image rm platter:local >/dev/null 2>&1 || status=1
  exit "$status"
}
docker image tag platter:ci platter:local
trap cleanup EXIT
trap 'echo "Docker smoke failed at line $LINENO" >&2' ERR
trap 'exit 1' INT TERM

# Keep credentials in memory. Never print the installer, application logs,
# .env, request bodies or responses, even on failure.
password=$(openssl rand -hex 24)
install_panel() {
  echo "Checking the $1 installation"
  sh ./install.sh --dir "$work" --yes --image platter:local --port 18080 \
    --public-host 127.0.0.1 >/dev/null 2>&1 || { echo 'Installer failed'; exit 1; }
  cid=$(compose ps -q platter)
  [[ -n "$cid" && $(docker port "$cid" 8080/tcp) == 127.0.0.1:18080 ]]
  [[ $(docker inspect -f '{{.Image}}' "$cid") == "$(docker image inspect -f '{{.Id}}' platter:ci)" ]]
  [[ $(docker exec "$cid" id -u) == 1001 && $(stat -c %a "$work/.env") == 600 ]]
  grep -q '^PLATTER_STORAGE_ID=\.platter-store\.' "$work/.env"
  docker logs "$cid" 2>&1 | grep -F "$2" >/dev/null

  echo 'Checking persisted storage and native workers'
  docker exec -i "$cid" node - "$1" "$work/data" <<'NODE'
const fs = require('node:fs');
const { execFileSync, spawnSync } = require('node:child_process');
const [phase, data] = process.argv.slice(2);
if (process.env.DATA_DIR !== data || !fs.statSync(data + '/platter.db').size) process.exit(1);
if (process.env.PLATTER_CONTAINER_NETWORK !== 'bridge') process.exit(1);
for (const ext of ['json', 'tar'])
  fs.accessSync('/app/target/release/platter-net.' + ext, fs.constants.R_OK);
const identity = process.env.PLATTER_STORAGE_ID;
if (!/^\.platter-store\.[a-zA-Z0-9]{12}$/.test(identity)) process.exit(1);
const marker = JSON.parse(fs.readFileSync(data + '/' + identity, 'utf8'));
if (marker.id !== identity || marker.database !== 'platter.db' || marker.state !== 'active') process.exit(1);
const { DatabaseSync } = require('node:sqlite');
const db = new DatabaseSync(data + '/platter.db', { readOnly: true });
const columns = db.prepare('PRAGMA table_info("Backup")').all().map(column => column.name);
db.close();
for (const name of ['modrinthProjectId', 'modrinthVersionId', 'lastRestoredAt'])
  if (!columns.includes(name)) process.exit(1);
const root = data + '/ci-storage';
if (phase === 'fresh') {
  fs.mkdirSync(root);
  fs.writeFileSync(root + '/marker', 'saved', { flag: 'wx' });
}
if (fs.readFileSync(root + '/marker', 'utf8') !== 'saved') process.exit(1);
// A release image must contain the recovery entrypoint and its dependencies.
// No mounted database path, credentials or interactive input are passed.
const offline = spawnSync(process.execPath, ['apps/api/dist/maintenance/recover-owner.js', 'password'], {
  input: '', env: {}, encoding: 'utf8', timeout: 10000, maxBuffer: 8192,
});
if (offline.status !== 1 || !offline.stderr.includes('private interactive terminal')) process.exit(1);
function worker(name, request) {
  const result = JSON.parse(execFileSync('/app/target/release/platter-' + name, {
    input: JSON.stringify(request),
  }));
  if (!result.ok) process.exit(1);
  return result.data;
}
// No outbound traffic. A loopback target must be refused before a socket opens.
const refused = worker('query', {
  host: '127.0.0.1', port: 25565, full: false, session: 0, timeoutMs: 1000, denyLoopback: true,
});
if (refused.kind !== 'unavailable' || refused.reason !== 'unreachable') process.exit(1);
const { findings } = worker('diagnostics', {
  game: 'minecraft-java', lines: ['Failed to load plugin', 'java.lang.OutOfMemoryError: Java heap space'],
});
if (findings.length !== 1 || findings[0].line !== 1 || findings[0].code !== 'jvm_out_of_memory') process.exit(1);
const usage = worker('storage', { op: 'usage', root });
const page = worker('modpacks', { op: 'search', response: { hits: [], total_hits: 0, offset: 0, limit: 1 } });
if (usage.bytes !== 5 || usage.entries !== 1 || page.hits.length !== 0) process.exit(1);
NODE

  echo 'Checking the UI, first-owner setup, readiness and Docker access'
  SMOKE_PASSWORD="$password" node --input-type=module - "$1" <<'NODE'
const fresh = process.argv[2] === 'fresh';
const base = 'http://127.0.0.1:18080';
const api = base + '/api/v1';
const credentials = { email: 'ci@platter.test', password: process.env.SMOKE_PASSWORD };
function check(ok, label) {
  if (!ok) throw Error('Smoke check failed: ' + label);
}
async function request(path, status = 200, body, token) {
  const result = await fetch(api + path, {
    method: body ? 'POST' : 'GET', redirect: 'error', signal: AbortSignal.timeout(15000),
    headers: {
      accept: status === 404 ? 'text/html' : 'application/json',
      ...(body && { 'content-type': 'application/json' }),
      ...(token && { authorization: 'Bearer ' + token }),
    },
    body: body && JSON.stringify(body),
  });
  check(result.status === status, path + ' HTTP ' + result.status);
  return result.json().catch(() => { throw Error(path + ' expected JSON'); });
}
const ready = await request('/system/ready');
check(ready.ok && ready.checks.database.ok && ready.checks.nodes.ok, 'database and storage');
const info = await request('/system/info');
check(info.needsSetup === fresh && !info.features.registrationEnabled, 'first-run state');
check(info.counts.nodes === 1 && info.counts.servers === 0, 'one node, no games');
for (const path of ['/', '/servers/srv_x/console']) {
  const shell = await fetch(base + path, { headers: { accept: 'text/html' }, redirect: 'error', signal: AbortSignal.timeout(15000) });
  check(shell.ok && (await shell.text()).includes('<div id="root">'), path);
}
const missing = await request('/nope', 404);
check(missing.error.code === 'not_found', 'JSON API errors');
if (fresh) {
  const owner = await request('/auth/register', 201, { ...credentials, username: 'ci-owner', displayName: 'CI' });
  check(owner.user.role === 'owner', 'first user is owner');
  await request('/auth/register', 403, { ...credentials, username: 'second', displayName: 'CI' });
}
const login = await request('/auth/login', 200, credentials);
check(login.user.role === 'owner', 'owner login');
const nodes = await request('/nodes', 200, null, login.accessToken);
check(nodes.data.length === 1 && nodes.data[0].driver === 'docker', 'real Docker driver');
const probe = await request('/nodes/' + nodes.data[0].id + '/test', 200, {}, login.accessToken);
check(probe.reachable && probe.driverVersion, 'node health');
NODE
}

install_panel fresh 'migration(s) have been applied'

# Reuse only the local panel image. Match the pinned Satisfactory image's
# probe command, with a tiny marker test in place of game or network access.
echo 'Checking a disposable console process through the real Docker driver'
mkdir -m 755 "$work/steam"
printf '%s\n' '[[ $(< /data/world) == seedA ]]' >"$work/steam/healthcheck.sh"
chmod 644 "$work/steam/healthcheck.sh"
seed=$(docker create --pull=never --network none --entrypoint node \
  --health-cmd 'bash /home/steam/healthcheck.sh' --health-interval 1s --health-retries 40 \
  --label "sh.platter.smoke=$fixture" platter:ci --version)
docker cp "$work/steam" "$seed:/home/"
docker commit --pause=false "$seed" "$fixture_image" >/dev/null
docker rm -v "$seed" >/dev/null
timeout -k 5s 100s docker exec -i -w /app/apps/api "$cid" node --input-type=module - "$fixture" \
  <docker/smoke-driver.mjs 2>/dev/null

settings=$(sha256sum "$work/.env")
echo 'Checking graceful shutdown and replacement'
started=$SECONDS
docker stop --time 15 "$cid" >/dev/null
[[ $((SECONDS - started)) -lt 8 && $(docker inspect -f '{{.State.ExitCode}}' "$cid") == 0 ]]
compose down --volumes
previous=$cid
install_panel upgrade 'No pending migrations to apply'
[[ "$cid" != "$previous" && $(sha256sum "$work/.env") == "$settings" ]]
echo 'Docker deployment smoke passed'
