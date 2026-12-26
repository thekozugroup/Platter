# Security

This document is written to be useful rather than reassuring. Where a control is strong it says
so and says why; where the boundary is soft it says that too. If you are deciding whether to
expose a Platter instance to the internet, the honest answer lives in the first two sections.

- [Threat model](#threat-model)
- [The Docker socket is root](#the-docker-socket-is-root)
- [Authentication](#authentication)
- [Authorisation](#authorisation)
- [What an AI agent can and cannot do](#what-an-ai-agent-can-and-cannot-do)
- [The mod supply chain](#the-mod-supply-chain)
- [Input handling](#input-handling)
- [Logging and redaction](#logging-and-redaction)
- [Hardening checklist](#hardening-checklist)
- [What Platter does not protect you from](#what-platter-does-not-protect-you-from)
- [Reporting a vulnerability](#reporting-a-vulnerability)

---

## Threat model

**What Platter is.** A control plane with root-equivalent authority over one host, exposing a web
UI, a REST API, a WebSocket console and an MCP endpoint, operated by a small number of people who
mostly trust each other, on a machine that also runs game servers reachable from the internet.

### Adversaries this design takes seriously

| Adversary                                                    | What they get to do                                                                                          | What stops them                                                                                                                                                                                                        |
| ------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Someone on the internet with the URL**                     | Reach the login page, the unauthenticated `/health`, `/ready` and `/info`, and every game port you forwarded | argon2id password hashing, a 10/minute login budget, no account enumeration, closed registration by default, no default credentials                                                                                    |
| **A player on your Minecraft server**                        | Send arbitrary game input; possibly place blocks, run commands you granted them                              | Nothing in Platter is exposed to them. RCON binds to loopback on a local node. Game exploits are the game's problem                                                                                                    |
| **An invited collaborator**                                  | Whatever their per-server permissions say                                                                    | 20 per-server permissions checked on every route and every MCP tool; a server they hold no grant on returns 404, not 403                                                                                               |
| **A leaked API key**                                         | Whatever that key's scopes allow, on whatever servers its owner can see                                      | Scopes fixed at mint time; keys can be given an expiry; keys cannot mint keys, cannot change account security settings, and cannot approve a mod                                                                       |
| **A confused or hostile AI agent**                           | Every MCP tool its key is scoped for                                                                         | No tool installs a file. Destructive tools require an explicit confirmation argument. Every write is audited with the agent's identity                                                                                 |
| **A compromised mod registry, or someone on the path to it** | Serve a different jar than the one a human reviewed                                                          | HTTPS-only downloads from a per-source host allowlist, published checksum verified before the file is moved into place, and a drift gate that re-reads upstream at approval and refuses to install anything that moved |
| **A stolen refresh cookie**                                  | Impersonate a session until it is used once                                                                  | Refresh tokens rotate on every use; replaying a rotated token revokes the entire token family                                                                                                                          |

### Adversaries this design does not stop

Stated plainly, because a security document that only lists wins is marketing.

- **Anyone who can reach the Docker socket.** That is root on the host. See the next section.
- **A malicious mod that a human approved.** Approval is the trust boundary. A jar runs inside the
  game container with that container's privileges; Platter verifies _which_ jar you got, not what
  it does.
- **An admin or owner.** They can read every file on every server, run arbitrary console commands
  and delete anything. There is no Platter-level control above them; the audit log records what
  they did, it does not prevent it.
- **A host-level attacker.** Anyone with a shell on the host reads `platter.db` and the JWT
  secret. Platter's controls stop at that boundary.
- **The game protocols.** RCON is plaintext with no transport security; the Minecraft query
  protocol is unauthenticated. Platter uses them because they are what the servers speak.
- **Denial of service.** Rate limits exist to make credential guessing useless and to bound
  obvious floods. They are not a DDoS defence.

---

## The Docker socket is root

Platter manages game servers by asking the host's Docker daemon to create them, which means it
needs `/var/run/docker.sock`.

**Access to the Docker socket is equivalent to root on the host.** Not "close to root", not
"root within a container". Anyone who can talk to the daemon can run:

```bash
docker run -v /:/host -it alpine chroot /host sh
```

and they are root on your machine, with your filesystem, your SSH keys, your other containers'
data and your `/etc/shadow`. The container's own `USER platter` and `no-new-privileges:true` do
not change this, because the privilege is not exercised inside the container — it is exercised by
asking a root daemon to do something on your behalf.

So the security of a Platter instance is, in practice, the security of its login page. Anything
that gets code execution inside the Platter container gets root on the host.

### When the default is acceptable

Running Platter with the socket mounted is a reasonable choice when:

- The host exists to run game servers, and Platter is its most privileged workload anyway.
- The people with accounts are people you would give an SSH login.
- The panel is not exposed to the internet, or is exposed behind TLS with a strong owner
  password, TOTP enabled, and registration closed.

That describes most self-hosting, and it is why the default `docker-compose.yml` does it.

### When it is not

- **Multi-tenant.** If you sell or lend server slots, an admin account is a root account. Do not
  do this with the default configuration.
- **A shared host.** If the machine does anything else that matters — your mail, your backups,
  another project's data — a Platter compromise takes those too.
- **Compliance.** If you have to answer for what a service can reach, "everything" is a bad
  answer.

### Rootless Docker

In [rootless mode](https://docs.docker.com/engine/security/rootless/) the Docker
daemon runs under an unprivileged user. A process controlling the socket can still
control that user's containers and access the files available to the daemon. Use
a dedicated account and give it access only to the data it needs.

```sh
dockerd-rootless-setuptool.sh install
export DOCKER_HOST="unix:///run/user/$(id -u)/docker.sock"
docker info
```

Verify the actual socket path and use it for `PLATTER_DOCKER_SOCKET`. Both the
daemon and the panel must see `PLATTER_DATA_DIR` at the same absolute path. Keep
the bind mounts in the [Compose file](../docker-compose.yml). Group and user
IDs can differ inside the container. The installer measures the socket group
for fresh installs. For manual deployments, use the
[read-only group check](DEPLOYMENT.md#install-with-docker-compose) and confirm
UID 1001 inside the container can write the data directory.

Rootless deployments may need extra configuration for low ports, resource
limits and storage drivers. [Check the Docker limits](DEPLOYMENT.md#check-docker-resource-limits),
readiness and game port mapping on your host before inviting players.

### Socket proxy

The other mitigation: put a filtering proxy between Platter and the daemon so it can only call the
endpoints it actually uses. `DOCKER_SOCKET` accepts a `tcp://` endpoint precisely so this works.

These are the Docker API surfaces the driver calls, read off
[`apps/api/src/orchestration/docker.ts`](../apps/api/src/orchestration/docker.ts):

| Call                                                   | Used for                           |
| ------------------------------------------------------ | ---------------------------------- |
| `version`, `info`                                      | Node health, CPU/memory capacity   |
| `images/create` (pull)                                 | Installing a server                |
| `containers/create`, `start`, `stop`, `kill`, `remove` | Lifecycle                          |
| `containers/json` (list, filtered by label)            | Reconciliation, orphan detection   |
| `containers/{id}/json` (inspect)                       | Status, exit code, OOM flag        |
| `containers/{id}/stats`                                | The monitoring graphs              |
| `containers/{id}/logs`                                 | Console history and streaming      |
| `containers/{id}/attach`                               | Writing a console command to stdin |
| `containers/{id}/exec`                                 | Disk usage inside the volume       |

With [`tecnativa/docker-socket-proxy`](https://github.com/Tecnativa/docker-socket-proxy) that is
roughly:

```yaml
docker-proxy:
  image: tecnativa/docker-socket-proxy:latest
  environment:
    POST: 1 # required: creating and starting containers
    CONTAINERS: 1
    IMAGES: 1 # required: pulling game images
    EXEC: 1 # required: disk usage
    INFO: 1
    VERSION: 1
    # Everything else stays 0 — notably:
    VOLUMES: 0
    NETWORKS: 0
    SERVICES: 0
    SWARM: 0
    SYSTEM: 0
  volumes:
    - /var/run/docker.sock:/var/run/docker.sock:ro
  restart: unless-stopped

platter:
  environment:
    DOCKER_SOCKET: tcp://docker-proxy:2375
  # and drop the socket bind mount from `volumes`
```

Be clear-eyed about what this buys. `POST: 1` plus `CONTAINERS: 1` is enough to create a
container with a host bind mount, which is enough to become root on the host. A socket proxy
narrows the blast radius of a _bug_ — a path traversal, an SSRF — considerably. It does not
contain an attacker who has full control of the Platter process. **Rootless Docker is the control
that actually changes the outcome; the proxy is defence in depth.**

`DOCKER_SOCKET` is read only when the default node is first created. On an existing install,
change the node's endpoint through the admin UI or `PATCH /api/v1/nodes/:id`.

---

## Authentication

### Passwords

argon2id via `@node-rs/argon2`, at OWASP's 2024 baseline: **19 MiB memory, 2 passes, 1 lane**
([`lib/password.ts`](../apps/api/src/lib/password.ts)). Memory is where the cost falls, because
memory is what an attacker with GPUs cannot cheaply buy. A verify lands near 50 ms — slow enough
to matter offline, fast enough that a login does not feel broken.

Minimum length is 12 characters (`LIMITS.passwordMin`), enforced by the same schema for the API,
the UI and the seed script, so no path can create a weaker account than any other.

**No account enumeration.** A login for an address that does not exist still burns one argon2
verify against a dummy hash, so "unknown email" and "wrong password" take the same time and
return the same `invalid_credentials`. Both are written to the audit log with a `reason` — the
operator can tell them apart; the attacker cannot.

**Rate limits** apply per source address and per route. Login and
registration each allow 10 attempts per minute. The refresh route allows
30 requests per minute, including cold page loads without a cookie. It
accepts at most 10 failed cookie checks per minute and reserves space for
checks still in progress. Creating a key, changing a password and each
two-factor route allow five attempts per minute. The default general limit
is 300 requests per minute. [The limiter](../apps/api/src/plugins/security.ts)
uses `request.ip`. A changing API key or cookie cannot reset that count.

**First setup** creates the first owner and session in one transaction.
If another browser gets there first, a closed installation refuses the
second registration. With registration enabled the next account is a
member. Keep setup private until you have claimed the panel. On an older
installation, review all owners for unrecognised accounts.

### Sessions

The browser keeps a 15-minute access token in memory and sends it as
`Authorization: Bearer`. Platter checks its signature, type, expiry,
account and sign-in on each request. A token from a previous version
without a sign-in identifier must renew before use.

The refresh token is a random 256-bit value. The browser receives it in
an HttpOnly, SameSite=Lax cookie scoped to `/api/v1/auth`, with Secure
enabled in production. Platter stores a SHA-256 digest of each token.
The default lifetime is 30 days after issue.

**Rotation and sign-out.** Each sign-in starts a family of tokens.
Renewing replaces the refresh token atomically. Other tabs can keep
using their unexpired access tokens. Reusing a spent cookie before its
original expiry revokes the whole family, including its access tokens.
The panel removes up to 128 expired records on startup and each minute.

Tabs coordinate renewal using Web Locks or a short IndexedDB lease.
A marker in local storage lets other tabs clear their account and cached
data when the user signs in or out. This coordination depends on browser
storage. An offline sign-out can clear local state without delivering
revocation to the panel. If a device is lost, change your password from
a trusted device and review every API key.

Successful sign-out closes that sign-in. A password change signs out
every device. A self-service change preserves API keys. A password
reset through user administration also removes the account's keys.
Suspension blocks access. Rotating `JWT_SECRET` rejects access tokens
signed with the old secret. A valid refresh cookie can still renew.

An open WebSocket console also expires with its access token. The browser
can refresh and try again. Changes to a collaborator's access close that
user’s console for the affected server on this panel. Account suspension,
deletion and role changes invalidate the user’s open consoles. Platter also
checks the database before dispatching each queued command and during the
five-second status poll. Closing a socket discards commands still in its
queue. It cannot recall a command already delivered to the game.

### Two-factor

TOTP, SHA-1 / 6 digits / 30 seconds — not configurable, because every authenticator app assumes
those and being interesting here only breaks people's phones. Verification accepts one step either
side of now for clock skew.

**Codes are single-use.** The highest time step an account has spent is stored (`lastTotpStep`),
and anything at or below it is refused. Without that, a plain "is this code right" check leaves a
90-second window in which a phishing proxy can relay a code the human just typed. The update is
conditional on the value that was read. Only one login can spend a given code.

Recovery codes are 10 characters from a 30-symbol alphabet (~49 bits each), stored as SHA-256
digests and removed from the array when redeemed. The alphabet excludes I, L, O, U, 0 and 1
because these get read off paper. When prompted for your authentication
code at sign-in, choose **Use a recovery code**. Each code works once.
Redemption and session creation commit together.

A recovery-code sign-in leaves TOTP enabled. The panel has no administrator
control to clear another user's second factor.

[**Host access and offline owner recovery**](DEPLOYMENT.md#offline-owner-recovery)
require a trusted, private terminal and an installation kept offline throughout.
The tool can update only an existing, unsuspended owner. A password reset
requires a fresh authenticator code if TOTP is on. Replacing an authenticator
requires the current password, an unused recovery code and proof from the
new device. Both operations revoke that owner's sessions and API keys and
write an audit event in the same transaction. Keep replacement setup keys
and recovery codes out of terminal recordings. Anyone able to write the
installation's database already controls the panel.

Requesting a TOTP code does reveal that the password was correct. That is unavoidable: a second
factor cannot be requested without admitting the first one passed.

### API keys

Format: `plt_xxxxxxxx.<secret>` — a public prefix and a 256-bit secret.

- The **prefix** is stored in the clear and indexed, so presenting a key costs one lookup. It is
  what appears in audit rows and in the UI; it identifies a key without being one.
- The **whole token** is stored as a SHA-256 digest. Key stretching would buy nothing over 256
  bits of CSPRNG output, and this runs on every authenticated request.
- Comparison is constant-time, and the digest is computed **unconditionally** — an unknown prefix
  and a wrong secret take the same time.
- The plaintext is returned once, at creation, and is not retrievable afterwards.
- Keys may carry an expiry (`expiresInDays`). An expired key returns `token_expired`, not
  `unauthenticated`, so a client can tell "rotate me" from "you are wrong".
- `lastUsedAt` is updated at most once per key per minute, off the request path.

Even an **unrestricted key** cannot create or revoke keys, change a
sign-in email, reset a password, change two-factor authentication or
write to `/api/v1/users`. These operations require a signed-in person.
An unrestricted administrator key can still list and read accounts.
Such keys can also control servers, read game files and change node
or runtime settings. Limit each key to the permissions its client uses.

A scoped key cannot call routes that require a role alone. For example,
the Prometheus scrape returns `403` for a scoped key. Mod approvals and
Modrinth installation have additional sign-in requirements.

If you used an unrestricted administrator key on an older release, review
the **Users** list and audit log for new accounts, password resets and
changed roles. Retire keys you no longer recognise. Revoking one key
does not remove accounts that were created with it.

---

## Authorisation

### Roles

Three, ranked: `owner` (3) > `admin` (2) > `member` (1). Admins and owners see and act on every
server. A member sees only servers they own or have been invited to.

Roles are stored as strings because SQLite has no enums. On the way out, a row whose role is not
in the union throws rather than degrading to `member` — an unrecognised value must not silently
grant _something_.

Admins cannot edit owners or grant the owner role. At least one owner must
remain able to sign in. A suspended owner does not count. A second
administrator must handle an account's deletion or suspension. To change
your own password, use **Account** and enter the current password.

Suspension revokes sign-ins and blocks API keys. Reactivating an account
makes its unexpired keys usable again. A password reset revokes those
keys and sign-ins together. Servers suspended with the account stay
suspended until an administrator reviews them.

### Per-server permissions

Each collaborator has a separate set of grants for each server.

```
server.view      server.update    server.delete
power.start      power.stop       power.restart
console.read     console.write    players.read
files.read       files.write      files.delete
backups.read     backups.create   backups.restore   backups.delete
schedules.read   schedules.write
settings.read    settings.write
ai.use
```

**View server** gives new collaborators `server.view`. It covers status,
resource usage, connection details, installed mods and non-secret settings.
Grant `players.read` separately to share player history. On Minecraft Java
this also exposes the allowlist, operator status, IP bans and ban reasons.
Server responses also hide saved allowlists, ban lists and operator or
admin IDs unless the reader has `players.read` or `server.update`. Someone
who can edit settings needs to see the lists to maintain them. This also
applies to API keys and MCP server resources.

Moderation commands need `console.write`. Console output, files and
backups can also reveal private information independently of `players.read`.

Console WebSockets send live resource figures only with `server.view`.
A console reader can still see any figures a game writes into its own logs.

**Can run it** includes both permissions above, start, stop, restart,
console read and write, file and backup downloads, and schedule and
settings reads. Only grant it to someone you trust with the contents of a
full backup. **Review existing grants after upgrading.** The old **Can
play** preset included `backups.read`. Changing the preset for new invites
does not revoke old grants or keys.

In **Settings**, edit a collaborator’s permissions and save to apply
the whole set. The panel sends the previous set as `expectedPermissions`
on PATCH. A different saved set returns `409` so you can reload it and
review the other changes. A server with unrecognized grants refuses a
replacement. Upgrade the panel or remove that collaborator’s access.

Two rules make this hold up:

- **An unknown permission never widens access.** The column is JSON; a string this build does not
  recognise is dropped on read, and an unparseable column yields the empty set — which denies
  everything. A corrupt row becomes a visible outage rather than a silent grant.
- **No relationship means 404, not 403.** A 403 confirms that the server exists. A malformed
  server id returns exactly the same answer as a real one you cannot see, so probing ids tells an
  attacker nothing. The MCP path follows the identical rule, and it is stated in both files
  precisely so they cannot drift.

**Schedules.** A reader needs `schedules.read` and `console.write` to see
a scheduled command. Only callers with `schedules.write` receive the
conditional revision. Schedule responses include only fixed failure
explanations. Creating, changing or running a task requires the corresponding
action permission in addition to schedule write access.

### API key scopes

API keys use the server permissions above, plus two that have no per-server
analogue: `server.create` and `audit.read`. That reuse is deliberate — a key must not be grantable
something a subuser could not be granted.

Authorisation happens **twice** on every call: once against the key's scopes, once against the
per-server permission the caller's account holds. Scope is checked first, before anything touches
the database, so an under-scoped credential learns nothing about which servers exist. Both
surfaces — REST and MCP — parse scopes through the same `lib/scopes.ts`, because a scope system
only one surface consults is not a scope system.

**Account → API keys** starts with `server.view` and a 90-day lifetime.
Set an expiry appropriate for the integration and rotate the key before
that date. Replace existing keys with broader access than needed. The API
treats an empty `scopes: []` as unrestricted within the account's access.
The panel distinguishes that case from malformed or entirely unknown stored
scopes, which grant no access. A key with only `server.view` cannot retrieve
a player list through REST or MCP.

---

## What an AI agent can and cannot do

An agent is a principal, not an exception. It authenticates with an ordinary API key, is
authorised by the same scopes and permissions a human faces, and is audited by name.

### Can

Create servers, start/stop/restart/kill them, delete them, send console commands, read logs and
search them, read metrics, assemble crash evidence, list and kick/ban/whitelist players, read the
blueprint catalogue, search mods, read mod detail, list installed mods, check for updates, read
addresses, probe reachability, and **propose** a mod.

### Cannot

- **Install, update or remove any file.** There is no tool for it. `mcp/tools.ts` imports only the
  read-only half of the mod service and only `propose` from the proposal service; `applyResolution`,
  `removeInstalledMod` and `approve` — the three symbols that can put bytes on a server's disk —
  appear nowhere in the module. This is enforced by the dependency graph and checked by a test,
  not left to reviewer memory.
- **Act without confirmation on anything destructive.** `delete_server` needs `confirm: true` _and_
  `confirmServerName` matching exactly; `power_server` needs `confirm: true` for stop, restart and
  kill; `ban_player` needs `confirm: true`. Called without them the tool changes nothing and
  returns a sentence describing what would have happened.
- **Escalate.** A session's authority is fixed to one principal when it is created. No tool takes
  an "act as" argument. Presenting a different key against an existing MCP session is refused
  rather than honoured, because session ids travel in headers and end up in client logs.
- **Use a browser session.** MCP accepts API keys only. A JWT is refused:
  ```
  {"error":{"code":"unauthenticated",
            "message":"MCP requires a Platter API key. Send it as X-API-Key, or as Authorization: Bearer plt_…."}}
  ```
  A stolen access token therefore cannot reach the agent surface at all.

### Audited

Every MCP-initiated write records the client, the account and the revocable key:

```json
{
  "action": "server.created",
  "actorName": "docs-check (Owner via key plt_kN4XJjS7)",
  "targetName": "survival",
  "metadata": {
    "via": "mcp",
    "tool": "create_server",
    "apiKeyId": "key_01KZ…",
    "apiKeyPrefix": "plt_kN4XJjS7",
    "blueprintKey": "minecraft-java"
  }
}
```

Of those three identities, the key is the one you can revoke.

---

## The mod supply chain

A mod JAR executes with the game container's privileges. A checksum
identifies downloaded bytes. It cannot establish that a mod is safe. Review
the author and dependencies before approving a change.

### Individual mods and plugins

For Modrinth, the [version selector](../crates/platter-modpacks/src/jars.rs)
checks the project and release IDs, file size, filename, digest format and
CDN path. Release listings consider listed builds. Only an explicit version
lookup can return an unlisted build. A release with ambiguous primary JARs
or missing hashes cannot be selected.

The [installer](../apps/api/src/mods/install.ts) checks HTTPS, credentials,
port and host on the first URL and every redirect. Modrinth files must come
from `cdn.modrinth.com`. CurseForge downloads use `edge.forgecdn.net`,
`mediafilez.forgecdn.net` or `media.forgecdn.net`.

The [Rust worker](../crates/platter-storage/src/storage/jar.rs) accepts
plain JAR filenames directly under `mods` or `plugins`. It stages files
outside the game's bind mount, limits each to 256 MiB, matches a declared
positive size and checks every supplied digest before publication. A missing
size is allowed. A missing checksum is refused. SHA-1 support is for legacy
provider metadata. Prefer a release with a published SHA-512 digest.

Platter records each installation in `.platter/mods.json`. A retry verifies
existing dependencies against the provider, the manifest and the actual files.
An update or removal stops if a local edit changed a tracked JAR. If you edit
the manifest by hand, preserve its structure and ensure each project and path
has a single owner. Take a backup first.

### Recovering an interrupted change

A JAR and its manifest are separate files. On a confirmed manifest failure,
Platter tries to undo the JAR change without replacing newer edits. If it
cannot confirm which write succeeded, it keeps the recovery files and
reports the problem. If an update or removal fails after Platter has copied
the previous JAR, it keeps that verified copy whenever it can no longer verify
the live file. Platter leaves concurrent edits intact. Before retrying, check
the folder named in the API warning. Each saved JAR may use up to 256 MiB
outside the game folder.
A sudden shutdown can also leave temporary directories.

1. Keep the affected game stopped. Save an independent copy of the game files,
   the manifest and any retained directories in the parent `servers` folder.
2. In a `.platter-jar-*` folder, `operation.json` identifies the server,
   relative filenames and expected digests when available. A staged
   `mods/` or `plugins/` copy may contain the previous JAR. A worker
   interrupted during removal may instead leave a single file named `file`.
3. Compare checksums with the manifest and a known backup. A
   `.platter-write-*` folder can contain unfinished data or a displaced file.
   Directory names alone do not establish which version to use.
4. Restore a consistent set of files before startup. Check for duplicate
   versions of the same project. Only discard retained copies after a
   successful recovery.

A **Modrinth modpack** follows a separate path. Platter verifies the selected
release metadata and pins its ID. The [Rust selector](../crates/platter-modpacks/src/catalog.rs)
requires a listed release and a CDN path matching the project, build and
filename. For older paths it accepts an unambiguous release number. A registry
mirror must include the release status and project type. Missing or unknown
project types also block individual JAR installs.
The Minecraft image downloads and installs
the pack on start. See [pack recovery](MODRINTH.md#recover-from-a-broken-update)
for the difference between a file restore and a version change.

**Daily checks** are optional. Only the server owner and panel administrators
can manage them or see their results, using a signed-in browser. The panel
records the account, server, project and release IDs, Minecraft version and
loader for each enabled check. Public metadata requests include the Modrinth
project ID. The registry also sees the panel’s outgoing IP and user agent.
Platter keeps the latest bounded summary, checks authorization again before
requests and discards results after a change of access or pin. Suspending
the author or owner in Users pauses checks. Losing administrator access
pauses checks that person enabled on other people's servers. Review the
current pin before resuming. See [daily checks](MODRINTH.md#check-a-pack-daily).

**Compare pack files** contacts Modrinth only after an operator requests a
comparison. The panel checks both exact release IDs and published sizes. It
restricts each archive to the matching project and version on
`cdn.modrinth.com`, refuses redirects and verifies SHA-512 before parsing the
index. It never follows download URLs from inside a pack. For bundled server
overrides the Rust worker checks ZIP headers, sizes and integrity while
streaming file contents into SHA-256. It returns paths and change counts.
It never extracts those files to the game directory. The same-path JAR
and `server.properties` warnings come from the two releases. They
require no extra request or read of local settings. A matching archive
digest confirms the registry's bytes.
Only run packs from authors you trust.

**Check server mods** uses the same registry restrictions for the current
release. It also requires `files.read`. The worker accepts direct JAR paths
under `mods/`, rejects links and limits total expected bytes. On Linux it
also checks mount boundaries. The report covers indexed files that Platter
could check. A missing file may reflect the image's exclusion rules.

An explicit [extra JAR scan](MODRINTH.md#look-for-extra-jars) lists
filenames in `mods/` without reading the contents of additional files.
The API accepts no caller-supplied paths. It checks file access again
after the scan. Reports use `Cache-Control: no-store`. Anyone who can
read server files may already see these names in **Files**.

The worker also reads the installer's `.modrinth-modpack-manifest.json`
under the server root. The worker treats it as untrusted, reads up to 1 MiB,
ignores any paths inside it and reports only whether the release ID matches,
differs, is missing or is unavailable. That record can be stale or edited.
Read [Check the mods on disk](MODRINTH.md#check-the-mods-on-disk) before
deciding whether to change anything.

Platter keeps one startup record per server for the configured Modrinth
pin. The record contains timestamps, a container identifier and fingerprints
of the pin, Java and memory settings, and an observed loader version when
available. It does not store console content. A running loader comparison
requires `console.read` and the same Docker container and start time.
Game logs are untrusted. A mod can imitate a loader message. Use the
[comparison](MODRINTH.md#check-the-mods-on-disk) to investigate a mismatch,
never as proof that a release is safe to run.

### The human approval gate

An agent's proposal is a record, not an action. Two rules make the gate mean something:

**1. A proposal snapshots what the reviewer will be shown.** The full project detail, the chosen
version and the resolved dependency plan are stored at proposal time. If the approval screen
re-fetched from upstream, an attacker who could influence the registry between proposal and
approval would decide what the human reads.

**2. Approval re-reads live state and refuses to install anything that moved.** On approve,
Platter drops the provider cache, re-fetches the project and version, re-resolves dependencies
against the server _as it is now_, and diffs the fields that decide what code runs: checksums,
download URL, filename, dependency set, loaders, game versions, and every jar the plan would
actually write. Cosmetic changes — a renamed project, a new icon — deliberately do not trip the
gate, because a gate that fires on cosmetics is one reviewers learn to click through.

Here is that gate firing, from a real approval after the upstream file hash was changed behind
Platter's back:

```
POST /api/v1/servers/srv_…/proposals/mpr_…/approve   →  409 Conflict

{
  "status": "changed",
  "changes": [
    { "field": "plan",   "material": true,
      "before": "modrinth:gvQqBUqZ → mods/lithium-fabric-0.15.4+mc1.21.1.jar (N08Z8wog, 182064b00e63…)",
      "after":  "modrinth:gvQqBUqZ → mods/lithium-fabric-0.15.4+mc1.21.1.jar (N08Z8wog, 000000000000…)" },
    { "field": "sha512", "material": true, "before": "182064b00e63…", "after": "000000000000…" },
    { "field": "sha1",   "material": true, "before": "7d82a004403b…", "after": "111111111111…" }
  ],
  "digest": "62402b410f2068e0e5af86c9b86ad1fc20dd783e4d677dfacc88ad366dfa06ed"
}
```

**Nothing was installed.** The proposal is flagged with `driftDetectedAt`, and approving requires
passing the _new_ digest back as `acknowledgedDigest` — which is the reviewer stating, in the
protocol, that they read what changed. The dependency plan is part of the signed set for a
specific reason: a dependency pinned to `*` re-resolves at approval time, so without it a
dependency that published a new jar between propose and approve would install silently with
`changes: []`.

Approving requires `files.write` on the server — never `ai.use`, which is all proposing needs.
That separation is what lets you hand an agent the ability to suggest without the ability to
change anything.

### What this does not do

It verifies **identity**, not **intent**. If the jar you approved is the jar the registry
published, and the registry's account was compromised such that the _original upload_ was
malicious, every check above passes. Read the licence, the source link, the maintenance history
and the download count before approving — that is why `get_mod` returns all of them and why the
review screen shows them.

---

## Input handling

Notes on the paths where untrusted input meets something dangerous.

**File manager.** The API rejects absolute paths, parent traversal and NUL
bytes. For reads it resolves links and verifies the result stays under the
server root. The Rust worker opens the resulting path one component at a time,
rejects links at open time and reads from the same file descriptor after
checking its type. Uploads and blueprint files use a private staging directory
beside the server tree. An incomplete or oversized upload cannot publish.
Creating a file refuses to overwrite a name claimed by another writer.

**Bedrock addresses.** Changing the advertised IPv4 address can redirect
players. It requires `server.view`, `server.update` and `settings.write`
and the current settings revision. Enabling TCP on an existing server
also requires a signed-in browser session and confirmation of the UDP
port number. The reachability check uses the configured node as its
target. It never dials the address from a game's settings. Check the
[firewall and port rules](DEPLOYMENT.md#set-up-bedrock-networking)
before enabling access from outside your LAN.

**Java save metadata.** `GET /servers/:id/world-version` accepts no file
path. It requires both `server.view` and `files.read`. Platter checks access
and stopped state on both sides of the read and discards the report if
the server changed. The Rust worker checks directory and file identity,
refuses links and nested mounts, and reads at most 256 KiB of server
properties and 2 MiB of compressed save metadata. Expansion stops at 8 MiB
with limits on nesting and tag count. Only version numbers and read
status leave the worker. Treat them as untrusted hints.

**Browser downloads.** A signed-in user can request one download for a
specific file or archive. The API ties the grant to the sign-in, server and
target. It stores a digest of the proof and limits its lifetime to 30
seconds or the remaining access-token lifetime, whichever is shorter.
The browser sends the proof in a form body. A status ID alone grants no
access. When the browser omits Fetch Metadata, an additional short-lived
HttpOnly cookie binds the request to that browser. Cross-site submissions
with Fetch Metadata are rejected.

The API consumes the grant once. After that, a checksum check can keep
the receipt open for up to an hour. The issuing sign-in can read progress
or cancel preparation. These status requests never renew the one-use
proof. A renewed session can present a fresh access token when polling.
The API checks access again after preparation, including on direct GETs
using API keys. Sign-out cancels pending checks for that session.
Transfers already handed to the browser can finish. Do not log request
bodies at the proxy.

**Server deletion.** Platter checks the data and backup directories before
removing their contents. Rust opens directory components without following
symlinks. It refuses linked server roots, nested filesystems and trees
deeper than 128 levels. Within a tree, it
can unlink a symlink itself without opening the target. Linux also checks
mount boundaries to catch same-device bind mounts. A failed cleanup can
leave a partial tree. See [retrying deletion](DEPLOYMENT.md#if-server-deletion-stops-partway-through).

**Archive imports.** The Files tab accepts tar, gzip-compressed tar and
unencrypted single-disk ZIP files. ZIP imports support stored or deflated
members with UTF-8 paths. The Rust worker checks record boundaries, expanded
sizes and CRCs, rejects links and special files, and stages output outside
the server. Extraction stops on an existing file. Keep extra space for
staging and use a fresh destination. Importing a ZIP does not run or
authenticate its contents. Only import files you trust. Backup restores use
the panel's own tar format and recorded SHA-256 digest.

**Console commands.** A command may not contain a newline. Container stdin is line-oriented, so a
second line would be a second command that nothing authorised and nothing audited. Every command
is written to the audit log with the caller's identity.

**Console diagnostics.** The panel's log check and MCP `diagnose_crash`
require `console.read`. MCP can return raw log text, including chat,
credentials accidentally logged by a game and instructions written by a
player or plugin. Keep clients from acting on log text automatically.
Earlier versions also returned resource figures with log access alone.
Check for keys relying on that behavior. Current resource readings and
configured limits require `server.view` as well.

**MCP log filters.** `get_logs` and `search_logs` run caller-supplied JavaScript
regular expressions in dedicated worker threads. Each panel process allows two
at once and caps the pattern at 200 characters. Workers receive a bounded
window of 500 lines and an empty environment. A five-second startup deadline
and a separate 250 ms matching deadline keep a slow search off the API event
loop. Results identify partial scans.

**Backup storage checks.** `backups.read` permits a read-only inventory of
one server's Platter archives and partial files. The Rust worker checks known
records directly before scanning up to 4,096 directory entries. It considers
up to 512 additional archive names and shows up to 128 issues. A limit
produces an incomplete report. Linked files and special files are unsafe.
Reports omit unrelated names and file contents. A later change on the host
can invalidate the result. See [Check backup storage](DEPLOYMENT.md#check-backup-storage).

**Backups.** Anyone with `backups.read` can check a completed archive while
the game runs. Rust checks the recorded SHA-256 and size, rejects unsupported
entries, links, unsafe paths and incomplete data, and enforces the expanded
size limit. The result describes that read. Platter repeats the check before
stopping a running game for restore, then verifies the archive again as it
stages the files. The worker exchanges the staged tree with the server
directory on a supported local filesystem. For rotation and deletion, it
opens each directory without following links and removes only a regular,
single-link archive inside the opened backup directory.

For downloads with a recorded SHA-256, Rust hashes the compressed bytes
before sending a success header. It keeps up to 64 KiB in memory. For
larger archives it reads the same open file again during transfer and
withholds the last 64 KiB until the digest matches. A late change can
still lead to a short file. [Check the downloaded copy](DEPLOYMENT.md#verify-a-downloaded-backup)
even if the browser reports success. Older archives with no digest lack
this protection. [Verify archive](DEPLOYMENT.md#check-a-server-backup)
also checks archive structure on the server.

A checksum detects damage. An attacker who can replace the archive and the database can replace
the recorded checksum too. Maintain an independent, access-controlled copy.
If an interruption leaves a `.platter-restore-*` directory, inspect both trees
before removing anything. A game running during backup may change several
files between reads. For a consistent world, stop it first.

**Request ids.** A client-supplied `X-Request-Id` is echoed into responses and logs, so it is
constrained to `[A-Za-z0-9._:-]{1,128}`; anything else is replaced with a generated id. An id is a
correlation handle, not a place to inject newlines into your log stream.

**Response headers.** Helmet sets a CSP with `default-src 'self'`, `frame-ancestors 'none'`,
`object-src 'none'`, and HSTS in production. CORS defaults to same-origin only; there is no
wildcard path, because reflecting arbitrary origins with credentials enabled is a session-theft
hole. `script-src` includes `'unsafe-inline'` — the Swagger UI at `/docs` injects its initialiser
inline — which is a genuine weakening of the XSS defence, bounded by the same-origin default on
everything else. If you would rather not carry it, block `/docs` at your reverse proxy; the API
does not need it.

**Minecraft player data.** The API uses a generated RCON password only
when a live operation requires it and the server has no configured value.
Player responses exclude the properties text and password. The properties
file itself can contain secrets. Treat file access, backup downloads and
restore permissions accordingly. RCON sends credentials in plaintext.
Keep its port on a trusted local interface.

The [Compose RCON helper](DEPLOYMENT.md#private-rcon-in-docker) runs as
`1001:1001` with a read-only filesystem, no Linux capabilities, no mounts
and Docker logging disabled. The password travels over the attached stream.
The helper shares the game's network namespace, so trust the game image
and anyone who controls its processes. The panel checks the helper archive's
size and SHA-256 against metadata shipped in the same panel build, and asks
Docker for an exact image ID. This relies on your trust in the panel image
and the Docker daemon.

**Body limits.** 2 MiB for JSON. File uploads bypass it and stream through multipart with a 2 GiB
per-file ceiling.

---

## Logging and redaction

Redaction is configured once, in [`logger.ts`](../apps/api/src/logger.ts), rather than at each
call site — credentials reach a logger through more routes than you expect: a validation error
echoing a body, a request log, a driver error carrying its own headers.

**Always redacted** (replaced with `[redacted]`, never merely omitted):

```
req.headers.authorization      req.headers.cookie      req.headers["x-api-key"]
res.headers["set-cookie"]
password   newPassword   currentPassword   passwordHash
token      accessToken   refreshToken
totpSecret recoveryCodes
*.password *.token       *.passwordHash    *.totpSecret
```

**What the audit log records.** 39 action types across auth, users, servers, files, backups,
schedules, nodes, API keys, AI and settings. Each row carries the action, actor id and _name_
captured at write time (so the entry still names them after the account is deleted), target type
and id and name, action-specific metadata, source IP, user agent, and a timestamp. Metadata is
capped at 8 KiB and clipped rather than rejected — an audit row is evidence, not a document.

Failed logins are recorded with a reason (`unknown_email`, `bad_password`, `bad_totp`,
`suspended`). API key creation records the exact scope list granted. Every MCP write records the
tool, the key id and the key prefix.

**Writing an audit row never fails an action.** If the write throws, it is logged loudly and the
action still succeeds — telling a user their deletion failed when it did not is a lie that
provokes a destructive retry. A dropped entry is a monitoring problem, not a correctness one.

**Read access to the audit log** needs authentication, and an API key needs the `audit.read`
scope. What you then see is scoped by role rather than by a gate: an admin or owner sees every
entry, and a member sees only entries targeting servers they own. Export (`/audit/export`) follows
the same rule and streams newline-delimited JSON rather than buffering.

**What is not redacted, and you should know it.** Server config variables marked `password` in a
blueprint (RCON passwords, admin passwords) are stored in the database in plaintext, because the
game needs them as environment variables. They are redacted in every API response — `get_server`
returns `[redacted]` and lists the affected keys in `redactedVariables` — but anyone with the
database file has them. Console output is not scrubbed: if a player types a password into chat, it
is in the log buffer and in the container's logs.

---

## Hardening checklist

In rough order of how much each one buys you.

1. **Do not expose port 8080 to the internet.** Put it behind TLS on a reverse proxy, or behind a
   VPN/Tailscale, or leave it on the LAN. See [DEPLOYMENT.md](DEPLOYMENT.md#reverse-proxy-and-tls).
2. **Claim the instance immediately.** A fresh install has no accounts and the first account
   created becomes owner regardless of `REGISTRATION_ENABLED`. Do not leave that window open on a
   reachable port.
3. **`JWT_SECRET` from `openssl rand -base64 48`,** in a `.env` that is `chmod 600` and not in
   git. If the secret leaks, rotate it, change affected passwords and review API keys.
4. **Enable TOTP on every owner and admin account.** This is the single largest per-account win.
5. **Leave `REGISTRATION_ENABLED=false`.** Invite people; do not let the internet enrol itself.
6. **Rootless Docker**, or failing that a socket proxy. See [above](#the-docker-socket-is-root).
7. **Scope every API key, and give it an expiry.** A key for a monitoring scrape needs nothing but
   admin read; a key for an agent needs `server.view`, `console.read` and `ai.use`, not
   `server.delete`.
8. **Give collaborators subuser grants, not admin.** Admin is global and sees everything.
9. **Set `TRUST_PROXY`** if and only if a proxy you control sets `X-Forwarded-For`. Without it
   every rate-limit bucket and audit row records the proxy's address, so one attacker exhausts the
   login budget for everyone; with it set wrongly on a directly exposed instance, the address is
   attacker-controlled.
10. **Do not forward RCON.** Platter binds it to loopback on a local node for you; do not undo
    that at the router.
11. **Back up `platter.db` and `.env` together.** See
    [DEPLOYMENT.md](DEPLOYMENT.md#backing-up-platter-itself).
12. **Read the audit log occasionally.** It is there to be read.
13. **Keep the image current.** Game images are pinned per blueprint and updated by upgrading
    Platter.

---

## What Platter does not protect you from

Repeated at the end because it is the part people skip.

- Docker socket access is root on the host, and no configuration inside Platter changes that.
- An owner or admin account is unbounded within the panel. The audit log is a record, not a
  restraint.
- An approved mod runs with the game container's privileges. Approval is the trust boundary.
- RCON and the game query protocols have no transport security; game protocol exploits are the
  game's problem.
- Rate limits are anti-credential-stuffing, not anti-DDoS.
- Anyone with the database file has your servers' configured passwords.
- There is no secret management, no HSM, no envelope encryption. `JWT_SECRET` is an environment
  variable and `platter.db` is a file.

---

## Reporting a vulnerability

**Do not open a public issue.**

Report privately through GitHub's [Security
Advisories](https://github.com/thekozugroup/Platter/security/advisories/new) on the repository,
which creates a private thread visible only to the maintainers.

Please include:

- What an attacker can do, and what they need to already have (an account? a valid API key? LAN
  access?).
- Steps to reproduce, ideally against a `DEFAULT_NODE_DRIVER=mock` instance so nothing real is
  touched.
- The commit or image tag you tested.
- Your assessment of severity, and why.

What to expect: an acknowledgement, a fix or an explanation of why it is working as intended, and
credit in the release notes unless you would rather not have it. Please give a reasonable window
before disclosing publicly.

**Out of scope**, because they are documented properties rather than bugs:

- "The Docker socket gives root on the host." Yes — see [above](#the-docker-socket-is-root).
- "An admin can read every file." Yes, that is what the role is.
- "An approved mod can do anything." Yes. Approval is the trust boundary.
- "Rate limits do not stop a distributed flood." Correct, and not their purpose.

In scope and genuinely wanted: anything that lets a caller act beyond their scopes or permissions,
any path that installs a file without a human approval, any way to read another user's servers or
secrets, any escape from the file-manager sandbox, any way to reach the MCP surface with a browser
session token, and anything that makes an audit entry wrong about who did what.
