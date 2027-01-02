<div align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/logo-paper.svg">
    <img src="docs/assets/logo-ink.svg" width="104" height="104" alt="">
  </picture>
  <h1>Platter</h1>
  <a href="https://github.com/thekozugroup/Platter/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/thekozugroup/Platter/ci.yml?branch=main&style=flat-square&label=CI" alt="CI on main"></a>
  <a href="Cargo.toml"><img src="https://img.shields.io/badge/Rust-2024-292927?style=flat-square&logo=rust" alt="Rust, edition 2024"></a>
  <a href="docker-compose.yml"><img src="https://img.shields.io/badge/Docker-Compose-2563ae?style=flat-square&logo=docker&logoColor=white" alt="Docker Compose"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-387450?style=flat-square" alt="MIT license"></a>
  <p>
    <a href="#installation">Install</a> ·
    <a href="docs/MODRINTH.md">Minecraft modpacks</a> ·
    <a href="docs/DEPLOYMENT.md">Operations</a> ·
    <a href="docs/MCP.md">MCP</a> ·
    <a href="CONTRIBUTING.md">Contribute</a>
  </p>
</div>

**Platter** is a self-hosted game server panel. Run games in Docker, share access
with friends, and manage worlds, consoles and backups from your browser. The
panel and its SQLite database run on your own machine.

![Platter dashboard with three game servers, their status and resource allocations](docs/assets/screenshot-dashboard.png)

## Installation

On Linux, install Git, Docker Engine with BuildKit, Compose v2, OpenSSL and
either curl or wget. The installer builds the current checkout, creates a private
configuration and checks access to the server directory.

```sh
git clone https://github.com/thekozugroup/Platter.git
cd Platter
sh ./install.sh --build --yes
```

