# Platter architecture

Platter runs one API process and a browser application. Each game runs in its
own container. Rust workers handle registry metadata, Minecraft Query and file operations.
The API owns authorization, server state, scheduling and the Docker connection.

## 1. How a game starts

A [blueprint](../apps/api/src/blueprints) describes an existing server image,
its variables, resource limits, network ports and shutdown commands. Platter
checks the request against the blueprint, chooses a node, allocates ports and
prepares a server directory. You can upload an existing world before the first
start. The game image owns installation, gameplay and the world format.

```mermaid
flowchart LR
  Browser[Web dashboard] -->|Session| API[Fastify API]
  Client[MCP client] -->|Scoped key| API
  API -->|Records and audit log| DB[(SQLite)]
  API -->|Read catalog| Registry[Modrinth]
  API -->|Validate and select| Packs[Rust pack worker]
  API -->|Transfer, measure, archive, restore| Files[Rust storage worker]
  API -->|Orchestration driver| Docker[Docker daemon]
  Docker --> Game[Game container]
  Game <-->|Bind mount| Data[(Server files)]
  Files <-->|Local filesystem| Data
```

The panel and the Docker daemon must agree on the absolute path of each server
directory. A driver writes a random marker and asks the daemon to read it in a
temporary, network-isolated container. Concurrent requests share the check.
Successful checks live with the driver. Changing the node connection replaces
the driver. For an existing game, a mount-sensitive operation also checks the
actual bind source and destination and rejects nested mounts that could hide
saves. The `platter.data.path` label records the destination. Containers from
older releases used the bind as their working directory, so the driver can
check those too. New containers keep the image's working directory for launch
scripts that use relative paths.

On startup, Platter reconciles persisted status with the daemon before enabling
crash recovery. Power, backup and restore jobs acquire a per-server lock. The
file-edit guard prevents changes during a snapshot and prevents a restore from
replacing files while an upload is in flight. These locks are local to a single
API process. Run one API process per installation.

Creation probes candidate ports before opening a short SQLite transaction.
The transaction rechecks memory and disk reservations, creates the server and
claims every port or rolls back all three steps. A provisional port belongs
to its caller for up to 30 seconds before another request can reuse it. Both
the claim and failed-create cleanup check the lease and exact binding so a
late caller cannot clear its successor's reservation. Resizes use the same
capacity check in their write transaction, excluding the server's old limits.

## 2. Rust workers

The [Cargo workspace](../Cargo.toml) uses Rust 2024. Its crates inherit
`unsafe_code = "forbid"`. Dependencies and the game images have their own
safety properties. The browser and API are TypeScript.

