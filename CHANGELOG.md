# Changelog

Notable changes to Platter. This file is written for someone deciding whether to install or
upgrade, so it says what changed and what it means rather than listing commit subjects.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and Platter uses
[semantic versioning](https://semver.org/spec/v2.0.0.html). Before 1.0, minor versions may
change behaviour — the entry will say so.

## [Unreleased]

> [!WARNING]
> **Terraria operators** should [check for saves in a separate Docker volume](docs/DEPLOYMENT.md#recover-existing-terraria-worlds)
> before restarting or replacing an existing container. Backups of the host
> directory alone can miss worlds in that volume.

> [!WARNING]
> **Bedrock operators** should [review the game port](docs/DEPLOYMENT.md#set-up-bedrock-networking)
> before starting or restarting a server. `LATEST` now needs TCP and UDP
> on the same number and an explicit IPv4 address. Older assignments stay
> UDP-only until you enable TCP. Platter blocks incompatible launches
> and hides the player address until setup is complete.

> [!WARNING]
> Never forward RCON or the Palworld REST API to the internet. Check existing
> [administration port rules](docs/DEPLOYMENT.md#forwarding). Palworld's
> REST port moves to game-host loopback on the next start through Platter.

> [!IMPORTANT]
> [Review collaborator and key permissions](docs/SECURITY.md#per-server-permissions).
> The old **Can play** preset included backup downloads. Existing grants
> stay in place. New invitations and keys created in the panel start with
> `server.view`. Player records and MCP `list_players` now require
> `players.read`. Replace scoped keys that need those records.

> [!IMPORTANT]
> Review **Users** after upgrading. Two simultaneous registrations on an
> empty installation could both receive the owner role. The fix applies
> to new sign-ups. Existing accounts keep their roles. Reload open tabs
> after the update to use the new [session checks](docs/SECURITY.md#sessions).

> [!IMPORTANT]
> [Review unrestricted administrator keys](docs/SECURITY.md#api-keys).
> Older versions allowed them to create accounts and reset passwords.
> The Users API now requires an administrator session for writes.
> Sign in to change your email, too. Check scripts that send these
> requests. At least one unsuspended owner must remain.

### Added

- [Check Docker resource limits](docs/DEPLOYMENT.md#check-docker-resource-limits)
  in Nodes. Platter flags missing resource controllers and hides readings
  that Docker may have taken from a shared host cgroup. Earlier history
  stays in place. Live requests share work when several people open the
  same server or node. Console statistics now require `server.view`.
- [Check the saved Minecraft version](docs/DEPLOYMENT.md#check-a-minecraft-java-save)
  in Backups or a Modrinth review. A stopped Java server can warn you if
  its primary save is newer than the configured game.
- [Check recent logs](docs/DEPLOYMENT.md#check-recent-logs) from Console.
  The report lists common startup and runtime messages. Docker memory
  kills and exit 137 are reported separately. The MCP `diagnose_crash`
  tool uses the same Rust classifier. A failed plugin load no longer
  suggests restoring a world.
- [Offline owner recovery](docs/DEPLOYMENT.md#offline-owner-recovery)
  uses a private terminal on the Linux host. An existing owner can reset
  a password or replace a lost authenticator with the required proof.
  Both operations revoke that owner's sessions and API keys and record
  the change in the audit log.
- Choose a [local Counter-Strike 2 image](docs/DEPLOYMENT.md#counter-strike-2-with-a-dedicated-panel-user)
  built for the panel's UID and GID. Platter checks it before replacing an
  installed container.
- Use Minecraft Java player actions from the Compose panel with
  [private RCON](docs/DEPLOYMENT.md#private-rcon-in-docker). A small Rust
  helper connects inside the local game container's network namespace.
- Enable [daily Modrinth checks](docs/MODRINTH.md#check-a-pack-daily) for a
  pinned release. Owners and administrators can see the latest result on
  the dashboard. The server stays on its configured release until someone
  reviews and stages a change.
- Search Modrinth for Minecraft Java modpacks, paste an exact version link,
  review compatible releases and stage a pin while the server is stopped.
  [Check a page of servers](docs/MODRINTH.md#check-several-servers) with
  one catalog lookup per project, even when versions differ. Compare indexed
  files, loader versions and bundled overrides while players are online.
  [Review warnings](docs/MODRINTH.md#compare-pack-files) for changed JARs
  that keep the same filename and packs that supply or remove
  `server.properties`. Platter discards the comparison if the configured pin changes.
  Backups record the configured pack version. Review it after restoring files
  and see the last confirmed restore time on each archive.
- Preview a release before creating a server. Review required mods, optional
  file sizes and bundled overrides without installing the pack.
- [Look for extra JARs](docs/MODRINTH.md#look-for-extra-jars) that an
  update or a merged restore may have left in `mods/`. The optional
  filename scan keeps intentional local additions in place.
- Read [Modrinth release notes](docs/MODRINTH.md#read-the-releases-you-would-skip)
  for the target and skipped stable releases. Review migration steps while
  the current version is still running, even for large packs.
- Opt in to **Check server config files** when comparing two Modrinth
  releases. See missing files, local edits and conflicts before updating.
- Compare the configured Modrinth release with required JARs in the server's
  mods directory. Review missing files and checksum differences without
  stopping the game. The installer can omit some mods intentionally.
  A separate [installer record check](docs/MODRINTH.md#check-the-mods-on-disk)
  can flag a different release even when every required JAR matches.
  Review the last start attempt, observed readiness and changes to Java or
  memory settings. With console access, check the running loader against
  the release when a matching startup log is available.
- Use **Check storage** in Backups to find missing or unfinished files,
  archives without records and size mismatches. It works with the game online.
- Choose **Verify archive** in Backups to check a copy without stopping
  the game. The result includes the check time, entry count and expanded
  size. Restores also check the archive against the server's disk limit
  before stopping a running game.
- Download worlds and backups through the browser's download manager. The
  panel no longer buffers the entire file in JavaScript. For backups with
  a saved checksum, Platter checks the file before sending it and checks
  large transfers again as they stream. You can cancel preparation. Use
  **Download details** to [verify your saved copy](docs/DEPLOYMENT.md#verify-a-downloaded-backup).
  When upgrading from source, rebuild the Rust workers with the API.
- Check individual mods in batches. Platter reports unavailable releases
  and lets you continue past the first 60 installed mods.
- Prepare files before a server's first start. Search and page large directories,
  confirm upload replacements and extract ZIP or tar archives into a new directory.
  If a file changes during editing, the browser keeps your draft so you can
  copy it before reloading.
- Run `pnpm setup:dev` on a fresh checkout for a private local mock installation.

### Changed

- [Monitoring](docs/DEPLOYMENT.md#check-docker-resource-limits) opens on memory.
  If a CPU reading needs another sample, memory and network measurements
  stay available. **API and MCP clients** must handle `cpuPercent: null`,
  including on the console socket and in node capacity responses.
- Modrinth archive checks now flag exact NeoForge builds that target a different
  Minecraft version from the index. The panel remembers verified mismatches for
  the current process and blocks attempts to pin the same archive and settings.
- Console copy restores keyboard focus and text selection when a browser needs
  the clipboard fallback.
- New keys created in **Account → API keys** expire after 90 days by
  default. Pick another lifetime or **No expiry** before creating the
  key. Existing keys and the API's default lifetime stay unchanged.
- Nodes with servers assigned keep their Docker endpoint and driver.
  [Reconnect the original daemon](docs/DEPLOYMENT.md#ready-returns-503-with-no-configured-node-is-reachable)
  if its socket moves. Changing the public host is still supported.

- Review [Valheim schedules, Rust updates and Don't Starve Together shutdown](docs/DEPLOYMENT.md#game-container-settings)
  before the next start. Valheim keeps disabled schedules empty. Rust uses
  the launcher's numeric flags and Don't Starve Together has up to 12
  minutes to shut down.
- Schedules now show backups in progress and report the outcome when the
  job ends. After a restart, check any run with an unknown outcome before
  retrying it. Failed automatic backups have a separate retention limit.

- Server deletion now checks both storage directories before removing
  files. If cleanup fails, fix the storage issue and retry deletion. A
  separate copy is still essential for any world you want to keep.
- The live console processes fragmented Docker logs incrementally. It limits
  pending writes per connection and batches screen updates during bursts.
- Minecraft player lists read roles and routine server settings together.
  Busy RCON connections now reject excess commands before sending them.
  A change of password closes the old connection, even when both passwords
  have the same length.
- The MCP `diagnose_crash` tool now requires `server.view` for memory
  and disk figures. Log access alone still allows a report with null
  resource values. Long console lines no longer push later errors out of
  a short history read.
- MCP log searches run regular expressions in isolated workers with a time
  limit. Large results report when a scan or response was cut short.
- Rust workers handle pack metadata, log checks, Minecraft Query, file
  transfers, disk usage, backups and staged restores. A source build now needs Rust 1.88 or newer and Node.js
  22.13 or newer. The Docker build includes both toolchains.
- Fresh installations bind the panel to loopback. The installer checks Docker
  socket access and shared storage before reporting readiness. Upgrades verify
  the existing data directory. Managed restarts check the original storage
  marker and database before migration. Release instructions pin the installer
  and image together.
- Back up the whole installation before upgrading. The database migration adds
  optional pack IDs and restore timestamps to backups. Existing archives
  keep their previous contents.
  A restore needs space to stage the destination tree on the same filesystem.

### Fixed

- [Minecraft Query](docs/DEPLOYMENT.md#player-counts-without-rcon)
  uses one UDP socket per check and reuses idle Rust workers between checks.
  The Players page flags incomplete lists and unavailable commands.
  Late replies no longer overwrite newer history, and log messages quoting
  a join or departure no longer change the roster.
- Editing [server settings](docs/DEPLOYMENT.md#save-server-settings) in
  two tabs now stops a stale save and keeps your draft. Changing one
  resource limit preserves the others, including large disk allocations.
- Starting or reinstalling an existing server stops if its game folder
  is missing. [Check the data mount](docs/DEPLOYMENT.md#game-storage-is-missing-or-changed-during-setup)
  before trying again. Docker will no longer create an empty bind source.
- Restoring a missing game folder now publishes the files together.
  A failed restore can no longer leave an empty directory that looks
  ready to start.
- Signing out invalidates that browser’s access tokens, open consoles and
  pending downloads. Password changes sign out every device. Modrinth file
  checks and version changes now verify the current sign-in after a transfer.
- Tabs coordinate refreshes and clear cached account data on a switch.
  Routine page reloads have a separate budget from rejected credentials.
- Sign in with a saved two-factor recovery code if your authenticator is
  unavailable. Simultaneous requests can spend a code only once.
- Rust copies and verifies installed JARs during updates. If an update
  fails and the original has changed or disappeared, Platter keeps the
  verified copy for recovery.

- Saved allowlists, bans and operator IDs now require `players.read` or
  `server.update` to view in server settings, including through MCP.
- A server can no longer reserve ports on a different engine if its
  selected node changes while Platter checks capacity.

- Require a deliberate **Create server** action. Previously, clicking Next
  on a valid form could also create and start a server.
- Recheck open console permissions and discard queued commands when the
  viewer loses access. Expired console sessions now reconnect with a fresh
  token when the browser can obtain one.
- Check [Factorio saves](docs/DEPLOYMENT.md#factorio-saves) before
  startup. An uploaded world takes precedence over automatic generation.
  Move interrupted `.tmp.zip` files aside before restarting.
- Warn in the editor when the blueprint will replace a file on startup.
  Simultaneous saves of one revision report a conflict to the other editors.
- Discard queued commands when a private RCON connection stops responding.
- Recheck account access and grants after Modrinth downloads and storage
  checks. A collaborator who loses access during a lookup can no longer
  save a new pin or receive a private file report.
- Read-only game consoles now show logs without offering commands. Scheduled
  commands, MCP and WebSocket input respect the same game capabilities.
- Require a confirmed game exit before replacing a container. Satisfactory
  must pass its API health check before the panel reports it as running.
- Distinguish player ports from private services in Network. Platter refuses
  to launch with a conflicting private port instead of opening it to the LAN.
- Satisfactory now shares a port number between Game (UDP) and Server API
  (TCP), with a separate TCP port for messaging. [Check older allocations](docs/DEPLOYMENT.md#satisfactory-ports)
  before the next start. Changing either shared port updates both while stopped.
- Project Zomboid uses UDP 16262 inside the container for direct connections.
  Palworld, Valheim, Satisfactory, Enshrouded and Factorio use the panel's
  non-root user and group IDs for shared game storage when available.
- The file editor streams large previews from Rust. Incomplete transfers fail
  without presenting partial text as a successful read.
- File selection actions stay above the phone navigation bar. Repeated input
  while Compress is busy no longer creates multiple archives in that folder.
- Force-stop cancels earlier queued starts, including restarts that were
  checking storage. A subsequent deliberate start can still proceed.
- Keep the game's original working directory so relative launch scripts work.
  Bind Terraria storage at the volume declared by the image. Check that
  nested Docker mounts cannot hide game files before backup or replacement.
- Distinguish a failed schedule from an interrupted run whose outcome is
  unknown. Ask before repeating the latter. Restrict scheduled command text
  to users with console write access and omit raw failure details.
- Count queue time toward the RCON deadline. Flag commands that may have
  run when the connection closed. Avoid suggesting a retry after a lost
  reply, and keep a valid session through a temporary token refresh error.
- Recover from outdated server-list links and keep filter controls in view
  with enlarged text. Keyboard file menus stay open when focus scrolls the
  selected row into view.
- Mark stale monitoring samples and offer a one-time reading without console
  access. Show the recorded highs and lows alongside the weighted average.
- Include fresh readings in longer monitoring windows. Keep sample counts
  when averaging and retry buffered readings if the metrics database fails
  to open. Process large backlogs in smaller transactions.
- Reuse one public lookup for servers on the same pack and release. Discard
  outdated results if settings change during a check.
- Reject mismatched Modrinth downloads. Flag a pinned pack with an incompatible
  Minecraft version or loader when checking for updates across servers.
- Check disk and memory limits again when creating or resizing a server.
  Concurrent creates can no longer claim the same capacity or reuse a port
  that another server just reserved.
- Pause automatic restarts after three consecutive Docker memory kills, even
  when a large pack takes several minutes to boot.
- Match the Java runtime to the selected pack, including Java 25 for Minecraft
  26.1. Check the live container before a version change.
- Wait for Minecraft readiness on long pack downloads. Ignore late crash
  messages from a previous container and keep failed first installs retryable.
- Verify installed JARs on retry and preserve recovery files when an interrupted
  update leaves an uncertain result. Show an error for unreadable player
  role files.
- Report failed disk measurements as unavailable, preserve console responsiveness
  on slow Docker connections and warn when a running game cannot confirm a save.

## [0.1.0] — 2026-09-09

First public release. Everything below is new, so this entry describes what Platter _is_
rather than what moved.

### Servers

- **Twelve games** out of the box: Minecraft (Java and Bedrock), Valheim, Palworld, Rust,
  Terraria, Factorio, Satisfactory, Enshrouded, Project Zomboid, Counter-Strike 2 and Don't
  Starve Together. Each is a [blueprint](apps/api/src/blueprints/) — data, not code — so
  adding a game is a pull request that touches one file.
- **Minecraft properly.** Twenty-two server types via `itzg/minecraft-server`, grouped and
  explained instead of offered as a dropdown of jar names. Platter knows which take **mods**
  (`mods/`) and which take **plugins** (`plugins/`), so a Fabric mod never lands in a Paper
  plugins folder where it would quietly do nothing.
- **Lifecycle behind a driver interface** with a faithful in-memory mock, which is why the
  whole test suite and all of CI run with no Docker daemon and no network.
- **Java version follows the mods.** A pack that needs Java 21 or 25 selects the matching
  image tag rather than failing at load with a class-file version number, and a crash caused
  by the wrong runtime is diagnosed in those words.
- Game containers run as the same uid as Platter, so files written by the game and files
  written through the panel are readable by both.
- `server.properties` editing that preserves your comments and key order. RCON and query
  clients. Player management — whitelist, ops, bans, kick — that falls back to log-derived
  history when RCON is off.

### Reaching your servers

- Ports are allocated automatically from a configurable range.
- Every server is advertised over **mDNS** as `<name>.platter.local`, and for Minecraft
  Platter also publishes an **SRV record**, so a player types `survival.platter.local` with no
  port at all. Zero configuration on macOS and iOS. If mDNS is unavailable the address falls
  back to `host:port` and nothing breaks.
- A **reachability probe that tells the truth.** "Reachable on your local network but not from
  the internet" is the common real answer, and Platter says exactly that rather than showing a
  green tick it cannot justify.

### Operating

- **Console** — live, streamed, with history and search. One upstream connection per server,
  fanned out to every viewer.
- **Files** — browse, edit, upload, compress. Writes are atomic, so a crash mid-save never
  truncates a config.
- **Backups** — streamed `tar.gz` with a SHA-256 verified before any restore, retention rules,
  and a save-flush/resume pair so a world is never archived mid-write.
- **Schedules** — cron with a plain-English preview and the next few run times.
- **Monitoring** — CPU, memory, disk, network, players and TPS over time, with rollup tiers so
  a long-running install does not fill the disk with samples. TPS is reported only where the
  server actually reports it, and marked unavailable elsewhere rather than invented.
- **Users** — roles, per-server permissions for collaborators, scoped API keys, TOTP, and an
  audit log that records who did what. A server reports what the account reading it may do, so
  a control that would be refused is not offered in the first place.
- **Easy mode by default**, with advanced settings behind one switch rather than a disclosure
  on every card. Anything that repairs a broken server stays visible in both modes.
- **Update checks.** Settings shows the running version, whether a newer release exists, and
  the command that applies it. Checking is one switch and can be turned off; Platter never
  replaces its own container.
- Each game has its own mark rather than a two-letter monogram — drawn as geometry, so there
  is nothing to fetch and no trademarked artwork in the repository.

### Mods

- **Modrinth and CurseForge**, with dependency resolution, compatibility filtering by loader
  and game version, and a **SHA-512 check before any jar is put in place**.
- Two paths, and the interface makes obvious which one you are in. A person browsing presses
  **Add to \<server\>** and it installs — but a plan with a surprise in it (extra dependencies,
  a version change) stops and shows the exact files first, while a plan without one just
  happens. An agent's suggestion arrives as _someone suggested this for you_, with the agent's
  own words quoted and Add / Dismiss at equal weight.
- Registry descriptions are rendered by a small in-house Markdown reader with **no HTML sink at
  all** — no `dangerouslySetInnerHTML`, no `innerHTML`. Registry text reaches the DOM only as
  text nodes, and the two attacker-controlled attributes, `href` and `src`, are restricted to
  http and https.
- Mod artwork is **proxied through Platter** rather than loaded from a registry CDN, so the
  content security policy stays at `img-src 'self'`: your browser never tells Modrinth which
  mods you are reading about, and artwork still loads on a host whose only egress is a proxy.

### AI and MCP

- An **MCP server** over stdio and streamable HTTP with **25 tools**, so Claude or any MCP
  client can create servers, read logs, diagnose a crash, watch metrics and manage players.
- **The agent can propose a mod. It cannot install one.** `propose_mod` snapshots the mod and
  the chosen version and creates a pending record; you review and approve in the web UI, and
  approval re-resolves against current state and surfaces anything that changed since — so you
  cannot approve one thing and get another.
- This is enforced structurally rather than by convention: the MCP module has no code path to
  the installer, and a test parses the MCP source for banned imports, dynamic ones included.
  Destructive tools require an explicit confirmation argument, every call is authorised against
  the key's scopes and the same per-server permissions a human faces, and everything is audited
  with the agent's identity.
- An **AI and MCP page** in the product: what an assistant can and cannot do, the
  configuration to paste into a client, and a link to mint a scoped key.
- **Platter holds no model credentials.** It calls no model and stores no provider key: the
  assistant is whichever MCP client you connect, authenticating as itself.

### Installing

- **One command:**
  `curl -fsSL https://raw.githubusercontent.com/thekozugroup/Platter/main/install.sh | sh`
  It preflights Docker and the port, generates a signing secret, reads the Docker socket's
  group instead of guessing `999`, detects this host's address instead of leaving `127.0.0.1`
  where every player would see an address nobody can reach, and waits for the panel to answer
  before telling you it worked. Running it again upgrades in place and never rewrites `.env`.
- **One container and one volume.** The API serves the built client from the same origin, so
  there is no reverse proxy to configure and no CORS policy to get wrong.
- SQLite by default, with Postgres supported. The image runs as an unprivileged user and shuts
  down promptly on `SIGTERM`.
- `linux/amd64` and `linux/arm64`, so a Raspberry Pi or an Ampere VPS runs the published image
  with no build step.
- **Platter and the Docker daemon mean the same directory.** The data directory is bind-mounted
  at the same path on both sides, and Platter verifies that at boot rather than assuming it —
  without which a mod written through the panel lands somewhere the game container cannot see.

### Known limitations

- **Multi-node is single-node in practice.** The data model and driver interface carry a node
  concept and remote nodes over SSH are implemented, but only the local Docker node has been
  exercised end to end.
- **Mod description images are not rendered.** `img-src` is pinned to `'self'` and the API
  rewrites artwork URLs only for icons and gallery images, not inside free-text bodies, so a
  meaningful `alt` becomes a caption and a bare label is dropped.
- **No email.** There is no password reset, because a fresh self-hosted box has no mail server.
  An administrator resets a password from the admin area.

[Unreleased]: https://github.com/thekozugroup/Platter/compare/v0.1.0...HEAD
[0.1.0]: https://github.com/thekozugroup/Platter/releases/tag/v0.1.0