Open **[127.0.0.1:8080](http://127.0.0.1:8080)** on the host. Create your owner
account, select **New server** and choose a game. For a remote host, use an
[SSH tunnel](docs/DEPLOYMENT.md#install-from-a-checkout) to complete setup.

> [!WARNING]
> Anyone who can control a rootful Docker socket can control the host. Keep the
> panel private. Give players the game address and port. Read the
> [security guide](docs/SECURITY.md) before making the panel reachable off-host.

By default, `platter/` holds the generated Compose file, private `.env` and
`data/` directory. Run `sh ./install.sh --help` to change the install location,
panel port or player address. For upgrades, back up the **whole installation**,
then rerun the original command from the updated checkout. **Existing Terraria
servers** may keep saves in a separate Docker volume. [Check the worlds first](docs/DEPLOYMENT.md#recover-existing-terraria-worlds).

[Manual Compose setup](docs/DEPLOYMENT.md#install-with-docker-compose) ·
[Backup and recovery](docs/DEPLOYMENT.md#backing-up-platter-itself) ·
[Troubleshooting](docs/DEPLOYMENT.md#troubleshooting)

## Features

### Minecraft Java and Bedrock

- **Modrinth packs for Java.** Search by name or paste a pack or version link.
  [Preview a release](docs/MODRINTH.md#preview-a-pack) before creating a server.
  Check a page of servers on demand or [turn on daily checks](docs/MODRINTH.md#check-a-pack-daily)
  for a pinned release. You choose when to install an update. Read [migration notes for releases you would skip](docs/MODRINTH.md#read-the-releases-you-would-skip).
  Compare mod lists, loader versions and bundled server settings while
  players are online. [Check local configuration](docs/MODRINTH.md#check-local-configuration)
  to spot edits a pack update could overwrite.
- **Review before changing a world.** Stop the server and
  [check which Minecraft release saved it](docs/DEPLOYMENT.md#check-a-minecraft-java-save).
  Take a backup from the review, pin the new version and start when your players are ready. Then
  [check required mods on disk](docs/MODRINTH.md#check-the-mods-on-disk) and
  [look for extra JARs](docs/MODRINTH.md#look-for-extra-jars) left after an update.
- **Individual mods and plugins.** Browse compatible files and verify downloads
  against the registry's published checksums. Review agent proposals in the panel.
- **Bedrock connections.** [Set up TCP and UDP](docs/DEPLOYMENT.md#set-up-bedrock-networking)
  on one game port. Check older UDP-only servers before restarting them.
- **Player management.** Inspect the player list, manage access and send console
  commands. Available actions depend on the game and server configuration.

[Create, update or recover a Modrinth server →](docs/MODRINTH.md)

![Modrinth comparison on a sample server. The update removes one mod and changes another.](docs/assets/screenshot-modrinth.png)

### Server operations

| Task                | In Platter                                                                                                                  |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| Run games           | Allocate ports and memory, watch startup in the live console, and [schedule actions](docs/DEPLOYMENT.md#running-schedules). |
| Investigate a stop  | [Check recent logs](docs/DEPLOYMENT.md#check-recent-logs) for startup errors and see whether Docker reported a memory kill. |
| Manage files        | Browse large folders, upload a world before first boot, edit configuration and extract ZIP or tar archives.                 |
| Protect worlds      | Schedule and lock backups, [check storage](docs/DEPLOYMENT.md#check-backup-storage), verify archives and stage a restore.   |
| Monitor a host      | Inspect CPU, memory, disk and network history. Check node capacity before adding another server.                            |
| Share access        | Grant permissions per server and review actions in the audit log.                                                           |
| Connect other tools | Use the REST API at `/api/v1`, interactive documentation at `/docs` or a [scoped MCP client](docs/MCP.md).                  |

The [blueprint catalog](apps/api/src/blueprints) also includes **Valheim,
Terraria, Factorio, Palworld, Rust, Satisfactory, Enshrouded, Project Zomboid,
Counter-Strike 2** and **Don't Starve Together**. Each blueprint configures an
existing game server image. Review its license, resource requirements and CPU
architecture support before starting it.

## Repository layout

| Path                                                       | Responsibility                                                                            |
| ---------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| [`crates/platter-modpacks`](crates/platter-modpacks)       | Rust validation, selection and file comparison for Modrinth releases                      |
| [`crates/platter-storage`](crates/platter-storage)         | Rust file transfers, disk scans, streamed archives and atomic restores                    |
| [`crates/platter-diagnostics`](crates/platter-diagnostics) | Classify recent console messages without copying log text into findings                   |
| [`crates/platter-query`](crates/platter-query)             | Minecraft Java player counts and name lists over UDP                                      |
| [`crates/platter-net`](crates/platter-net)                 | Rust stream for private Minecraft RCON in Docker                                          |
| [`crates/platter-image`](crates/platter-image)             | Packages the network helper during the Docker build                                       |
| [`crates/platter-zip`](crates/platter-zip)                 | ZIP validation for pack reviews, server files and restores                                |
| [`apps/api`](apps/api)                                     | Fastify, Docker orchestration, scheduling, access control, Prisma and SQLite              |
| [`apps/web`](apps/web)                                     | React dashboard, server console and browser tests                                         |
| [`packages/shared`](packages/shared)                       | API schemas, permissions and lifecycle rules shared across clients                        |
| [`docs`](docs)                                             | [Architecture](docs/ARCHITECTURE.md), [design](docs/DESIGN.md), deployment and operations |

## Development

Use Linux or macOS, Node.js 22.13 or newer, pnpm 10.33 and Rust 1.88 or newer.
The [development setup](CONTRIBUTING.md#setup) uses a simulated game runtime
and a local SQLite database. Docker is optional for this workflow.

```sh
pnpm install --frozen-lockfile
pnpm setup:dev
pnpm dev
```

Open [localhost:5173](http://localhost:5173). The development API listens on
loopback at port 8080.

### Development checks

```sh
pnpm verify
pnpm --filter @platter/web exec playwright install chromium
pnpm test:e2e
```

See [Contributing](CONTRIBUTING.md) to add a game or run individual test suites.
Read the [changelog](CHANGELOG.md) for upgrade notes. Report security issues
using the [private disclosure process](SECURITY.md).

## License

[MIT](LICENSE) · The Kozu Group. Games, container images and third-party mods
remain subject to their own licenses.