Four workers accept individual jobs from the API. The [private RCON
helper](#console-delivery) streams bytes in a separate container.

| Executable                                           | Responsibility                                                                                                                   |
| ---------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| [platter-modpacks](../crates/platter-modpacks)       | Validate Modrinth projects and versions, match exact pins, enforce Minecraft and loader constraints, select eligible updates     |
| [platter-storage](../crates/platter-storage)         | Transfer, list and measure files, stream archive data, verify checksums, stage restores and detect retained recovery directories |
| [platter-diagnostics](../crates/platter-diagnostics) | Recognize common startup and runtime messages, returning a category and line number without log text                             |
| [platter-query](../crates/platter-query)             | Read Minecraft Java counts and player lists from the configured game address over UDP                                            |

The modpack and storage workers use [platter-zip](../crates/platter-zip) for bounded ZIP
directory lookups, local record checks and ZIP64 data descriptors. The
file browser checks all entries before publishing. The pack comparison reads
only the root index. It never unpacks the rest of the archive.

The API launches a fixed executable without a shell or inherited environment.
A job receives its input over stdin. Replies use a bounded JSON envelope,
validated again at the [API boundary](../apps/api/src/lib/native.ts). The
storage and registry workers exit after each job, releasing their buffers.
This keeps large registry JSON trees and filesystem walks out of the API's
JavaScript heap. A worker runs with the panel user's filesystem
permissions. Process separation alone provides no filesystem sandbox.

A Modrinth **pack** catalog query accepts up to 12 MiB of input and returns at most 1 MiB.
Only the API contacts the registry. A successful pin records the exact project,
release, Minecraft version, loader and Java choice. The game image downloads
the pack on the next start. The configured pin says what should launch.
Use the console to check what actually launched.

For individual mods and plugins the API passes the raw Modrinth version
response to [the Rust selector](../crates/platter-modpacks/src/jars.rs).
It accepts up to 16 MiB and 8,192 rows. It returns up to 200 eligible
versions in 8 MiB, keeping the installed baseline and latest compatible
stable release in view. Pack and JAR catalog requests share four active
slots and a queue of sixteen.

An optional [file comparison](../apps/api/src/mods/pack-comparison.ts)
resolves both releases from one catalog response. The API streams each body
to `platter-modpacks compare` with backpressure. This command receives only
`TMPDIR` in its environment. The worker verifies the archive digest before
reading the index. It keeps one anonymous temporary file at a time. Limits per
archive are 256 MiB on disk, 4 MiB for the expanded index, 8,192 index records
and 4,096 indexed server files. The API caps the report at 512 KiB. A
disconnect or the three-minute deadline cancels the transfer and worker.

For a single release, `platter-modpacks preview` reuses those archive and
index checks. The 32 KiB result includes totals, loader version and up to
30 direct required mod names. A preview shares the two active review slots
and allows one request per account. It never opens a server directory.
The API accepts only an exact project ID and checked release metadata.

The [override reader](../crates/platter-modpacks/src/compare/overrides.rs)
streams up to 4,096 bundled files, 4 MiB of path data and 256 MiB of expanded
content per archive within an eight-second budget. It counts both copies of
a shadowed file toward those limits. The report compares the effective files
after `server-overrides/` takes precedence over `overrides/`. If either scan is
incomplete, `overrides` is null. The index remains available. A final settings
check rejects comparisons that raced a new pin.

When the operator requests a [local config check](MODRINTH.md#check-local-configuration),
the same transfer produces a [private comparison plan](../crates/platter-modpacks/src/compare/config.rs).
Only the effective `config/` and `defaultconfigs/` overrides qualify. The API
rejects ambiguous host paths and withholds the plan from the response.
The [storage worker](../crates/platter-storage/src/storage/packconfig.rs)
checks up to 512 paths, opening components relative to the server directory.
It hashes at most 512 MiB, allows 12 seconds for reads and reserves another
two seconds to recheck the observed files. The API checks the current server
state, ownership, permissions and storage mount around the read. It returns
counts and path samples. An unusable plan leaves the archive diff intact.

For [server mod checks](MODRINTH.md#check-the-mods-on-disk),
[the pack worker](../crates/platter-modpacks/src/compare/required.rs) derives
a list of up to 2,048 direct, required JARs and their SHA-512 digests. The API
limits the private response to 2 MiB and rechecks server access and the pin.
[The storage worker](../crates/platter-storage/src/storage/packjars.rs)
sets the hashing budget to one second per 48 MiB in the validated plan,
rounded up, with a 23-second minimum and an 86-second maximum. It reserves
two more seconds to recheck metadata. The API allows ten additional seconds
for worker startup and shutdown. The entire review, including the archive
transfer, has a three-minute deadline. A cancelled check retains its slot
until the worker exits. Comparisons and file checks share two slots, with
one review per server.

The optional [extra JAR scan](MODRINTH.md#look-for-extra-jars) adds up to
4,096 other declared paths in 512 KiB of private metadata. The storage
worker compares names using Unicode NFC and lowercase. It reads at most
8,192 directory entries with an extra two seconds before the final
required-file recheck. A missing or ambiguous declaration list leaves the
inventory unavailable. Only counts and up to 30 safe examples per issue
reach the caller. Hashes and the private declaration list stay local.

The [storage queue](../apps/api/src/lib/storage.ts) gives archive jobs,
directory pages and disk walks separate concurrency limits. Two workers can
run in each group. Disk requests for the same path share a scan and reuse
recent results for up to ten seconds. The browser requests 100 rows at a time.
The storage worker filters and sorts before it reads text samples for the page.
An unavailable disk measurement stays distinct from an empty directory.

The [transfer bridge](../apps/api/src/lib/file-stream.ts) reads a bounded JSON
header followed by raw file bytes. Uploads use length-prefixed chunks of up
to 1 MiB. The API sends a final zero-length marker only after a complete
transfer. The Rust worker requires the marker and end of input before publishing
the staged file. Slow transfers have their own limits, separate from the jobs
that prepare configuration files at startup. Mod installations use separate
bounded queues so a slow browser download cannot block recovery of a JAR.

For browser downloads, [the API](../apps/api/src/routes/downloads.ts) issues
a short-lived, single-use grant. A native form POST hands the attachment to
the browser, so JavaScript only handles the grant and a small status receipt.
The API streams the length and bytes from one open handle. The receipt
indicates whether the stream started. It cannot confirm the copy on disk.

For a backup with a saved digest, Rust checks the file before returning
a header. Bounded progress records refresh the idle deadline while the
browser can still cancel preparation. The API requires the expected
digest in the final header, so updating the API alone leaves checked
downloads unavailable until the storage worker is rebuilt. Large files
get a second hash pass during transfer to catch edits to the open file.

For an editor read, the storage worker captures at most 8 MiB under the same
file and directory checks as a download. It hashes complete, valid UTF-8
without NUL bytes. It writes one escaped JSON string through a 64 KiB buffer.
The API validates the metadata and streams that string with backpressure.
It writes the final brace only after a successful worker exit, so an
interrupted read cannot look like a complete JSON response. A truncated
preview or text with replacement characters from invalid bytes is read-only.

The editor submits the SHA-256 revision it originally read. A conditional
save rechecks the bytes and the original file identity before publication.
The browser keeps an unsaved draft until the operator explicitly reloads.
The text limit is 5 MiB in UTF-8, with smaller conditional limits for
`server.properties` (256 KiB) and `.platter/mods.json` (2 MiB).
Multipart uploads have a separate size limit.

For Minecraft, a roster request reads only the files needed by the current
view. Rust projects role and ban information from bounded JSON arrays. A
missing file before first boot means no entries. An unreadable or malformed
file fails the view so stale privileges are never inferred from an empty list.
The same worker selects the last `max-players` and `white-list` entries from
`server.properties`. It includes `rcon.password` only when the API needs to
look up the generated password. Escaped keys or continuation lines route
the request through the full properties parser. Both paths enforce the
256 KiB and 8,192-line limits.

### Publication and recovery

- Backups stream regular files and directories into a compressed tar archive.
  Platter records SHA-256 over the archive bytes. The worker hands the API
  an identity for the synced stage. After checking the game process, the API
  asks Rust to promote that exact file or discard it. Rust rechecks each file
  after streaming it and checks directory metadata after walking each tree.
  Concurrent saves or changes to directory entries can require a retry. A game
  can still change files between reads. Stop it for a consistent backup.
- The [backup inventory](../crates/platter-storage/src/storage/inventory.rs)
  compares database records with directory entries. At most two checks run
  at once, one per server. A writer cancels the active check. Before
  returning the report, the worker rechecks file metadata and the API
  rereads the server and records. An observed change invalidates the scan.
- A manual verification shares an archive worker slot with backups and
  restores. It reads the archive without opening the live directory. Only
  one check per server can run at once. The API rechecks the backup record
  and disk limit before returning the result. A disconnect or shutdown
  cancels a manual check, including one waiting for a slot.
- A restore checks the recorded digest, archive structure and expanded size
  before stopping a live game. The worker checks the archive again as it
  stages files beside the server directory.
  It publishes a completed tree with a same-filesystem exchange on supported
  systems. A failed preflight leaves the original tree in place. On confirmed
  publication, Platter records the archive's last restore time. An older
  archive can also carry a project and release pin for a separate review.
- Manual extraction rejects links and existing destination files. A new folder
  can be published with a single rename. An existing directory may require
  several moves. A crash can interrupt that merge.
- Server deletion takes the lifecycle lock and snapshot guard. The database
  transition to `deleting` requires no pending backups, active backups or
  restores. New claims check the same state. Rust checks both storage trees
  before removing either. Platter retains the database row and port bindings
  until storage cleanup succeeds, so a failed delete can be retried.
- Shutdown drains active jobs within the service's grace period. Startup
  reports interrupted jobs and retained recovery directories. Inspect both the
  current world and retained files before cleaning up or starting the server.

### Minecraft Java player counts

Platter asks RCON for the player list first. When that fails or the reply
is unreadable, the [Query client](../apps/api/src/minecraft/query.ts) can
ask the allocated UDP port. Status and monitoring use the basic Query
packet. A player roster can request names. The API bounds the work to
eight active jobs and sixteen waiting. A single deadline includes the
queue, DNS lookup and both packets. A caller can cancel during DNS. The
slot stays occupied until the lookup returns.

The API reuses an idle Query process for up to 256 checks. Each process
retires after 30 seconds of inactivity. Each request gets a new UDP socket.
One job at a time uses each pipe, with a sequence number on each bounded
reply. A cancellation kills that process before its slot returns to the pool.

The Rust worker receives one numeric address and a random session ID.
A connected UDP socket keeps the client port stable across the challenge
and status exchanges. It ignores replies from other peers and checks the
session. A malformed or incomplete packet cannot prove a server is empty.
Query is unauthenticated. Treat the results as observations.

The [player tracker](../apps/api/src/services/players.ts) keeps up to
500 recent players per server. A partial list can add names. Only a
complete list can close sessions for absent players. A more recent log
event takes precedence over a late reply. Stored sessions from an earlier
game start no longer accumulate playtime. Games with only log sightings
can miss arrivals and departures.

### Console delivery

The Docker driver decodes multiplexed output as bytes arrive. It retains
UTF-8 decoder state per stream and splits long lines at the console limit.
The [log hub](../apps/api/src/orchestration/log-buffer.ts) shares one stream
between viewers and keeps 500 lines for replay. A backlog includes a
`streamId` that identifies the lifetime of its sequence counter.

The [WebSocket route](../apps/api/src/routes/console.ts) limits pending
writes by count and bytes. A stalled connection closes independently of
other viewers. The web client batches live updates, keeps up to 2,000 lines
and flags possible gaps after a sequence jump or a new hub. Save persistent
logs through the container runtime when you need a complete history.

`GET /api/v1/servers/{serverId}/diagnostics` requires `console.read`.
It performs a finite history read with an eight-second budget for container
and worker I/O. The API compares the container identity and run times on
either side of the read. The [log classifier](../crates/platter-diagnostics)
accepts up to 500 lines in 4 MiB of JSON. It returns only a code, line
index and an optional Java release. The [API](../apps/api/src/services/log-analysis.ts)
adds fixed guidance and the source timestamp and stream. It rechecks
access before returning the report. The separate MCP tool includes raw
console evidence for the caller.

[RCON](../apps/api/src/minecraft/rcon.ts) uses a separate pool for player
administration and supported agent commands. Each of the 64 connections
serializes at most 32 active and waiting commands, up to 256 KiB in total.
The decoder joins split UTF-8 sequences and caps each reply at 1 MiB.
Changing the endpoint or password retires the old connection. Commands
left on that connection never transfer to a new one. The default ten-second
command deadline includes time in the queue, connection setup and waiting
for a reply. A command can expire before transmission. If the connection
fails after transmission, Platter reports an uncertain outcome and leaves
any decision to repeat the command to the operator.

On a Compose bridge, connecting to `127.0.0.1` would reach the panel. For a
local Minecraft Java server the [Docker driver](../apps/api/src/orchestration/rcon-relay.ts)
instead attaches to [platter-net](../crates/platter-net) in the game
container's network namespace. It verifies the panel and the running game,
opens the stream and checks that the game's identity and process still match
before sending credentials. The helper connects only to `127.0.0.1:25575`.
The API handles authentication and command framing on that stream.

At most four helpers can launch at once. Pooled connections reuse the same
helper until the endpoint changes, the stream fails or it sits idle. The
helper exits after 60 seconds without traffic and limits incoming game
traffic to 16 MiB between writes. A separate timer releases stalled Docker
streams. [platter-image](../crates/platter-image) packages the static worker
at build time. The panel can load the pinned archive offline.

### Retry advice

An API error may include `error.retryable` when a status code alone gives
the wrong advice. A false value suppresses automatic query retries and the
default retry action. A true value can offer a manual retry without adding
an automatic one. Older clients may infer retry behavior from the HTTP
status alone. Integrations should confirm the result of a write before
repeating it after a timeout.

## Monitoring history

The [collector](../apps/api/src/services/metrics.ts) keeps one waiting
entry per server per metric group. It starts up to 32 Docker stats calls,
four disk measurements and four Java readings at once. Slow targets keep
their slots while other servers move through the queue. The default
intervals are ten seconds for container stats and one minute for disk
and game readings. A busy node can leave gaps in the charts. Java
readings share a connection lookup for the player count and tick rate.
A local stop event discards a pending process reading for that run.

A [Docker reading](../apps/api/src/orchestration/docker-stats.ts) uses
at most 256 KiB for statistics and 64 KiB for a restart check. The
driver keeps counters for up to 1,024 containers. A second sample
from the same boot can measure CPU without waiting for Docker to
produce a pair on each poll. A missing interval leaves a gap in the
CPU series. Platter still saves the latest memory and network readings.
A node reports CPU only when all running games have a measurement.

Node scans share a bounded queue. Each node reserves capacity for its
first group of servers before submitting work. Closing a page releases
the request when nobody else needs the scan. The ten-second deadline
includes the time in the queue.

The [time series store](../apps/api/src/services/timeseries.ts) keeps a
separate `metrics.db`. It flushes buffered readings every ten seconds.
The normal retention periods are three hours for ten-second samples,
48 hours for one-minute buckets and 14 days for five-minute buckets.
A 30-day request returns only the history still available.

Each reading belongs to one tier. The API and MCP choose resolution from the
oldest requested time and fold in newer, finer samples. For custom dates,
bounds apply to stored bucket starts. A partial first bucket uses its first
in-range timestamp. Asking for a finer resolution than the one still stored
can leave a gap. Counts weight the averages across partial buckets.

SQLite indexes samples by resolution and timestamp. Each cleanup transaction
folds and removes the same ordered batch of up to 1,024 rows. The service
yields between batches. An interrupted sweep resumes from the remaining rows
without counting a reading twice. The first open after an upgrade builds the
index once, which can take longer on a large history file.

## 3. Code map

| Location                                                | What to change here                                                                       |
| ------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| [packages/shared](../packages/shared/src)               | Wire schemas, permissions, status transitions, Java compatibility and identifiers         |
| [apps/api](../apps/api/src)                             | Fastify routes, authentication, SQLite access, registry requests and application services |
| [Orchestration](../apps/api/src/orchestration)          | Docker and simulated drivers, container state, metrics and mount checks                   |
| [Game lifecycle](../apps/api/src/services/lifecycle.ts) | Installation, rendering, start, shutdown and recreation                                   |
| [apps/web](../apps/web/src)                             | The dashboard, server pages, file browser, dialogs and query cache                        |
| [Browser tests](../apps/web/e2e)                        | User journeys against a local API with disposable storage                                 |

Run `pnpm setup:dev` after installing dependencies. Rebuild Rust sources with
`pnpm build:native` before an isolated API test. The API locates the executables
in `target/release` relative to the repository or image root.

## 4. People, API keys and MCP

The [MCP server](MCP.md) exposes scoped operations such as reading logs,
inspecting allocations and proposing individual mods. The API checks a caller's
key scopes and server permissions. A proposal records the details shown to the
reviewer. A signed-in operator approves or rejects it through the dashboard.
Approval rechecks the release against current data.

Creating a managed Modrinth server and changing its pack version require a
user session. The version endpoint checks permissions, the expected old pin,
release compatibility and the stopped container before updating the saved
configuration. A pack change leaves the server stopped. See the
[pack guide](MODRINTH.md) and [security model](SECURITY.md).

## 5. Player connections

The allocator reserves host ports on the chosen node. The panel builds player
addresses from the node's public host and those allocations. Where local
multicast is supported, mDNS and Minecraft SRV records can also advertise
friendly names. Across routers, use the actual host and mapped port, or configure
DNS. A reverse proxy for the dashboard handles HTTP and WebSockets. Game ports
need their own routing and firewall rules.

See [deployment](DEPLOYMENT.md) for storage layout, upgrades and recovery.
