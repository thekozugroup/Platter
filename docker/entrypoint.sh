#!/bin/sh
# Bring the database up to date before the API starts.
#
# Running migrations here rather than from the app means a container that cannot migrate
# fails immediately and visibly, instead of starting up and throwing query errors later.
# It also keeps the app process free of a privilege it does not otherwise need.
set -eu

# The installer prepares a private identity with this same unprivileged image.
# Every subsequent restart must verify it *before* Prisma can create a database.
# Hand-managed Compose without an identity retains Prisma's usual first boot.
storage_guard() {
  node --no-warnings - "$1" <<'NODE'
const fs = require('node:fs');
const path = require('node:path');
const { randomBytes } = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { DATA_DIR: root, DATABASE_URL: url } = process.env;
const phase = process.argv[2];
const identityError = 'Storage identity mismatch. Check the original data mount and PLATTER_STORAGE_ID.';
function fail(reason = identityError) {
  console.error('platter: ' + reason + ' Restore the original files before starting.');
  process.exit(1);
}
function regular(file) {
  const info = fs.lstatSync(file, {throwIfNoEntry: false});
  if (info && (!info.isFile() || info.nlink !== 1)) fail();
  return info;
}
// The installer can be interrupted between preparing storage and saving .env.
// Only recover its private, unused placeholder pair, never a migrated database.
function unfinished(root, db) {
  const names = fs.readdirSync(root);
  if (!names.length || (names.length === 1 && names[0] === 'lost+found')) return '';
  const id = names.find(name => /^\.platter-store\.[0-9a-f]{12}$/.test(name));
  if (names.length !== 2 || !id || !names.includes('platter.db') || db !== path.join(root, 'platter.db')) fail();
  for (const file of [db, path.join(root, id)]) {
    const info = regular(file);
    if (!info || info.uid !== process.getuid() || (info.mode & 0o777) !== 0o600) fail();
    if (file === db && info.size !== 0) fail();
  }
  return id;
}
function guard() {
  if (!path.isAbsolute(root) || fs.realpathSync(root) !== root || !url.startsWith('file:' + root + '/')) fail();
  const db = url.slice(5);
  if (path.resolve(db) !== db || /[?#%]/.test(db) || fs.realpathSync(path.dirname(db)) !== path.dirname(db))
    fail('Choose an absolute SQLite file inside the data mount.');
  const relative = path.relative(root, db);
  const prior = phase === 'fresh' ? unfinished(root, db) : process.env.PLATTER_STORAGE_ID;
  const id = prior || '.platter-store.' + randomBytes(6).toString('hex');
  if (!/^\.platter-store\.[a-zA-Z0-9]{12}$/.test(id)) fail();
  const marker = path.join(root, id);
  const contents = state => JSON.stringify({ id, database: relative, state }) + '\n';
  let pending = false;
  if (prior) {
    const file = regular(marker);
    if (!file || file.size > 8192) fail();
    const text = fs.readFileSync(marker, 'utf8');
    pending = text === contents('pending');
    if (phase === 'fresh' && !pending) fail();
    if (!pending && text !== contents('active') && !(phase === 'legacy' && !text)) fail();
  } else if (phase === 'fresh') {
    // Bootstrap once, in an empty directory. Even pending starts require
    // the original placeholder. Never recreate a missing database on boot.
    fs.writeFileSync(db, '', {flag: 'wx', mode: 0o600});
    pending = true;
  } else if (phase !== 'legacy' || fs.readdirSync(root).some(name => name.startsWith('.platter-store.'))) fail();

  const info = regular(db);
  const requireDatabase = !pending || phase === 'seal';
  if (!info || (requireDatabase && !info.size)) fail('The existing database is missing or empty.');
  fs.accessSync(db, fs.constants.R_OK | fs.constants.W_OK);
  if (requireDatabase) {
    // A different, empty SQLite file can still have a valid header.
    const sqlite = new DatabaseSync(db, { readOnly: true });
    try { sqlite.prepare('SELECT 1 FROM "User" LIMIT 0').get(); }
    finally { sqlite.close(); }
  }
  if (!prior) {
    fs.writeFileSync(marker, contents(pending ? 'pending' : 'active'), {flag: 'wx', mode: 0o600, flush: true});
  } else if ((phase === 'seal' && pending) || (phase === 'legacy' && !regular(marker).size)) {
    const temp = marker + '.' + randomBytes(6).toString('hex');
    fs.writeFileSync(temp, contents('active'), {flag: 'wx', mode: 0o600, flush: true});
    fs.renameSync(temp, marker);
  }
  if (phase !== 'check' && phase !== 'seal') console.log(id);
}
try { guard(); }
catch { fail('Could not verify the original Platter database and storage marker.'); }
NODE
}

if [ "${1:-}" = --prepare-storage ]; then
  storage_guard "$2"
  exit
fi
if [ -n "${PLATTER_STORAGE_ID:-}" ]; then storage_guard check; fi

echo "platter: applying database migrations"
cd /app/apps/api

# Ask Node where the CLI is rather than hardcoding a path into node_modules. pnpm puts a
# workspace package's own dependency under `apps/api/node_modules`, not the root, so the
# old `../../node_modules/prisma/...` pointed at nothing in the built image and the
# container exited here — before it ever listened — on every boot.
PRISMA_CLI=$(node -e "process.stdout.write(require.resolve('prisma/build/index.js'))" 2>/dev/null || true)
if [ -z "$PRISMA_CLI" ]; then
  echo "platter: cannot find the prisma CLI; it must be a production dependency of @platter/api" >&2
  exit 1
fi

# `migrate deploy` applies committed migrations and never generates or resets. If the
# migrations directory has not been created yet (fresh checkout, dev image), fall back to
# `db push`, which brings an empty database up to the schema.
if [ -d prisma/migrations ] && [ -n "$(ls -A prisma/migrations 2>/dev/null)" ]; then
  node "$PRISMA_CLI" migrate deploy
elif [ -n "${PLATTER_STORAGE_ID:-}" ]; then
  echo "platter: missing migrations. Use an image with the committed migrations." >&2
  exit 1
else
  echo "platter: no migrations found, syncing schema directly"
  node "$PRISMA_CLI" db push --skip-generate
fi

if [ -n "${PLATTER_STORAGE_ID:-}" ]; then storage_guard seal; fi
cd /app

# Off by default, and deliberately not advertised in .env.example or compose: the
# production image cannot seed. Left in place so a development image built with tsx (or
# one that compiles the seed) can opt in, without the default deployment logging a
# "seeding"/"no runnable seed" pair on every single boot that means nothing to an
# operator. First-run setup in the web client is the real path to the first account.
if [ "${SEED_ON_START:-0}" = "1" ]; then
  echo "platter: seeding"
  # Seeding is a convenience, not a prerequisite: the API reports `needsSetup` while no
  # account exists and the web client shows first-run setup, so an instance that could not
  # seed is still perfectly usable. `prisma/seed.ts` is not compiled into dist (the api
  # tsconfig has rootDir src) and tsx is a devDependency the production image prunes, so
  # both branches below can legitimately be missing. Under `set -e` that killed the
  # container before it ever listened; warn and carry on instead.
  if [ -f apps/api/prisma/seed.js ]; then
    node apps/api/prisma/seed.js || echo "platter: seeding failed, continuing to first-run setup"
  elif node -e "require.resolve('tsx')" 2>/dev/null; then
    node --import tsx apps/api/prisma/seed.ts || echo "platter: seeding failed, continuing to first-run setup"
  else
    echo "platter: no runnable seed in this image, continuing to first-run setup"
  fi
fi

echo "platter: starting"
exec "$@"
