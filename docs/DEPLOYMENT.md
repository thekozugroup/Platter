# Deploying Platter

This guide uses one Linux host, a local Docker daemon, one Platter container and a
directory on the host for SQLite, server files and backups. Each game runs in its own
container. Run one Platter API process per installation. Its locks and job scheduler
live in that process.

> [!WARNING]
> Access to a rootful Docker socket grants control of the host. Keep the panel on
> loopback or a private network, claim the first account yourself and read the
> [security guide](SECURITY.md) before exposing it. Give players the game port only.

- [Install from a checkout](#install-from-a-checkout)
- [Manage Compose yourself](#install-with-docker-compose)
- [Run from source](#install-on-bare-node)
- [Environment variables](#environment-variables)
- [Find your files](#what-lives-in-the-data-directory)
- [Back up and recover the installation](#backing-up-platter-itself)
- [Upgrade](#upgrades-and-migrations)
- [Reverse proxy and TLS](#reverse-proxy-and-tls)
- [Docker resource limits](#check-docker-resource-limits)
- [Game ports](#ports-forwarding-and-the-reachability-probe)
- [Bedrock networking](#set-up-bedrock-networking)
- [Troubleshooting](#troubleshooting)

## Install from a checkout

Use a host with Git, recent Docker Engine including BuildKit, Docker Compose v2 and
OpenSSL. Verify `docker info` and `docker compose version` work for the account
running the installer. Reserve space for your games, backups and a second copy of
the largest world you plan to restore. The default installation directory must be
writable by this account. Choose a directory outside `/root` and `/app`.

```sh
git clone https://github.com/thekozugroup/Platter.git
cd Platter
sh ./install.sh --build --yes
```

The build compiles Rust workers, the API and the dashboard. It needs network access
to package registries. The installer writes `platter/.env` and
`platter/docker-compose.yml` and keeps persistent state in `platter/data/`. The
image tag is `platter:local`. The first launch can take a few minutes.

Open [127.0.0.1:8080](http://127.0.0.1:8080) on the host and create your owner
account. For a remote host, forward the panel to your laptop first.

```sh
ssh -L 8080:127.0.0.1:8080 your-user@your-server
```

Use `sh ./install.sh --help` for the complete flag list. To choose a separate
directory and game address on a fresh install, run the following from the checkout
in place of the default install command.

```sh
sh ./install.sh --build --yes --dir /srv/platter --public-host games.example.com
```

`--bind` and `--port` control access to the **panel**. `--public-host` sets the
address advertised to **players** on the initial node. Forward the allocated game
ports separately. For an existing node, edit its saved host and port range in the
panel. Keep registration closed unless you intend to allow new accounts.

### Install a published image

For a published release, use the two commands in that release's **Fresh
installation** section. Each new release pairs `install.sh` from the verified
commit with the tested image by its `sha256` digest. Keep them together when
installing an older release or a prerelease. A digest stays fixed when a tag
moves. The script still needs Docker and access to the host's data directory.

### Check the installation

From the directory containing the **generated** Compose file, run the following.
Replace the port if you changed it.

```sh
docker compose ps
docker compose logs --tail 80 platter
curl -fsS http://127.0.0.1:8080/api/v1/system/ready
docker compose exec -T platter sh -c 'printf "%s\n" "$DATA_DIR" "$BACKUP_DIR"'
```

Wait for `"ok":true`. A slow Docker daemon can still be checking the data mount
when the API begins answering requests. A failed or pending check keeps the node
out of service until it succeeds. If a game sees a different world, stop and
verify the mounts before editing files, updating a pack or making further backups.

### How the installer identifies your data

The installer records `PLATTER_STORAGE_ID` in `.env` and a matching hidden
`.platter-store.*` file in the data directory. On every managed startup,
including after a host reboot, the container checks that marker and the database
**before** running migrations. A custom `DATABASE_URL` must be a plain, absolute
`file:` path inside the same data directory. Avoid symlinks, URL escapes,
query strings and fragments. Manual Compose installations without a storage ID
retain their own initialization procedure.

Use an empty data directory on first install. If preparation stops before
writing `.env`, running the same command again can resume an untouched private
marker and an empty database. If verification fails, stop and check the mount,
the original `.env` and the database together. Restore the whole set from a
consistent copy if necessary. Creating a new marker or an empty database can
hide the installation you meant to recover.

## Install with Docker Compose

For manual control, work from a clean checkout and use the repository's
[Compose file](../docker-compose.yml). Keep this workflow separate from the
installer-managed directory above. Start with [.env.example](../.env.example) and
save a private `.env` next to the Compose file. Avoid overwriting an existing one.

| Setting                 | Value to supply                                                                                         |
| ----------------------- | ------------------------------------------------------------------------------------------------------- |
| `JWT_SECRET`            | A new secret from `openssl rand -hex 48`. Keep it across upgrades.                                      |
| `PLATTER_DATA_DIR`      | An existing, absolute host directory writable by container UID 1001. Use a dedicated directory.         |
| `PLATTER_DOCKER_SOCKET` | Local Unix socket for the same daemon that runs Compose. Defaults to `/var/run/docker.sock`.            |
| `DOCKER_GID`            | Numeric socket group as seen inside the panel container. See the check below.                           |
| `PLATTER_IMAGE`         | `platter:local` for a checkout build, or the exact image reference you have provisioned on this daemon. |

The Compose file mounts the data directory at **the same absolute path** on both
sides. The Docker daemon resolves game bind mounts on the host. A named volume
mounted only into the panel can leave games reading an entirely different
directory. Rootless Docker may map container UID 1001 to a different host UID.
Check that mapping before changing permissions on existing data.

To find `DOCKER_GID` for a checkout build, set `SOCKET` to the host socket
path for the daemon you are using. The following read-only check prints the
group from inside the container. Copy the number to `.env`. The installer
runs this check for you on a fresh install.

```sh
docker build -t platter:local .
SOCKET=/var/run/docker.sock
docker run --rm --pull never --network none --read-only --cap-drop ALL \
  --security-opt no-new-privileges --user 1001:1001 --entrypoint /usr/bin/stat \
  --mount "type=bind,source=$SOCKET,target=/var/run/docker.sock,readonly" \
  platter:local -Lc %g /var/run/docker.sock
```

After filling in all the settings, validate the configuration and start the panel.

```sh
chmod 600 .env
docker compose config --quiet
docker compose up -d --build
```

Follow [the same checks](#check-the-installation) and claim the owner account before
publishing the panel. An image with a verified tag or digest can instead be pulled
and started with `docker compose up -d --no-build`. Verify availability of the
specific image before relying on it.

## Install on bare Node

Use the [development setup](../CONTRIBUTING.md) for local work. Production
deployments are simplest with the packaged image. If you run Node directly, keep the
complete built checkout with the generated Prisma client, the web build and
four binaries under `target/release` — `platter-diagnostics`, `platter-modpacks`,
`platter-query` and `platter-storage`.
Run the API under its own unprivileged account. This guide assumes Linux or macOS
for the native storage worker.

Set `NODE_ENV=production`, a durable `JWT_SECRET`, an absolute `WEB_ROOT` pointing to
`apps/web/dist`, an absolute `DATA_DIR` and `BACKUP_DIR`, and a SQLite URL such as
`file:/srv/platter/data/platter.db`. Export the environment for both Prisma and the
API. The service account must have access to the data directory and Docker socket.
Set `DEFAULT_NODE_DRIVER=docker` and `PLATTER_IMAGE` to a Platter image available on
the **same daemon** for the storage check. Use the same paths on the daemon host.
Keep `HOST=127.0.0.1` when using a local reverse proxy.

```sh
pnpm install --frozen-lockfile
pnpm db:generate
pnpm build
pnpm --filter @platter/api exec prisma migrate deploy
node apps/api/dist/main.js
```

Use a process supervisor with a private environment file and an adequate shutdown
grace period. Finish backup and restore jobs before restarting the process.

## Environment variables

The repository's [.env.example](../.env.example) lists Compose inputs. The table
below covers the API's environment. Compose passes only the keys in its
`environment` block. To supply an optional API variable, add it under
`services.platter.environment` using a Compose override file and recreate the service.
Keep credentials out of version control. The API loads `.env` from its working
directory. An exported environment variable takes precedence.

### Core

| Variable       | Default                  | What it does, and what happens when it is wrong                                                                                                                                                                                                                                                                                     |
| -------------- | ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `JWT_SECRET`   | —                        | Signs access tokens. **Required in production**: shorter than 32 characters and the process refuses to start with `JWT_SECRET must be set to at least 32 characters in production`. In development a random value is generated at startup. Rotation invalidates old signed tokens. A current refresh cookie can still renew access. |
| `NODE_ENV`     | `development`            | `production` enables HSTS, marks the refresh cookie `Secure`, and turns the missing-`JWT_SECRET` warning into a fatal error. Anything other than `development`/`test`/`production` fails validation.                                                                                                                                |
| `PORT`         | `8080`                   | Listen port. Non-numeric fails validation (`expected number, received NaN`).                                                                                                                                                                                                                                                        |
| `HOST`         | `0.0.0.0`                | Listen address. Set `127.0.0.1` when a reverse proxy on the same box is the only client.                                                                                                                                                                                                                                            |
| `DATABASE_URL` | `file:./data/platter.db` | SQLite. Prefer an absolute `file:/...` path. The Prisma schema and migrations here target SQLite.                                                                                                                                                                                                                                   |
| `DATA_DIR`     | `./data`                 | Root of everything on disk. Resolved to an absolute path once, at boot; nothing in the app ever resolves against the current directory afterwards.                                                                                                                                                                                  |
| `BACKUP_DIR`   | `./data/backups`         | Where backup archives are written. Can be a different filesystem — that is the point of it being separate.                                                                                                                                                                                                                          |
| `LOG_LEVEL`    | `info`                   | `fatal`/`error`/`warn`/`info`/`debug`/`trace`/`silent`. Anything else fails validation.                                                                                                                                                                                                                                             |

### Networking and addressing

| Variable           | Default     | What it does, and what happens when it is wrong                                                                                                                                                                              |
| ------------------ | ----------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PUBLIC_HOST`      | `127.0.0.1` | Default game host. Check that players can reach it. Paired Bedrock servers use their own advertised IP. **Only read when the first node is created** — see the note below.                                                   |
| `PORT_RANGE_START` | `25000`     | First host port Platter may allocate. Same caveat: first-node only.                                                                                                                                                          |
| `PORT_RANGE_END`   | `25999`     | Last one. `PORT_RANGE_END` below `PORT_RANGE_START` fails validation with `PORT_RANGE_END must be at or above PORT_RANGE_START`. Too small a range and server creation eventually fails with no free port.                   |
| `TRUST_PROXY`      | `false`     | `true`, a hop count (`1`), or a comma-separated subnet list. Controls whether `X-Forwarded-For` is believed. Leave it off unless a proxy you control actually sets it — see [Reverse proxy and TLS](#reverse-proxy-and-tls). |
| `CORS_ORIGINS`     | _(empty)_   | Comma-separated allowlist. Empty means **same-origin only**, which is the normal deployment. There is deliberately no wildcard: reflecting arbitrary origins with credentials enabled would be a session-theft hole.         |
| `RATE_LIMIT_MAX`   | `300`       | Requests per minute per source address, globally. Auth routes have their own much tighter budgets (10/min for login, 5/min for anything minting a credential) and are not affected by this.                                  |

> **`PUBLIC_HOST` and the port range are first-boot only.** `ensureDefaultNode()` creates the
> `Local` node from these three values the first time Platter starts against an empty database,
> and never reconciles them afterwards. Changing them later in `.env` has no effect on an
> existing install. Change the node instead — in the admin area under Nodes, or:
>
> ```bash
> NODE=$(curl -s localhost:8080/api/v1/nodes \
>   -H "authorization: Bearer $ACCESS_TOKEN" | jq -r '.data[0].id')
>
> curl -s -X PATCH "localhost:8080/api/v1/nodes/$NODE" \
>   -H "authorization: Bearer $ACCESS_TOKEN" -H 'content-type: application/json' \
>   -d '{"publicHost":"play.example.com","portRangeStart":25000,"portRangeEnd":25999}'
> ```
>
> Existing allocations keep the ports they already hold; the range only governs new ones.

### Docker access

| Variable               | Default                | What it does, and what happens when it is wrong                                                                                                                                                                                          |
| ---------------------- | ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `DOCKER_SOCKET`        | `/var/run/docker.sock` | Endpoint for the default node. Accepts a bare path, `unix:///path`, or `tcp://host:2375` — the last of which is how you point Platter at a [socket proxy](SECURITY.md#socket-proxy). Also first-boot only, for the same reason as above. |
| `DEFAULT_NODE_DRIVER`  | `docker`               | `docker` or `mock`. `mock` is a complete in-memory stand-in used by the entire test suite; it starts nothing real. Do not set it in production — you will get a panel full of servers that do not exist.                                 |
| `DOCKER_GID`           | required by Compose    | Socket group visible to the panel. Use the [container check](#install-with-docker-compose) for rootless or remapped daemons.                                                                                                             |
| `PLATTER_CS2_IMAGE_ID` | empty                  | Optional full local Docker image ID for [Counter-Strike 2](#counter-strike-2-with-a-dedicated-panel-user).                                                                                                                               |
| `PLATTER_IMAGE`        | image in use           | Local Platter image to run for storage verification.                                                                                                                                                                                     |

### Optional integrations

| Variable               | Default                       | Notes                                                                                                                                                                                                                                                      |
| ---------------------- | ----------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `CURSEFORGE_API_KEY`   | —                             | Without it, CurseForge search reports itself as errored in the `sources` array while Modrinth results still return. Modrinth needs no key.                                                                                                                 |
| `MODRINTH_BASE_URL`    | `https://api.modrinth.com/v2` | Point at a mirror or caching proxy. Useful on an install with no egress to `api.modrinth.com`.                                                                                                                                                             |
| `PLATTER_CONTACT`      | —                             | Appended to the Modrinth `User-Agent`. Modrinth asks busy clients for a contact address; setting it gets you a warning instead of a block.                                                                                                                 |
| `METRICS_ENABLED`      | `true`                        | `false` unregisters the HTTP instrumentation hook, so per-request timings and counts stop being collected. The `/system/metrics` endpoint still answers, with the process-level defaults (heap, event-loop lag, file descriptors) and any non-HTTP gauges. |
| `REGISTRATION_ENABLED` | `false`                       | Open registration on a panel that manages root-equivalent infrastructure. Leave it off; invite users from the admin area. The _first_ account can always be created regardless, because an install with no accounts has nobody to invite you.              |

### Behind an egress proxy

| Variable      | Default | Notes                                                            |
| ------------- | ------- | ---------------------------------------------------------------- |
| `HTTPS_PROXY` | —       | Proxy for outbound HTTPS. Lowercase `https_proxy` works too.     |
| `HTTP_PROXY`  | —       | Proxy for outbound HTTP.                                         |
| `NO_PROXY`    | —       | Comma-separated hosts to reach directly. Conventional semantics. |

Set these if your network requires a proxy for outbound traffic, and Platter will route mod
registry and update-check requests through it.

This needs saying because it is not the default it looks like: **Node's `fetch` ignores these
variables**, unlike curl, git and npm. An application has to opt in, and Platter does — at
startup in both the API and the `platter mcp` stdio server, which are separate processes. If
you have configured a proxy system-wide and expected it to be picked up automatically, that is
the reason it would not have been.

The symptom when this is wrong is specific and quiet: the panel works perfectly, servers start
and stop, and only mod search fails — with `service_unavailable` and nothing in the log naming
the proxy. Check the startup line `routing outbound HTTP through the configured proxy`; if it
is absent, Platter did not see a proxy variable.

Credentials in a proxy URL are redacted before that line is logged.

### Modrinth file comparison

Allow the panel to reach `api.modrinth.com` and `cdn.modrinth.com` over HTTPS.
[Compare pack files](MODRINTH.md#compare-pack-files) can transfer up to
512 MiB per request. The Rust worker uses one temporary archive at a time on
`DATA_DIR`. Leave up to 256 MiB free per comparison in addition to the space
for servers, backups and restores. Each API process allows two comparisons,
one per server. The route allows four requests per minute.

The request can last up to three minutes. Set the reverse proxy's response
timeout above that if operators need to compare large releases. A shorter
timeout can cancel the comparison. The game image downloads the selected
pack separately at startup.

### Tokens and sessions

| Variable            | Default | Notes                                                                                                                                         |
| ------------------- | ------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `ACCESS_TOKEN_TTL`  | `15m`   | Duration string (`900s`, `15m`, `24h`, `30d`, `2w`) or bare seconds. `15minutes` fails validation with `Use a duration like 15m, 24h or 30d`. |
| `REFRESH_TOKEN_TTL` | `30d`   | Same format. Sets the refresh cookie's `Max-Age` and the session row's expiry.                                                                |

Keep all browser tabs on one HTTPS origin so they can coordinate renewal.
After upgrading, reload the panel in old tabs. If two clients present the
same refresh cookie, Platter closes that sign-in. Sign in again to open a
new one. [How sessions work](SECURITY.md#sessions) covers password changes,
other devices and API keys.

### Startup and seeding

These four are not read by `config.ts`, and none of them is needed for an ordinary deployment.

| Variable        | Default                   | Notes                                                                                                                                                                                                                                                                                                                                            |
| --------------- | ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `SEED_ON_START` | `0`                       | Read by [`docker/entrypoint.sh`](../docker/entrypoint.sh). Off by default because the production image cannot seed — `prisma/seed.ts` is not compiled into `dist` and `tsx` is pruned — so leaving it on would log a "seeding / no runnable seed" pair on every boot that means nothing. Set `1` only on a development image that carries `tsx`. |
| `SEED_EMAIL`    | `owner@platter.local`     | Read by the seed script. Only used when no owner exists at all: re-seeding with a different address does **not** mint a second owner.                                                                                                                                                                                                            |
| `SEED_PASSWORD` | _(generated)_             | Validated against the same rule the API enforces (12 characters minimum), so a seeded account can never be weaker than one created through the UI. An unacceptable value fails the seed loudly rather than silently weakening the account. Unset means a 24-character password is generated and printed once.                                    |
| `WEB_ROOT`      | `/app/web` _(image only)_ | Where the built SPA lives in the image.                                                                                                                                                                                                                                                                                                          |

---

## What lives in the data directory

The checkout installer and Compose use the same absolute `PLATTER_DATA_DIR` on
the host and inside Platter. Keep hidden files when copying or moving this tree.

```
$PLATTER_DATA_DIR/
├── platter.db          SQLite: users, servers, sessions, API keys, audit log, settings,
│                       allocations, schedules, backups, mod proposals
├── metrics.db          A separate SQLite file (node:sqlite) holding the time series.
│                       Deliberately not in platter.db — see below.
├── servers/
│   └── srv_01J2…/      One directory per server. This is the game's data volume: worlds,
│                       saves, server.properties, mods/, plugins/, and .platter/mods.json
└── backups/
    └── srv_01J2…/
        └── bak_01J3….tar.gz
```

**Why metrics are a second database.** CPU, memory, disk, network, player-count and TPS samples
are written continuously and expire on a timer. Mixing rows that are meant to be deleted every
few minutes with rows that must never be lost makes both harder to reason about and puts write
pressure on the file holding your audit log. The retention ladder is fixed in
`services/timeseries.ts`: full-resolution samples for 3 hours, rolled into 1-minute buckets kept
for 48 hours, rolled into 5-minute buckets kept for 14 days, then deleted. Total footprint stays
in the low tens of megabytes even with a few dozen servers.

The panel can recreate `metrics.db`. Losing it removes your chart history.

---

## Running schedules

Open **Schedules** on a server and choose an action and time zone. Check
the next run in your local time, especially around a daylight saving change.
**Run now** leaves the next scheduled time alone. The API returns `202`
after recording the run. Use **Refresh** to check a run started from another
browser. A backup stays in progress until the job finishes. After a start or
restart, check the console to see when the game accepts players. A successful
command means Platter sent it. Check the game for its effect.

A schedule skips occurrences that fall during its previous run or while the
panel was down. Leave time between backups and power actions on the same
server. An overlapping manual request can return `409`. Refresh and check
the active job before retrying. Independent console schedules can still run.

After a restart, Platter checks whether the automatic backup for an
interrupted run recorded a failure or a completed archive with a checksum.
Use **Verify** in Backups to check the archive itself.

**Outcome unknown** means Platter lost the result and the action may have
taken effect. Check the server status, console or backup history. Platter
never replays the interrupted occurrence. An enabled schedule still runs
at future scheduled times. **Run now** asks for confirmation before
repeating an uncertain action. Cancel is selected by default.

When several people manage a server, the panel checks that the action,
command and timing still match what you saw before running, editing,
pausing or deleting a schedule. Refresh after a conflict and review the
new settings. API clients can send the schedule's `revision` in the
`X-Platter-Schedule-Revision` header on PATCH, DELETE and POST to `/run`.
Ordinary run history and the next run time leave the revision unchanged.

For `lastRunStatus: "unknown"`, first check the effects of that occurrence.
Fetch the schedule again and, if you choose to repeat it, send its revision
header and a JSON body containing `confirmUnknownAt` equal to its exact
`lastRunAt`. An older record with no timestamp needs an explicit
`{"confirmUnknownAt":null}`. A missing or outdated confirmation can return
`409`. A normal run still accepts a bodyless POST. Only schedule writers
receive the revision. Reading command text also requires `console.write`.

### Automatic backup retention

Each server keeps its 10 newest unlocked, completed automatic backups. Failed
automatic attempts have their own 10-record history, so a failed job cannot
rotate out a good copy. Lock a copy to keep it longer. Manual backups,
including copies taken before a pack update, stay until you delete them.

All records count toward the 50-backup limit per server. At the limit, a
scheduled job can replace an unlocked failed automatic record. If there is
no such record, free a slot before the next run. Download and verify copies
you need before deleting them.

---

## Check backup storage

After a restart or an interrupted backup, open **Backups** and select
**Check storage**. It works even when the list is empty. The check compares
file names, types and sizes to the panel's records without opening archives or
changing files. Older records can lack a size. Use **Verify archive** from
a completed backup's menu to check its contents.

| Finding                                              | What to do                                                                                          |
| ---------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| Missing archive or different size                    | Check the backup volume and its mount. Find a known good copy before attempting a restore.          |
| Unfinished archive (`.part`)                         | Confirm no worker is still writing it. Preserve the file while you investigate the interrupted job. |
| Archive for a failed backup or a file with no record | Save a separate copy. The panel cannot vouch for the file or restore it by name.                    |
| Entry Platter cannot open safely                     | Inspect the path, ownership, links and mounts on the host.                                          |
| Incomplete check                                     | Retry after active jobs finish. On a large directory, inspect the remaining files on the host.      |

Host operators can find these files under the server ID in the backup
directory. The check only recognises Platter archive names. It cannot tell
when a same-size file has been replaced or whether a game will load a world.
Starting a backup, deletion or restore takes priority over an active check.

---

## Backing up Platter itself

**Server backups** cover the game files selected for that backup. Platter stores
the checksum and, where available, the configured Modrinth IDs in the panel
database. Restoring an archive does not change the server's settings. Review
the [pack recovery steps](MODRINTH.md#recover-from-a-broken-update) before
starting an older world. A live backup can capture a world mid-save. Stop the
game first when you need a consistent copy.

**Installation backups** also include accounts, permissions, schedules, allocations,
secrets, pack settings and the backup catalog. Keep a complete copy on a
separate, access-controlled disk or host. Treat both kinds of backup as private.
The database and server properties can contain credentials.

### Take a consistent copy

1. Finish in-flight installs, updates, backups and restores. Disable or pause schedules
   that could restart a game. Stop each game in the panel and confirm it is offline.
   Stopping the panel alone leaves game containers running.
2. In the directory that owns your Compose configuration, inspect the mounted paths.
   Confirm the actual source for `DATA_DIR` and that the database and backup directories
   are inside it. If you use custom locations, include each one in the copy.
3. Stop the panel. Copy the complete directory, including hidden files, any storage
   marker, SQLite sidecars, `servers/`, `backups/` and `metrics.db`. Preserve ownership,
   permissions and timestamps. Also copy the private `.env`, Compose files and any
   additional configuration or certificates stored elsewhere.
4. Verify the copy and keep the checksums with it. Restart the panel, check readiness,
   and start the intended games. Restore the previous schedule settings.

This example assumes Linux, an installer-managed layout, a pre-mounted backup disk
at `/mnt/backup` and an account able to read every file. Run one block at a time.
The first block prints paths so you can confirm the source before stopping anything.

```sh
DATA=$(docker compose exec -T platter printenv DATA_DIR)
printf 'Container data directory: %s\n' "$DATA"
docker inspect --format '{{range .Mounts}}{{println .Type .Source .Destination}}{{end}}' "$(docker compose ps -q platter)"
```

Verify the host source matches `$DATA`. Continue only if the backup disk is outside
that tree and all games are stopped. The subshell exits on errors. If a copy fails
after shutdown, check the failure before bringing the panel back up.

```sh
(
  set -eu
  test -n "$DATA" && test "$DATA" != / && test -s "$DATA/platter.db" || exit 1
  mountpoint -q /mnt/backup
  umask 077
  snapshot=$(mktemp -d /mnt/backup/platter.XXXXXXXX)
  printf 'Saving to %s\n' "$snapshot"
  docker compose stop platter
  tar -C "$DATA" -cpf "$snapshot/data.tar" .
  cp .env docker-compose.yml "$snapshot/"
  cd "$snapshot"
  sha256sum data.tar .env docker-compose.yml > SHA256SUMS
  sha256sum -c SHA256SUMS
  tar -tf data.tar >/dev/null
)
```

```sh
docker compose start platter
docker compose ps
```

Use a trusted channel to retain a copy of the checksums independently. A checksum
next to a damaged archive can detect accidental corruption. It cannot establish who
made that archive.

### Restore into a separate directory

1. Use a trusted backup. Check the saved hashes and list the archive before
   extracting it. Prepare a clean, isolated host or keep the current deployment
   stopped. Do not run two control planes against the same games.
2. Extract into a **new empty directory** on the target filesystem. Keep the old
   directory untouched. Preserve the container's ability to read and write the
   restored files, accounting for any differences in UID mapping on the target.
3. Check that the database is readable and the expected server directories are present.
   For SQLite, use `sqlite3 /path/to/restored/platter.db 'PRAGMA integrity_check;'`
   on the staged copy. The expected result is `ok`. Restore the matching configuration
   and signing secret. Set `PLATTER_DATA_DIR` to the recovered absolute path. Review
   `DATABASE_URL`, socket and group settings, and other absolute paths.
4. Start the same Platter version that wrote the backup. Check logs, readiness,
   accounts and the recorded server bindings. Verify any auto-start and schedule
   settings before connecting the target to players. Keep the previous directory
   until you have verified the worlds in game. If a stopped container still points to
   a previous bind mount, resolve the binding before starting it.

### Check a server backup

In **Backups**, open **More actions** on a completed archive and select
**Verify archive**. This reads the full archive. It can take a while on a
large world. You can cancel the check or leave the page. The game keeps
running and Platter leaves the files alone.

A successful check shows the time, number of entries and expanded size on
the current page. It checks the saved SHA-256, recorded size when available,
archive structure and the server's current disk limit. Free space, conflicts
during a merge and the game's ability to load the world still need separate
checks. Test a restore on an isolated copy before relying on it.

For an API check, send an empty object to
`POST /api/v1/servers/:serverId/backups/:id/verify` with `backups.read`
on that server. The response includes `verifiedAt`, `entries` and expanded
`bytes`. Platter allows one active check per server. Requests to this route
are limited to six per minute.

A server-level restore repeats the checks before stopping a running game.
It stages the replacement next to the live world, verifies the archive again
and swaps directories only after validation. The default merges unrelated
files from the current world. Select full replacement only when you want to discard
files absent from the backup. Ensure enough free space for staging and keep a copy
of the existing world. The server stays stopped for inspection.

If a server's folder is missing, check the mount first. Once you know
the files are lost and the correct `servers/` directory is mounted, you
can restore into the missing location. Platter verifies and stages the
backup before creating the live directory. If a folder appears there
while recovery is running, Platter stops and leaves that folder in place.
The replacement directory belongs to the panel user and starts with
owner-only permissions. Check that the game runs under the expected UID.

### Verify a downloaded backup

1. In **Backups**, open **Download details** for the archive. Keep the
   recorded byte count and SHA-256 when available.
2. Choose **More actions → Download the archive**. With a saved SHA-256,
   Platter reads the compressed file before starting the transfer. For a
   large world this can take several minutes. Use **Cancel preparation**
   to stop the check. Once the browser takes over, track or cancel the
   transfer in its downloads list.
3. Compare the saved file's size and SHA-256 with the record, even when
   the browser reports success. **Verify archive** checks the server's
   copy. You can check the downloaded copy with these commands, replacing
   `world.tar.gz` with the name of your file.

   | System             | Size in bytes                                   | SHA-256                                                             |
   | ------------------ | ----------------------------------------------- | ------------------------------------------------------------------- |
   | Linux              | `wc -c < "world.tar.gz"`                        | `sha256sum "world.tar.gz"`                                          |
   | macOS              | `wc -c < "world.tar.gz"`                        | `shasum -a 256 "world.tar.gz"`                                      |
   | Windows PowerShell | `(Get-Item -LiteralPath "world.tar.gz").Length` | `(Get-FileHash -Algorithm SHA256 -LiteralPath "world.tar.gz").Hash` |

A difference in letter case is fine. If any digit differs or the size is
wrong, discard the partial copy and verify the server's archive before
retrying. An older archive without a checksum can still be downloaded.
Keep the original until you have checked your copy independently. A
malformed recorded checksum blocks the download.

### If server deletion stops partway through

Deleting a server removes its files and **all its panel backups**, including
locked copies. Keep an independent copy of any world you need. Wait for
backup and restore jobs to finish before deleting.

If a server remains in `deleting`, check the API error and logs. Verify both
storage roots, file permissions and nested mounts before retrying. On Linux
the worker needs `openat2` with `RESOLVE_NO_XDEV` or mount IDs from `statx`.
A policy blocking both prevents the worker from checking mount boundaries.
Review the policy on the host. Avoid mounting other filesystems inside game
or backup directories.

A failed deletion can already have removed files. The panel keeps the server
record and allocated ports so you can fix the cause and retry deletion.
Recovery of lost files requires a separate copy.

## Upgrades and migrations

If you run Terraria, [check where Docker stores the worlds](#recover-existing-terraria-worlds)
before you replace a container or rely on a backup.

Back up the complete installation first. Keep the previous image or the exact source
revision and its matching database. The container applies checked-in SQLite
migrations at startup. Pointing older code at a migrated database is unsafe.

Deploy the API and Rust workers together. An older storage worker cannot
confirm the checksum before a download starts. If you deploy the dashboard
separately, update it after the API. Reload open tabs after an upgrade
or rollback. An old
dashboard can still save without [checking for concurrent edits](#save-server-settings).
A new dashboard served by an older API shows settings as read-only.

For an installer-managed checkout build, update the source and rerun the original
installer from the same checkout, with the same `--dir` if you specified one.

```sh
git pull --ff-only
sh ./install.sh --build --yes
```

For an installer-managed release image, first set `PLATTER_IMAGE` in the
installation's `.env` to the new digest from the release notes. Run the matching
installer with the original `--dir`. Passing `--image` alone leaves the existing
image selection in place. Older images may lack the required storage checks.
Keep the previous installer with its image and data snapshot for rollback.

The installer keeps existing settings. Review local changes to generated Compose
files before upgrading. For a manual build, run `docker compose up -d --build`
in the directory where you maintain the repository Compose file. For a published
image, change the pinned reference, pull it and recreate the service with
`docker compose up -d --no-build`. Verify [readiness and logs](#check-the-installation)
and confirm the expected servers are present before opening player access.

Review **Users** after upgrading. On older versions simultaneous
registrations could both receive the owner role on a fresh installation.
Platter leaves existing accounts in place. Verify that every owner is
someone you authorised.

**If an existing install shows first-run setup, stop.** Check the active Compose
project, bind source, any missing disk mount, the storage marker and SQLite path.
Creating another owner in a new empty database will not recover the original state.

### Recover existing Terraria worlds

**Check this before upgrading, restarting or deleting an existing Terraria
server.** The [Terraria image](https://github.com/ryansheehan/terraria/blob/vanilla-1.4.5.6/vanilla/Dockerfile)
declares a volume for `/root/.local/share/Terraria/Worlds`. Earlier Platter
versions mounted the host folder one level above it. Docker can then keep
the current world in a separate volume. A backup of the host folder alone
may contain an older save, or no world at all.

1. Pause schedules, stop the game in Platter and keep the container and its
   volumes. Prevent other operators and automation from starting the server.
   On the Docker host, set `server_id` to the full `srv_…` ID in the panel URL.
   Identify the **stopped** game container and set `container` to its exact ID.

   ```sh
   docker ps -a --filter "label=platter.server.id=$server_id"
   docker inspect --format '{{range .Mounts}}{{println .Type .Name .Source "->" .Destination}}{{end}}' "$container"
   ```

2. Look for a **bind** at `/root/.local/share/Terraria` and a separate
   **volume** at `/root/.local/share/Terraria/Worlds`. Record the volume name
   and bind source. If the only relevant mount is already a bind at
   `…/Terraria/Worlds`, verify that the host folder contains your current saves
   before continuing with the normal upgrade. If a container is missing or the
   mounts differ, investigate before starting a new game. A detached volume
   might hold the only copy. Do not prune volumes.

3. For the two-mount layout, back up the whole installation and copy both
   sources to a fresh, private recovery directory outside Platter. Set `bind`
   to the host source shown by `docker inspect`. Check that it matches
   `$PLATTER_DATA_DIR/servers/$server_id`. Run these commands as a user who
   can read all the files and check each command for errors. The example assumes the server has a
   `config/` folder and your home directory is outside Platter.

   ```sh
   test -d "${bind:?Set bind to the server directory}/config" &&
     recovery=$(mktemp -d "$HOME/terraria-recovery.XXXXXXXX") &&
     mkdir "$recovery/host" "$recovery/volume" &&
     cp -a "$bind/." "$recovery/host/" &&
     docker cp "${container:?Set the stopped container ID}:/root/.local/share/Terraria/Worlds/." "$recovery/volume/" &&
     printf 'Recovery copies in %s\n' "$recovery"
   ```

4. Compare the world names, modification times and contents in
   `$recovery/host/Worlds` and `$recovery/volume`. Keep both copies, including
   `.wld` and `.bak` files. Restore the correct saves to `$bind/Worlds/` with
   the same ownership and permissions as the server files. Resolve any
   conflicting names before copying. Keep the original configuration under
   `$bind/config/`.
5. Once you have verified the independent copies and the recovered files,
   remove **only the stopped container** with `docker rm "$container"`.
   Omit `-v` to keep its volume. Do not delete the server in Platter.
   Upgrade Platter, then start the game through the panel. Verify the world
   in game and confirm that a fresh backup contains the current save before
   resuming schedules. Keep the old volume until you have tested recovery.

New containers bind the host server directory directly at the image's volume
path. The game writes to `Worlds/` within that bind. The host directory layout
stays the same. Platter refuses to start or replace a container, or back it up,
when a nested mount hides part of its data. It cannot discover saves left in
detached volumes automatically.

## Reverse proxy and TLS

Platter serves everything from one origin and one port. This includes the API under `/api/v1`, the OpenAPI
browser at `/docs`, the console WebSocket at `/ws/servers/:serverId/console`, and MCP at
`/api/v1/mcp`. There is no second service to route.

Check these settings before moving players to the new address.

1. **The WebSocket upgrade.** The live console is a WebSocket on the same origin. A proxy that
   does not forward `Upgrade` and `Connection` turns it into a plain HTTP request, which fails
   with no useful message. The console shows as permanently connecting.
2. **Response buffering.** MCP over streamable HTTP answers with Server-Sent Events. A proxy that
   buffers responses holds the entire stream until it ends, so an MCP client sits there receiving
   nothing.
3. **Upload size.** Platter accepts up to 2 GiB per file. The proxy counts
   the whole request, including the browser's multipart form. The examples
   allow another 1 MiB for the form. Platter still enforces the file limit.
4. **Downloads.** Keep file and backup downloads on the panel's origin.
   Forward POST bodies, cookies and `Sec-Fetch-Site` without logging request
   bodies. Pass through `Content-Disposition`, `Content-Length` and 204
   responses. Keep buffering off for downloads and route each handoff to
   the same API process. In nginx, keep `X-Accel-Buffering` enabled as
   a response control so Platter can turn off buffering for attachments.

Allow time for one complete read of an archive before the first
download header. The browser handoff can wait up to one hour for a
checksum check. Shorter proxy timeouts can interrupt a large download.

A successful handoff starts the browser's download manager. Use it to check
progress or cancel a transfer. If the panel cannot confirm a handoff, check
the downloads list before retrying. An authenticated API client can still
use the existing file and backup GET routes. Require the full declared
`Content-Length` before accepting the copy. For a large backup, a failed
checksum check can cut a stream short after HTTP 200. Preserve the
original length through every proxy.

### nginx

The example uses nginx 1.25.1 or newer. On older versions, replace
`listen 443 ssl;` and `http2 on;` with `listen 443 ssl http2;`.

```nginx
map $http_upgrade $connection_upgrade {
  default upgrade;
  ''      close;
}

server {
  listen 443 ssl;
  http2 on;
  server_name platter.example.com;

  ssl_certificate     /etc/letsencrypt/live/platter.example.com/fullchain.pem;
  ssl_certificate_key /etc/letsencrypt/live/platter.example.com/privkey.pem;

  # 2 GiB file plus 1 MiB for the form
  client_max_body_size 2049m;
  # Do not buffer a 2 GiB upload to disk before forwarding it.
  proxy_request_buffering off;

  location / {
    proxy_pass http://127.0.0.1:8080;
    proxy_http_version 1.1;

    # This pair is the WebSocket upgrade. Without it the console never connects.
    proxy_set_header Upgrade    $http_upgrade;
    proxy_set_header Connection $connection_upgrade;

    proxy_set_header Host              $host;
    proxy_set_header X-Real-IP         $remote_addr;
    proxy_set_header X-Forwarded-For   $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;

    # A console that is quiet for a minute must not be torn down. The default is 60s.
    proxy_read_timeout  3600s;
    proxy_send_timeout  3600s;
  }

  # MCP answers with Server-Sent Events. Buffering here means the client receives nothing
  # until the stream ends, which for a long-lived session is never.
  location /api/v1/mcp {
    proxy_pass http://127.0.0.1:8080;
    proxy_http_version 1.1;
    proxy_set_header Host              $host;
    proxy_set_header X-Real-IP         $remote_addr;
    proxy_set_header X-Forwarded-For   $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_buffering off;
    proxy_cache off;
    proxy_read_timeout 3600s;
    chunked_transfer_encoding off;
  }
}
```

### Caddy

Caddy handles WebSocket upgrades automatically. Set the request limit
in bytes. `2GB` is smaller than a 2 GiB file even before form data.

```caddyfile
platter.example.com {
  encode zstd gzip

  # SSE must not be buffered or compressed on the way through.
  @mcp path /api/v1/mcp*
  handle @mcp {
    reverse_proxy 127.0.0.1:8080 {
      flush_interval -1
    }
  }

  handle {
    reverse_proxy 127.0.0.1:8080
  }

  request_body {
    # 2 GiB file plus 1 MiB for the form
    max_size 2148532224
  }
}
```

`flush_interval -1` disables response buffering on the MCP route.
Check downloaded backups against the expected size and SHA-256.
In a test with Caddy 2.6.2 and Chromium over HTTP/2, the browser saved
a partial file even though Caddy logged an incomplete response.

### After you put a proxy in front

Two settings on Platter's side:

- **`NODE_ENV=production`.** The refresh cookie is only marked `Secure` in production. Behind
  TLS with `NODE_ENV=development` you are sending a 30-day credential over a cookie that would
  also travel over plain HTTP. This is already the default in the container image.
- **`TRUST_PROXY`.** Off by default, and that is correct for a directly exposed instance:
  without it, `X-Forwarded-For` is ignored and cannot be spoofed. Behind a proxy you control,
  set it — otherwise every rate-limit bucket and every audit-log `ip` records the proxy's
  address, so one brute-forcer exhausts the login budget for everybody. Values: `true` (trust
  the immediate peer), `1` (trust one hop), or a subnet list like `10.0.0.0/8,172.16.0.0/12`.

You do **not** need `CORS_ORIGINS`. The SPA is served from the same origin as the API; leaving
the allowlist empty means same-origin only, which is what you want.

### What the proxy does not cover

Game traffic does not go through it. A Minecraft client speaks the Minecraft protocol to
`25000/tcp` on the host, not HTTPS to nginx. TLS in front of Platter protects the panel, the
console and the API — not the game ports.

---

## Check Docker resource limits

Open **Nodes** as an administrator. Select **Test connection**. A reachable
daemon can still lack the controllers that enforce CPU or memory limits.
To check the same daemon from its host, run the following command.

```sh
docker info --format 'driver={{.CgroupDriver}} version={{.CgroupVersion}} memory={{.MemoryLimit}} cpu={{.CPUCfsQuota}}'
```

- **No active cgroup driver.** Docker can give several containers the
  same host totals. Platter skips new container readings and displays the
  configured allocations. Check earlier history before using it to size a
  server. Upgrading leaves saved readings in place.
- **Memory limits or CPU quotas unavailable.** Review the host before
  starting a game that depends on those limits. Usage measurements may
  still be available. Platter leaves placement and existing games alone.
- **No warning.** Some Docker-compatible engines omit capability fields.
  Confirm enforcement on the host before sharing it with other operators.

For rootless Docker, check [cgroup v2 and systemd delegation](https://docs.docker.com/engine/security/rootless/tips/#limiting-resources).
Plan any required daemon restart around running games. Test again after
making changes. Platter normally refreshes the capability check within
30 seconds.

**Monitoring** opens on memory. Availability also
uses memory samples because the first reading can arrive before CPU
usage is known. A gap means Platter lacks a reading for that interval.
The server may have been offline or the measurement may have failed.

For a game, 100% CPU means one full core. A node shows its games' total
as a percentage of all cores on the host. CPU usually averages 1–20
seconds. Memory and network counters use the most recent reading.
A new container or a restart can leave CPU blank until Platter has two
usable samples.

When integrating with the API, treat `cpuPercent: null` as unknown. If
`usageAvailable` is false, ignore the server's CPU, memory and network
usage. On a node it means the reported memory may be a partial total.
Check `diskUsageAvailable` separately.

A slow or unreachable game can leave a capacity total incomplete.
Platter shows the allocated memory and disk when it cannot measure the
whole node. **Ports** counts occupied numbers inside the automatic range.
A Bedrock or Satisfactory pair uses a single number for TCP and UDP.
Host programs outside Platter can still block a port at creation time.

## Ports, forwarding, and the reachability probe

Platter allocates a host port per blueprint port, from the node's range, on creation. A
Minecraft: Java server takes three:

```
game   0.0.0.0     25000  tcp    ← players connect here
query  0.0.0.0     25001  udp    ← server-list pings
rcon   127.0.0.1   25002  tcp    ← admin channel, loopback only
```

> [!WARNING]
> **Keep administration ports private.** RCON sends passwords and commands
> in plaintext. Never forward RCON or the Palworld REST API to the internet.
> Check existing firewall and router rules, especially on remote game hosts.
> A successful port check does not make a service safe to publish.

Platter binds RCON to `127.0.0.1` on a game host managed through a local
Docker socket. A remote daemon reached over `tcp://`, `http://` or `https://`
still publishes RCON on all host interfaces. Restrict that port to the
panel over a private network or VPN **before starting the game**.

The Palworld REST API stays on the game host's loopback address even on
remote nodes. The next Platter start of an existing game applies the new
binding. If another allocation occupies that private port, choose a free
number in **Network** and start again. A running container keeps its old
bindings until it is recreated.

### Player counts without RCON

On supported Minecraft Java servers, **Enable the query protocol** lets
Platter read counts and player names when RCON is unavailable. Check
the Query UDP allocation and the game host address if **Players** only
shows an estimate from logs. The panel needs a route to that address.
Inside a Compose bridge, `127.0.0.1` reaches the panel itself.

Query has no password. Anyone who can reach its port may be able to see
names and server details. Limit access to trusted clients. You can leave
Query off and use [private RCON](#private-rcon-in-docker) instead.
A live Query count can exceed the names shown. Player commands still need
RCON and the appropriate server permissions.

### Private RCON in Docker

For Minecraft Java on a local Docker socket, the Compose panel can run
player actions and supported agent commands without exposing RCON. Keep
the panel's default Docker hostname and the game's internal RCON port at
`25575`. You can change the **host** port in **Network**. A host-installed
panel and remote nodes continue to use the host binding.

The first connection may load a small untagged image from the panel's
build. Each active connection uses a temporary helper in the game
container's network namespace. A helper has no game directory, Docker
socket or published port. It exits after a minute of inactivity. Docker
can prune the unused image. Platter will load it again when needed.

If private RCON is unavailable, check that the current game container was
started through Platter, that RCON is enabled, and that the panel and game
use the same local daemon. A socket proxy must allow image inspection,
`POST /images/load` when the helper is absent, and container inspection,
creation, attach, start and removal. Review [Docker socket
access](SECURITY.md#the-docker-socket-is-root) before changing a proxy.
**Leave the RCON port private** even if a command fails. Check its effect in
the game before repeating it after a lost reply.

After an interrupted connection to Docker, Platter retries cleanup of its
own unstarted helpers after five minutes, then 15 and 60 minutes later.
The retry queue lives in memory. If the panel logs a cleanup warning or
restarts during a Docker outage, list candidates on that game host with
`docker ps -a --no-trunc --filter label=sh.platter.rcon-relay`. Check each
full container ID with `docker inspect`. Confirm it is an old Platter RCON
helper, still in `created` state with no start time. Only then remove that
helper by its full ID with `docker rm`. Leave running containers and
anything you cannot identify alone.

### Satisfactory ports

For Satisfactory, players need **two port numbers and three bindings**.
Check **Network** for the numbers assigned to your server. For example, if
Game shows `25000` and Reliable messaging shows `25001`, allow `25000/udp`,
`25000/tcp` and `25001/tcp` from the intended clients. If you use a router,
preserve these numbers when forwarding. The server advertises them to clients.

| Purpose            | Transport | Example host and container port |
| ------------------ | --------- | ------------------------------: |
| Game               | UDP       |                           25000 |
| Server API         | TCP       |                           25000 |
| Reliable messaging | TCP       |                           25001 |

Older servers may have different numbers for Game and Server API. Before
the next start, schedule downtime and **stop the game**. In **Network**,
choose **Change** for Game or Server API. Enter the existing Game number
to keep the player address, or enter a free number for both. Review the
numbers, then choose **Change both**. Keep messaging on a different number.
Update your firewall and router, start the server and verify a connection
from the player network.

The API accepts `PATCH /api/v1/servers/:serverId/network/allocations/game`
or the same path ending in `/api` with a JSON body such as `{"hostPort":25000}`.
You need `settings.write`. A successful paired edit returns `allocation`
for the requested transport and `pairedAllocation` for the other. A conflict
leaves both assignments intact. During creation you can specify just one of
`ports.game` or `ports.api`. If you provide both, their numbers must match.

### Forwarding

Give players the game address in **Network**. For internet access through
a router, forward only the player ports your game requires to the game
host's LAN address. Match the listed TCP or UDP transport. Keep the same
external port number, since Minecraft SRV records and some game browsers
advertise it. Consult the game's guide before enabling additional public
services such as server-list queries.

Keep the panel private during setup. Read [SECURITY.md](SECURITY.md) before
giving other people remote access to Platter.

### What the reachability probe is telling you

Choose a port under **Network → Reachability** and select **Run the check**.
The panel calls `GET /api/v1/servers/:serverId/network/reachability`.

```json
{
  "host": "127.0.0.1",
  "port": 25000,
  "protocol": "tcp",
  "listening": false,
  "connected": false,
  "reachability": "unreachable",
  "detail": "Connection refused — nothing is listening on this port.",
  "latencyMs": 3,
  "checkedAt": "2026-08-08T20:26:46.450Z"
}
```

| Field          | Meaning                                                                                                                                                                                                      |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `listening`    | A local bind test. `false` means the OS allowed Platter to bind the port, `true` means it did not and `null` means Platter skipped the test. Docker can forward traffic even when a local port appears free. |
| `connected`    | A TCP connection succeeded or the selected UDP endpoint replied.                                                                                                                                             |
| `reachability` | `lan` means a reply reached Platter. `unreachable` means the connection failed. `unknown` means the check was inconclusive.                                                                                  |

A reply confirms access from the panel's network only. Test player access
with a game client outside your network. Many UDP servers ignore traffic
that isn't from a game client. A remote host's loopback address also can't
be tested from the panel.

The MCP tool `check_reachability` checks multiple ports and uses a Minecraft
status query for supported query ports. Other UDP ports return `null`.

---

## Game container settings

### Save server settings

Save one section at a time. Platter checks whether the saved configuration
changed since you started editing. That includes hidden passwords, pack
pins and resource limits. Starting and stopping the game leaves the revision
alone. If you see **Settings changed while you were editing**, keep a note
of the changes you want, choose **Discard draft and reload** and check the
saved values before editing again. Reloading the browser clears drafts.

For scripts, read `GET /api/v1/servers/:serverId` with `server.update` access.
Send its `settingsRevision` as `expectedSettingsRevision` in the JSON body of
`PATCH /api/v1/servers/:serverId` with only the fields you want to change.
For example, use `limits.memoryMb` alone to keep the current disk and CPU
limits. Omit saved passwords instead of copying masked values into a request.
On a revision conflict (HTTP 409), read the saved settings again and decide
which edits still apply. Rotating `JWT_SECRET` also invalidates old revisions.
Requests without a revision remain supported for older clients and can
overwrite another person's changes.

### Check a Minecraft Java save

Stop the server. In **Backups** or the Modrinth version review, select
**Check saved version**. You need permission to view the server and read
its files. The check leaves the server stopped and reads the primary
world's `level.dat`. It never opens a backup archive.

- **Newer save.** Starting an older version of Minecraft can damage the
  world. Keep a separate copy. Check which version last ran and restore
  the matching game and mods before opening it again.
- **Older save.** The game may upgrade it on first start. Keep a backup
  you can go back to with the earlier game and mod versions.
- **Matching versions.** Changing mods can still remove blocks and items.
- **No comparison.** Check the console from the last good start and the
  game's version setting. A moving target such as `LATEST`, a snapshot or
  a custom version label can prevent a comparison.

If Platter cannot find a unique save, check **Settings**, `server.properties`
and the actual world folder in **Files**. A missing result does not mean
the world is empty. With property overrides disabled, an explicit
`level-name` selects the folder. When the next start could change the
folder, Platter declines to guess. Only single folders under the server
root are supported. Extra worlds, alternate launchers and `level.dat_old`
are outside this check.

The label comes from editable save metadata. It cannot prove which game
will run or that a downgrade is safe. Repeat the check after transferring
files, restoring a backup or changing the configuration.

### Set up Bedrock networking

**Before restarting an existing Bedrock server**, open **Network** and
check the protocols next to the game port. Older Platter installations
reserved only UDP. Updating the panel leaves those assignments alone.
`LATEST` downloads the current game at startup even when the Docker
image has a fixed tag.

| Bedrock version                                 | What to expect                                                                                                                                              |
| ----------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `LATEST`, `PREVIEW` or a release from `1.26.70` | Reserve TCP and UDP on the same number and enter a player-facing IPv4 address. Preview clients must match the preview server.                               |
| `1.26.50` through `1.26.69`                     | These builds use a different address format. Platter blocks launch. Back up before selecting a supported version and check client compatibility.            |
| Releases before `1.26.50`                       | The existing UDP port maps to `19132` in the container. Check whether your clients still support the older protocol.                                        |
| `EXISTING`                                      | For a previous UDP-only install. Platter cannot identify the transport of an executable already on disk. Choose a supported game version before adding TCP. |

New current servers ask for **Player-facing IPv4 address** during
creation. Use an address that reaches the same machine for both
protocols. For local play use the game host's LAN address. For internet
play use a reachable public IPv4 address. Hostnames, loopback, port
suffixes and public-IP lookup placeholders are rejected. The address is
shared with players and can appear in logs. Platter never looks it up
through a public IP service.

When a saved version needs a different port setup, Platter withholds
the player address and explains the next step. **Stop** remains available
on a running game. An incomplete setup blocks start, restart and
reinstall. The API returns a `bedrockIssue` code and a null player
address until the issue is resolved.

To update a UDP-only server, sign in with permission to view the server,
edit settings and change ports.

1. Tell players, stop the game and back up the world. Keep a copy of
   `server.properties`. Review any manually added `server-ip`,
   `server-public-ip` or duplicate `server-udp-ports` entries. Remove
   conflicting overrides while stopped.
2. Check **Server version** in **Settings**. Save any change before
   continuing. Platter keeps your version choice. Changing to a newer
   game can upgrade the world.
3. In **Network**, choose **Set up TCP**. Check the game port, enter
   the address and select **Enable TCP** for that number. If another
   service has the TCP port, free it or change the UDP port first.
   The server stays stopped. A later port change moves both protocols.
4. Check the firewall. For internet play behind a router, forward TCP
   and UDP on the same external and internal port to the game host.
   On a private network, leave internet forwarding off. Platter does
   not change your router or enable LAN discovery.
5. Start the server. Verify you can join from a player's network.
   A TCP response confirms only that a listener answered. Bedrock can
   wait until a player connects before opening the UDP game socket.

If your public address changes, update it in **Settings** and restart.
Check any DNS records you manage separately. If the router itself has
a private upstream address, ask your provider about inbound connections
before sharing the server. See the
[Bedrock image guide](https://github.com/itzg/docker-minecraft-bedrock-server/blob/2026.12.2/README.md#nethernet)
and the [change to separate public IP and port settings](https://github.com/itzg/docker-minecraft-bedrock-server/pull/726).

### Minecraft Bedrock worlds and add-ons

Bedrock uses its own world format, behavior packs and resource packs.
For a new world upload, turn off **Start after creating**. Before changing
an existing world, stop the server and make a backup. Keep a copy of your
settings too. Restoring a backup changes files but leaves settings in place.

1. Open **Files** and create `worlds` if it is missing. Open that folder,
   upload a trusted `.mcworld` archive and select **Extract…**. Choose a
   new subfolder, for example `Family world`. Check that its `level.dat` and
   `db` directory are directly inside that subfolder.
2. In **Settings**, set **World name** to the exact folder name, without
   the `worlds/` prefix. Choose up to 64 characters from A–Z, a–z, digits,
   spaces, dots, underscores and hyphens, without surrounding spaces.
   A different spelling can start a new world.
   Start the server and check the world before inviting players. To switch
   back, stop the server and select the original folder name.
3. Check [Bedrock networking](#set-up-bedrock-networking) before sharing
   the address and port. Some console clients restrict custom servers.

For an add-on, stop the server first. You can extract ZIP-based `.mcpack`,
`.mcaddon` and `.mctemplate` uploads into a new folder for inspection.
Extraction does not activate packs or import a template. Extract any nested
archives separately. Only install packs from sources you trust.

Place each pack folder, with its own `manifest.json`, under `behavior_packs`
or `resource_packs` at the server root as directed by the pack author.
In the chosen world's `world_behavior_packs.json` or
`world_resource_packs.json`, preserve existing entries and add the pack's
`header.uuid` as `pack_id` and its `header.version` as `version`. Check
the [image's add-on guide](https://github.com/itzg/docker-minecraft-bedrock-server/blob/2026.12.2/README.md#mods-addons)
for an example. Start the server and confirm that the pack loads.

**Access settings**

- Turn on **Allow list only** to restrict access. Use **Allowed players**
  for a comma-separated list of gamertags or provide every entry as
  `gamertag:XUID`. A nonempty list replaces `allowlist.json` and forces
  restricted access on startup, including for older settings that show
  the toggle off. Clear the field and turn off the toggle to open access.
- A nonempty **Operators** field replaces `permissions.json` at startup,
  including other roles. Use full numeric XUIDs from the join log to
  avoid sending gamertags to the image's lookup service, mcprofile.io.
  To manage roles directly, clear **Operators** and save the settings. While stopped,
  edit `permissions.json` in **Files** to revoke old grants.
- Clearing either field by itself leaves the corresponding file in place.
  Verify both files after restoring a backup. Keep **Default permission
  level** at **Member** for ordinary players.

### Factorio saves

1. Stop the server and make a backup. For a new server, turn off
   **Start after creating** if you plan to upload a world.
2. Open **Files**. If `saves` is missing, use **New folder** to create it.
   Open `saves` and check the folder path above the file list. Upload a
   nonempty save such as `Blue circuits.zip` there. Leave it zipped.
3. In **Settings**, turn on **Load the most recent save** or turn it off
   and enter `Blue circuits` under **Save name**. Match the capitalization
   and leave out `.zip`. Turn off **Generate a save if none exists** when
   you want a missing world to stop startup.
4. Start the game and confirm the map in the console before players join.
   Set server options in **Settings**. Platter writes
   `config/server-settings.json` and `config/rconpw` on every start.

Platter inspects the save directory before replacing the container. It
allows generation only if the directory is empty or absent and generation
is enabled. This avoids a new `_autosave1.zip` taking precedence over your
upload. The check reads directory metadata and cannot verify the contents
of the world. Avoid changing files from the host during startup.

If a save ends in `.tmp.zip`, the
[game image](https://github.com/factoriotools/factorio-docker/blob/a2ea39d069563c3c61c837889e7e569fb95486ef/docker/files/docker-entrypoint.sh#L37-L41)
can delete it at startup. Platter stops before that happens. Keep an
untouched copy outside `saves/` and test recovery separately. Move nested
folders, links, empty archives and incomplete uploads out of `saves/`.
Use lowercase `.zip` and keep at most 16,384 entries. Recheck the save
selection before restarting.

### Valheim schedules

In **Settings**, use five cron fields for **Update check schedule** or
**Restart schedule**. For example, `0 5 * * Sun` runs at 05:00 on Sundays
in the container's time zone. Weekdays run from 0 (Sunday) to 6 (Saturday).
The [image](https://github.com/community-valheim-tools/valheim-server-docker/blob/732221f4d5b50e69e1bb15ad65052c1fd30a0ec8/defaults#L66-L74)
also accepts shortcuts such as `@daily`.

**Clear a schedule to disable it.** If you cleared it in an older panel,
check the saved value. Some versions saved the 15-minute default instead.
Clear it again, save and restart when ready. These are the game's own
scheduled tasks. Review Platter's **Schedules** separately.

### Rust updates and shutdown

Review your automatic update and Oxide choices before starting a Rust server
after a panel upgrade. Platter now passes numeric flags to the
[game launcher](https://github.com/Didstopia/rust-server/blob/2082811c8327062e71b8e99a6b881fb995c2425d/start_rust.sh#L100-L145),
so a previously ignored choice can take effect. Keep WebSocket RCON enabled
and private. Choose a long random password using letters, digits, underscores
and hyphens. Whitespace or URL delimiters can interfere with the launcher or
[shutdown helper](https://github.com/Didstopia/rust-server/blob/2082811c8327062e71b8e99a6b881fb995c2425d/shutdown_app/app.js#L9-L23).
Confirm a recent save before stopping.

### Don't Starve Together shutdown

Allow up to 12 minutes for the
[server supervisor](https://github.com/Jamesits/docker-dst-server/blob/503f0fee89ea076241cfa044de28caad75c33b6c/supervisor/supervisor.conf#L16-L44)
to stop the Master and Caves processes. Set proxy read and idle timeouts
above 720 seconds for stop requests. Keep the panel running until the
server is offline. If the browser disconnects, check the server status and
console before sending another command. Platter maps the saved `i386` choice
to the image's `x86` launcher at startup.

### Counter-Strike 2 with a dedicated panel user

The [stock CS2 image](https://github.com/joedwards32/CS2/blob/v4.0.1/README.md#L27-L32)
runs as UID 1000. The packaged panel runs as UID 1001. If SteamCMD can
already write to the server directory, leave `PLATTER_CS2_IMAGE_ID` empty.
If those different account IDs prevent writes, you can build a local CS2
image with a matching Steam account.

Review the [upstream Dockerfile](https://github.com/joedwards32/CS2/blob/922d7326934fed0fc8d63b65543ce01d834b8468/sniper/Dockerfile)
first. It downloads a Steam runtime and SteamCMD. The pinned source commit
doesn't pin those downloads. The [build](https://github.com/joedwards32/CS2/blob/922d7326934fed0fc8d63b65543ce01d834b8468/.github/workflows/docker-publish.yml#L83-L100)
sets the user and group when it creates the Steam account.

Use a Linux amd64 host with Docker Buildx. With the panel running, open a
separate shell in the Compose directory on the Docker host. For a native
installation, set `uid` and `gid` to the panel account's non-root IDs.

```sh
set -eu
uid=$(docker compose exec -T platter id -u)
gid=$(docker compose exec -T platter id -g)
case "$uid:$gid" in *[!0-9:]*|0:*|*:0|:*|*:) echo "Check the panel UID and GID." >&2; exit 1 ;; esac
tag="platter-cs2:4.0.1-u${uid}-g${gid}"
docker build --load --platform linux/amd64 \
  --build-arg PUID="$uid" --build-arg PGID="$gid" \
  --tag "$tag" \
  'https://github.com/joedwards32/CS2.git#922d7326934fed0fc8d63b65543ce01d834b8468:sniper'
test "$(docker image inspect --format '{{.Config.User}}' "$tag")" = "$uid:$gid"
docker image inspect --format 'PLATTER_CS2_IMAGE_ID={{.Id}}' "$tag"
```

1. Keep the image tagged. Load the same image ID on each node hosting CS2.
2. Save the printed `PLATTER_CS2_IMAGE_ID=sha256:…` line in the panel's
   `.env` or native service environment. Older Compose files may need
   `PLATTER_CS2_IMAGE_ID: ${PLATTER_CS2_IMAGE_ID:-}` under `environment`.
3. Let backups and other server operations finish. Recreate the panel with
   `docker compose up -d --no-deps --no-build platter`. Every CS2 server
   uses this selection on its next install or start. Running games keep
   their existing containers.
4. Check the ID in the blueprint and startup console. If Docker cannot
   find the image, reload it or update the setting and recreate the panel.
   Clearing the setting restores the stock image on the next launch.

Platter checks the image's Docker metadata before replacing the game
container. You still need to trust the image and check write access to
existing files. Keep previous images and backups until you have tested the
server. Avoid world-writable permissions or recursive ownership changes
to the panel data directory.

## mDNS on a network that blocks multicast

Platter advertises every running server as `<slug>.platter.local` over mDNS, plus a
`_minecraft._tcp` SRV record so a Java player can type a bare hostname with no port. This works
with zero configuration on macOS and iOS, and on Linux and Windows where mDNS is available.

It also fails silently on a great many networks, because plenty of them block multicast:
enterprise and university wireless with client isolation, most guest networks, many mesh systems
across bands, VLAN-segmented setups, and Docker's default bridge for a container that is not on
the host network.

**Nothing breaks when it fails.** The failure is contained by design:

- `registerServer()` never throws. A server starts whether or not it can be advertised.
- The responder's `error` event is caught and latched. Without that catch, an unhandled `error`
  event from a failed multicast join would be fatal to the Node process — a LAN convenience
  feature is not allowed to take the panel down.
- Once it fails, it is marked unavailable for the life of the process and not retried, with one
  warning in the log:
  ```
  WARN mDNS is unavailable on this host; servers fall back to host:port addresses
  ```
- The address a player is shown falls back automatically. `connectString` returns the bare
  hostname only when the hostname actually resolves _and_ an SRV record covers the port;
  otherwise `hostname:port`; otherwise the raw `ip:port`. The API reports `mdnsAvailable: false`
  and the UI stops promising a name it cannot deliver.

### If you want names anyway

Use a real domain. Platter renders the exact zone-file lines for you at
`GET /api/v1/network/zone` (Network → DNS in the UI): a wildcard A record pointing at your public
IP, plus one SRV record per Minecraft server. Paste them into your DNS provider.

```bash
curl -s -X PUT http://localhost:8080/api/v1/network/zone \
  -H "authorization: Bearer $ACCESS_TOKEN" -H 'content-type: application/json' \
  -d '{"zone":"games.example.com","publicIp":"203.0.113.7"}' | jq -r .zoneFileText
```

```
; Platter DNS zone for games.example.com
; Generated 2026-08-08T20:49:07.690Z — add these records at your DNS provider.

*.games.example.com.	300	IN	A	203.0.113.7
_minecraft._tcp.survival.games.example.com.	120	IN	SRV	0 5 25000 survival.games.example.com.
```

`GET` on the same path reads it back without changing anything; with the default `platter.local`
zone the A record's target renders as `<YOUR-PUBLIC-IP>` until you set one. This is
infrastructure, not a per-server setting, so it is admin-only and lives outside any one server.

If you want `.local` names on a network that blocks multicast, the only real fix is at the
network: enable mDNS reflection/repeater on the router or controller. That is outside what
Platter can do from inside a container.

---

## Resource planning

### Platter itself

The panel is not the expensive part, and it is not the bottleneck for any game. Budget roughly:

- **Memory:** low hundreds of MB for the Node process. It holds a bounded ring buffer of 500
  console lines per server with an open console, one log stream per server regardless of how
  many people are watching, and a metrics sample buffer flushed on a timer.
- **CPU:** near-idle. The regular work is a stats poll per server, the scheduler tick, and the
  metrics rollup.
- **Disk:** `platter.db` in the low tens of MB for a normal install; `metrics.db` similar, and
  bounded by its retention ladder rather than by time.
- **Sockets:** one Docker log stream per running server; a pooled RCON connection per server that
  speaks it, capped at 64 and closed after 5 minutes idle; at most 8 console WebSockets per user;
  and at most 32 concurrent MCP sessions per process.

### Games

From the shipped blueprints (`apps/api/src/blueprints/`) — minimum, recommended, minimum disk,
and how many host ports each one consumes:

| Blueprint              | Min RAM | Recommended | Min disk | Ports |
| ---------------------- | ------- | ----------- | -------- | ----- |
| `terraria`             | 512 MB  | 1.5 GB      | 2 GB     | 1     |
| `minecraft-bedrock`    | 512 MB  | 1.5 GB      | 2 GB     | 1     |
| `minecraft-java`       | 1 GB    | 4 GB        | 8 GB     | 3     |
| `factorio`             | 1 GB    | 4 GB        | 4 GB     | 2     |
| `dont-starve-together` | 1 GB    | 2 GB        | 4 GB     | 4     |
| `valheim`              | 2 GB    | 4 GB        | 4 GB     | 3     |
| `counter-strike-2`     | 2 GB    | 4 GB        | 60 GB    | 3     |
| `project-zomboid`      | 2 GB    | 6 GB        | 8 GB     | 4     |
| `rust`                 | 8 GB    | 16 GB       | 30 GB    | 3     |
| `satisfactory`         | 8 GB    | 12 GB       | 25 GB    | 3     |
| `palworld`             | 8 GB    | 16 GB       | 16 GB    | 4     |
| `enshrouded`           | 12 GB   | 16 GB       | 30 GB    | 1     |

Counter-Strike 2 needs 60 GB for game files before the first backup. [Check
the Steam user's access](#counter-strike-2-with-a-dedicated-panel-user)
before the first install.

**Sizing rules that hold up:**

- Add the _recommended_ figures, not the minimums, then add ~1 GB for Platter and whatever the
  host OS needs. The minimum column is what will boot; the recommended column is what will not
  stutter.
- Platter checks the sum of configured memory and disk limits when you create
  or resize a server, including stopped servers. With automatic placement it
  picks the node with the most memory left among nodes that can fit both.
  `overcommitRatio` defaults to 1 and applies only to memory. You can still
  lower a limit on a full node. Check free space on the actual volume as well.
  Backup archives and other host files can consume space outside those limits.
- Backups double your disk requirement, roughly. A world compresses, but retention keeps several
  copies. Point `BACKUP_DIR` at a different filesystem if you can.
- Default port range (`25000`–`25999`) is 1000 ports, so it is not the constraint — but a
  four-port game means 250 servers, not 1000, and every one of those ports has to be forwarded
  if players are outside your network.
- CPU: game servers are largely single-threaded on their main tick. Four cores comfortably runs
  several small servers; one core and three Minecraft servers will produce TPS complaints that
  are not Platter's fault and that no amount of tuning in the panel will fix.

---

## Troubleshooting

Every failure here is one the code actually produces. Where a message is quoted, that is the
exact string.

### The container exits immediately after `docker compose up -d`

```bash
docker compose logs platter | tail -20
```

Three common endings:

**`Platter cannot start: the environment is not valid.`** followed by a list of keys. Fix the
named keys in `.env`. This is a startup abort, not a crash — the process never listened.

**`Platter cannot start: JWT_SECRET must be set to at least 32 characters in production.`**
`JWT_SECRET` is empty or too short. `openssl rand -base64 48`.

**`platter: cannot find the prisma CLI; it must be a production dependency of @platter/api`**
The image is broken, not your configuration. Report it with the image tag.

### `/ready` returns 503 with `"No configured node is reachable."`

Platter cannot talk to the Docker daemon. In order of likelihood:

```bash
# 1. Is the socket mounted?
docker compose exec platter ls -l /var/run/docker.sock

# 2. Is the socket writable for the panel user?
docker compose exec platter stat -Lc %g /var/run/docker.sock
docker compose exec platter id
docker compose exec platter sh -c 'test -w /var/run/docker.sock && echo writable'
```

A mismatch produces `EACCES` on every Docker call. Fix `DOCKER_GID` in `.env` and
`docker compose up -d` to recreate the container — `group_add` is applied at creation, so
restarting is not enough.

`DOCKER_SOCKET` sets the default node's endpoint at first boot. A node
with servers assigned keeps its driver and endpoint, even when every game
is stopped. To reconnect the same engine after moving its socket, update
`PLATTER_DOCKER_SOCKET` and `DOCKER_GID` in the Compose environment, keep
the mount target at `/var/run/docker.sock` and recreate the panel. For a
different engine, add a new node and verify its storage before placing any
servers there. Changing **Public host** updates connection details. On a
remote node with a wildcard RCON binding, the panel may use that address
for administration too. Verify that it reaches the right host privately.

### A reachable node cannot verify shared storage

Check the bind source and destination under `docker inspect platter` and compare
them with `DATA_DIR`. Ensure the matching local Platter image is present on the
selected daemon, and its name matches `PLATTER_IMAGE`. The probe runs a short-lived
container with networking disabled. A Docker proxy must permit the necessary
create, start, wait and remove operations. A remote daemon also needs access to
the same files at the same absolute paths. Resolve differences before attempting a
new backup, restore or start.

### Game storage is missing or changed during setup

Leave the server stopped. Check where `DATA_DIR/servers/<server-id>`
lives on the host and on the selected node. Check any separate storage
mount, permissions and the path in `docker inspect` for an existing
container. Platter can use a mount at `servers/`. Keep the game directory
and its contents on that filesystem. Links in the path can prevent startup.

A first install can create a game directory. Starting or reinstalling
an existing game requires the directory to be present. **Do not create
an empty folder to dismiss the error.** The game may generate a new
world there. If a disk went offline, remount it and confirm the expected
files are present. If files are lost, keep a copy of anything that remains
and [check a backup](#check-a-server-backup) before restoring. Empty folders
and complete replacement directories that already existed before a start
can pass the check. Verify the contents before resuming schedules.

### `/ready` returns 503 with `"The database is not reachable."`

The database directory is not writable, or `DATABASE_URL` points somewhere that does not exist. `db.ts`
creates `DATA_DIR`, `DATA_DIR/servers`, `BACKUP_DIR` and the SQLite file's parent directory on
connect, so this usually means permissions rather than a missing directory. The image runs as
uid 1001; a host bind-mount owned by root will fail.

### The web UI 404s but the API answers

```
$ curl -s localhost:8080/
{"error":{"code":"not_found","message":"No route for GET /."}}
```

The API process is not serving the built SPA. `WEB_ROOT` must point at a directory containing
`index.html` — in the published image that is `/app/web`, populated from `apps/web/dist` at build
time. On a bare-Node install, build the client (`pnpm --filter @platter/web build`) and point
`WEB_ROOT` at `apps/web/dist`, or serve that directory from your reverse proxy and route only
`/api`, `/ws` and `/docs` to Platter.

The API itself is unaffected either way: `/api/v1/system/health` and `/docs` answering means the
process is fine.

### A server sits in `provisioning` forever

The first start pulls a multi-gigabyte image. Watch it happen:

```bash
docker compose logs -f platter | grep -i pull
docker images | grep itzg
```

If the pull is failing, the server ends in `install_failed`, not `provisioning`. Check the
server's console — the pull error is in it — and confirm the host has egress to the registry.

### Check recent logs

Open **Console → Check recent logs**. Anyone with `console.read` can
check a running or stopped container. The check reads up to 500 lines
from the latest run, even if the console was closed. It leaves the game
and its files alone. Each possible issue includes the time, output
stream and a suggestion for what to check next.

Read the surrounding console lines before acting. Plugins can print
messages that resemble game errors. A partial check can miss output and
an empty result cannot rule out a problem. A restart during a check can
invalidate it. Select **Check again** after the server settles.

### A Minecraft server starts and immediately stops

[Check recent logs](#check-recent-logs) for installer, license, port,
loader or memory errors. If Minecraft asks for agreement, read the
[Minecraft EULA](https://aka.ms/MinecraftEULA) before deciding whether to
accept it. A class file version can help identify the Java release a mod
targets. Verify the game, loader, runtime and mod requirements together.

If the game cannot read a save, keep a copy before making changes.
Check the world folder and file permissions. A plugin that fails to
load says nothing about the state of the world.

### A pack keeps running out of memory during startup

Check the console and the container's memory limit. A Java heap needs room
for the JVM, native libraries and other processes in the container. Reduce
the heap or remove heavy mods before raising the container limit. Check the
host has RAM to spare first.

Platter pauses automatic restarts after three consecutive memory kills
confirmed by Docker, even when each boot takes longer than a minute.
Exit code 137 alone can have other causes. Starting the server yourself
or observing three minutes of continuous running resets the memory count.
The ordinary cutoff of three crashes in one minute still applies. The
panel keeps these counters in memory, so an API restart clears them.

### `Address already in use` in a game server's log

The allocation is stale, or something outside Platter holds the port. Platter checks the host
before handing out a port when the node is local, but a process that grabbed it since is
invisible until the container tries to bind.

```bash
ss -ltnp | grep 25000
```

Change the port from the server's Network tab, or with
`PATCH /api/v1/servers/:id/network/allocations/game`
with a new `hostPort`. The change takes effect on the server's **next start** — a running
container keeps its current mapping until then, which the response tells you via
`requiresRestart`.

### The console never connects

If the API is reachable but the console spins, the WebSocket upgrade is being dropped. Test the
upgrade directly — a correctly proxied Platter answers `101`:

```bash
curl -s -o /dev/null -w '%{http_code}\n' \
  -H 'Connection: Upgrade' -H 'Upgrade: websocket' \
  -H 'Sec-WebSocket-Version: 13' -H 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==' \
  http://localhost:8080/ws/servers/srv_01J2…/console
```

`101` direct but not through the proxy means the proxy config is the problem — see
[Reverse proxy and TLS](#reverse-proxy-and-tls). Note that the socket authenticates in its first
frame, not in the URL, so a 101 here is expected without credentials; a token in a query string
would end up in every proxy access log, which is why it is not done that way.

### Everything returns 429

```json
{ "error": { "code": "rate_limited", "message": "Too many requests. Try again in 1 minute." } }
```

Buckets are keyed by source address and by nothing the client can choose. Behind a proxy without
`TRUST_PROXY` set, _every_ request appears to come from the proxy, so all your users share one
bucket. Set `TRUST_PROXY`. If you genuinely need a higher ceiling, raise `RATE_LIMIT_MAX` — but
note the auth routes have their own fixed budgets (10/min for login, 5/min for the endpoints that
mint credentials) which `RATE_LIMIT_MAX` does not affect, and which exist to make password
spraying useless.

### `Blocked for repeatedly exceeding the rate limit.`

A 403, not a 429: the limiter has stopped counting and started refusing. Wait out the window.

### I lost the owner password

There is no password reset by email. Another signed-in **owner** can reset
your password under **Users**. An admin cannot reset an owner. A reset
revokes your sessions and API keys and leaves active two-factor protection
in place.

If you operate this installation and no other owner can help, use
[offline owner recovery](#offline-owner-recovery) in `password` mode.
Choose a new password of at least 12 characters. If two-factor authentication
is on, you also need a fresh code from your existing authenticator.

### A user is locked out by TOTP

With the current password, choose **Use a recovery code** when signing in.
One code gives one sign-in. It does not move the authenticator to another
device. **Users** cannot turn off another person's second factor.

An owner who has lost the device should reserve an **unused recovery code**
for [offline owner recovery](#offline-owner-recovery) in `authenticator` mode.
This requires the current password. Enter the displayed setup key into a
new time-based authenticator entry, then prove it works with a six-digit
code. Save the new recovery codes privately when shown. The old device
and **all** previous recovery codes stop working when the change commits.

If you have lost both your password and authenticator, or lack the required
proof, stop here. Recover a known-good [offline copy](#backing-up-platter-itself)
for which you still have the credentials. Restoring older data can roll back
worlds and reactivate old credentials. Keep the installation private and
review accounts, sessions and keys before reopening access.

### Offline owner recovery

Use this only on your own Linux host for an **existing, unsuspended owner**.
You need the account's email and username. No other account can be changed.
A successful operation revokes that owner's sessions and API keys and records
a **Host recovery** event in the audit log.

Use a private terminal without recording, screen sharing or shell tracing.
Input is hidden. Never put credentials in command arguments, environment
variables or scripts. Take a verified [offline backup](#backing-up-platter-itself)
first. Keep the data mount and database untouched throughout recovery.

For a custom or older deployment, verify the installed build includes this
command before stopping it. The CLI requires Linux with `/proc`, the original
absolute `DATA_DIR`, and a `DATABASE_URL` naming an existing regular SQLite
file inside that directory. A custom filename is fine. Keep the original
`PLATTER_STORAGE_ID` for a managed install. Leave it unset only on an
unmanaged installation without a storage marker. If these settings differ,
the image predates the tool, or you cannot identify the original database,
skip this example. Keep the files intact and verify a separate offline copy
before following the [upgrade procedure](#upgrades-and-migrations).
Never point a different release at the only copy of the database.

The example uses the standard Compose layout. Start in the original Compose
directory with the panel running locally. Confirm the data directory is the
existing bind mount and no other instance uses that database. The command
reads the container's storage settings and image ID, stops Platter, then runs
that same image without networking, Docker socket access or container logs.
It leaves the panel stopped. Set `MODE=authenticator` instead for a lost device.

```sh
MODE=password
(
  set -eu
  container=$(docker compose ps -q platter)
  test -n "$container"
  image=$(docker inspect --format '{{.Image}}' "$container")
  data=$(docker compose exec -T platter printenv DATA_DIR)
  database=$(docker compose exec -T platter printenv DATABASE_URL)
  identity=$(docker compose exec -T platter printenv PLATTER_STORAGE_ID)
  test -n "$data" && test "$data" != / && test -d "$data" || exit 1
  docker compose stop platter
  test "$(docker inspect --format '{{.State.Running}}' "$container")" = false
  docker run --rm --pull never -it --network none --log-driver none --read-only \
    --cap-drop ALL --security-opt no-new-privileges --user 1001:1001 \
    --mount "type=bind,source=$data,target=$data" \
    --env "DATA_DIR=$data" --env "DATABASE_URL=$database" \
    --env "PLATTER_STORAGE_ID=$identity" --entrypoint node \
    "$image" apps/api/dist/maintenance/recover-owner.js "$MODE"
)
```

If a check fails, verify the original mount and matching installed version
before retrying. Never create a blank database or remove a storage marker.
After success, run `docker compose start platter`. Wait for a fresh authenticator
code before signing in. Verify the audit entry and replace revoked API keys
only for integrations you still use.

### `That backup archive failed its checksum check and will not be restored.`

The archive on disk differs from the SHA-256 recorded when Platter wrote it.
Keep the original and check for an interrupted copy or disk errors. Use a
different backup that passes verification.

An older backup may have no recorded checksum. Platter cannot verify or
restore that archive through the panel. Preserve it for separate inspection.

### Mod install fails with `did not publish a checksum`

```
modrinth did not publish a checksum for some-mod-1.0.jar, so Platter cannot verify it.
```

Working as intended. Platter will not place an unverifiable jar into a directory the game
executes from. Nothing was downloaded. Report it to the mod's provider, or install it by hand
through the file manager and accept that you are the one verifying it.

### An MCP client can connect but every tool is refused

```
forbidden: This API key is not scoped for server.create.
```

The key was minted with a scope list that does not include what the tool needs. Scopes are fixed
at creation — mint a new key with the right ones. See [MCP.md](MCP.md#minting-a-key) for the
scope each tool requires.

`This API key is not allowed to act on the account itself.` means something asked for an
admin-level or account-level route with a _restricted_ key. Those routes accept unrestricted keys
only, by design; a scope vocabulary that cannot name the grant must not be assumed to hold it.

### Prometheus scrape returns 403

```
$ curl -s localhost:8080/api/v1/system/metrics -H "X-API-Key: plt_… (scoped key)"
{"error":{"code":"forbidden","message":"This API key is not allowed to act on the account itself."}}
```

`/system/metrics` requires the `admin` role, and role-gated routes refuse _any_ scoped key. Scrape
with an **unrestricted** key (created with an empty `scopes` array) belonging to an admin or
owner account. Verified: the same request with a scoped key returns 403, with an unrestricted one
returns 200 and the exposition text.

Note the header. The REST API accepts an API key **only** in `X-API-Key` — `Authorization: Bearer`
is parsed as an access token, so a key sent that way comes back `401 That token is not valid`.
(MCP is the exception and accepts both; see [MCP.md](MCP.md).)

```yaml
scrape_configs:
  - job_name: platter
    metrics_path: /api/v1/system/metrics
    scheme: https
    static_configs: [{ targets: ['platter.example.com'] }]
    http_headers:
      X-API-Key:
        values: ['plt_xxxxxxxx.your-unrestricted-key']
```

`http_headers` needs Prometheus 2.51 or newer. On an older one, put a tiny proxy in front that
adds the header, or scrape through a sidecar.

`METRICS_ENABLED=false` stops the per-request HTTP instrumentation; the endpoint itself remains
and serves the process-level defaults. Put it behind your proxy if you would rather it were not
reachable at all.

### Nothing here matches

Turn up the log level and read what it actually says:

```bash
docker compose down
LOG_LEVEL=debug docker compose up          # foreground, so you see everything
```

Every error the API returns carries a `requestId`, and that same id is in the log line for the
request that produced it. Quote both when reporting a bug.
