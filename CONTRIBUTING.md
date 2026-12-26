# Contributing to Platter

Use the mock driver to try a change with a fresh owner account and local server
files. You can exercise creation, console output and backups without downloading
a game or connecting to Docker.

[Setup](#setup) · [Checks](#checks) · [Add a game](#adding-a-game-blueprint) ·
[Pull requests](#commits-and-pull-requests) · [Contracts](#where-the-contracts-live)

## Setup

Use Linux or macOS with Node.js 22.13 or newer, pnpm 10.33.0 and Rust 1.88 or
newer. Install Rust's `rustfmt` and `clippy` components for the checks. Start
from a fresh checkout with no exported deployment settings.

```sh
git clone https://github.com/thekozugroup/Platter.git
cd Platter
pnpm install --frozen-lockfile
pnpm setup:dev
pnpm dev
```

Open [localhost:5173](http://localhost:5173) and create the owner account.
Vite proxies API and WebSocket requests to the local API on `127.0.0.1:8080`.
The [interactive API reference](http://127.0.0.1:8080/docs) uses the same
schemas as the server.

`pnpm setup:dev` builds shared types and native workers, generates the Prisma
client and applies migrations. It creates `apps/api/.env` with a random signing
key and keeps the database, server files and backups under `apps/api/data/dev/`.
It does not create a login. On subsequent runs it checks the original local
settings and preserves the key, accounts and data. Rerun setup after pulling
schema or native changes. If port 8080 is occupied, use `PORT=8090 pnpm setup:dev`
on the first run and use the `VITE_API_TARGET` command it prints.

### Existing development settings

Keep an existing `apps/api/.env` or local database. Use a separate checkout to
try automatic setup. For manual setup use [the API example](apps/api/.env.example)
as a reference and choose a private `JWT_SECRET`, for example with
`openssl rand -hex 32`. The [root example](.env.example) configures Docker
Compose. Prisma resolves relative SQLite URLs from `apps/api/prisma/`, while
the API resolves its relative data directories from `apps/api/` under pnpm.

Check the database URL and back up any existing data before migrating. With the
API example's paths and the dependencies installed, run the following.

```sh
mkdir -p apps/api/data
pnpm --filter @platter/shared build
pnpm db:generate
pnpm db:migrate
pnpm dev
```

### The mock driver

The simulated node uses the same API routes and server state machine as a Docker
node. SQLite writes, filesystem operations and outgoing registry requests are
real. Use test data. The node stores its driver when first created. Changing
`DEFAULT_NODE_DRIVER` later leaves existing nodes unchanged.

### Running the app

`pnpm dev` builds Rust and starts API and web watchers. Rebuild Rust binaries
after a native change with `pnpm build:native`. Rebuild `@platter/shared`
after editing its source. Restart the API when changing environment settings.

## Checks

```sh
pnpm verify
pnpm build
pnpm --filter @platter/web exec playwright install chromium
pnpm test:e2e
```

`pnpm verify` runs the Rust format and Clippy checks, TypeScript checks,
ESLint, Prettier, installer tests, Rust tests and the workspace suites. Run
the production build and browser tests separately. Playwright starts its own
temporary SQLite database, mock node and local Modrinth fixture. It creates a
fresh owner and cleans up its test servers. Leave ports 5199, 8791 and 8793
available or set `E2E_WEB_PORT`, `E2E_API_PORT` and `E2E_MODRINTH_PORT`.

| To check                    | Run                                                                    |
| --------------------------- | ---------------------------------------------------------------------- |
| Rust formatting and lints   | `pnpm check:native`                                                    |
| One Rust crate              | `cargo test --locked -p platter-storage`                               |
| Setup and installer scripts | `pnpm test:tooling`                                                    |
| Shared contracts            | `pnpm --filter @platter/shared test`                                   |
| API or UI                   | `pnpm --filter @platter/api test` or `pnpm --filter @platter/web test` |
| One component               | `pnpm --filter @platter/web exec vitest run src/components/mods`       |

The API uses Node's ESM resolution. Include the `.js` suffix in relative imports
in API TypeScript. For a deployment change, check the Docker job in CI. It runs
the installer on a disposable host and verifies that an upgrade keeps the owner
and the same storage. CI also runs the native worker suite on macOS with
Rust 1.88. The macOS job covers file operations that use different system calls
on Linux, including archive publication and server directory checks.

## Adding a game blueprint

**This is the contribution most likely to be wanted, and it is data.** A blueprint is a
declarative recipe for one game: which community image to run, what an operator may configure, how
to tell from the log that it finished booting, and how to shut it down without losing the world.
Nothing in a blueprint executes anything or knows what a container is.

Twelve ship today. Adding a thirteenth is one file plus one line.

### 1. Write the file

Create `apps/api/src/blueprints/<key>.ts`. Read
[`terraria.ts`](apps/api/src/blueprints/terraria.ts) first — it is the shortest complete example,
and it covers the interesting case of a game configured by file rather than by environment.

```ts
import type { BlueprintDefinition } from './index.js';

export const myGameBlueprint: BlueprintDefinition = {
  key: 'my-game', // lowercase slug, stable forever — servers join on it
  name: 'My Game',
  game: 'My Game',
  summary: 'One line for the picker.',
  description: 'A paragraph or two. Say what an operator will get wrong.',
  // survival | sandbox | shooter | simulation | strategy | roleplay | other
  category: 'survival',
  image: 'somebody/my-game:1.4.2', // MUST be pinned — see the checklist
  icon: { monogram: 'MG', hue: 210 }, // no image assets needed

  minMemoryMb: 1024,
  recommendedMemoryMb: 4096,
  minDiskMb: 4096,

  ports: [
    { name: 'game', label: 'Game', containerPort: 7777, protocol: 'udp', primary: true },
    { name: 'rcon', label: 'RCON', containerPort: 27015, protocol: 'tcp', bindLocal: true },
  ],

  variables: [
    {
      key: 'MAX_PLAYERS', // SCREAMING_SNAKE_CASE
      label: 'Player slots',
      description: 'Shown under the field. Say what it actually does.',
      type: 'number', // string | number | boolean | enum | password
      default: 8,
      min: 1,
      max: 64,
    },
    {
      key: 'SERVER_PASSWORD',
      label: 'Server password',
      description: 'Leave empty for an open server.',
      type: 'password', // redacted in every API response
      default: '',
      max: 64,
    },
  ],

  // Optional: rendered into the data volume, with {{VAR}} substitution.
  files: [],

  signals: {
    ready: ['Server started'], // regex sources, matched against stdout
    crash: ['Fatal error', 'Segmentation fault'],
    playerJoin: ['^(.+) joined the game'], // group 1 is the player name
    playerLeave: ['^(.+) left the game'],
  },

  stop: {
    strategy: 'command', // 'command' (preferred) or 'signal'
    command: 'quit',
    signal: 'SIGTERM',
    timeoutSeconds: 60,
  },

  // Optional: hold the game still while a backup is taken. Omit when the game has no
  // such command — it is then archived live, which is what everything did before this.
  saveCommands: null,

  dataPath: '/home/steam/game', // where the volume is mounted inside the container
  features: { console: true, rcon: true, mods: false, worldUpload: true, playerList: true },
  docsUrl: 'https://github.com/somebody/my-game-docker',
};
```

Definitions are written as `z.input`, not as the fully-populated `Blueprint`, so you only spell
out the fields you care about — `advanced`, `hidden`, `protocol`, `required` and the rest come from
the schema's defaults.

That example is not decorative: it parses against the frozen `blueprintSchema` as written, and
satisfies every invariant in the next section.

### 2. Register it

In [`apps/api/src/blueprints/index.ts`](apps/api/src/blueprints/index.ts), import it and add it to
`BLUEPRINT_DEFINITIONS`. **Order is the order the picker shows**, so Minecraft leads and new
entries usually go near the end.

```ts
import { myGameBlueprint } from './my-game.js'; // note the .js — ESM/NodeNext

export const BLUEPRINT_DEFINITIONS: readonly BlueprintDefinition[] = [
  minecraftJavaBlueprint,
  // …
  myGameBlueprint,
];
```

That is the whole registration. `services/blueprints.ts` parses every definition against the frozen
`blueprintSchema` at module load, so a malformed entry stops the process at startup rather than
surfacing weeks later as a server that will not boot.

### 3. Run the tests

```bash
pnpm --filter @platter/api exec vitest run src/blueprints
```

```
 Test Files  1 passed (1)
      Tests  124 passed (124)
```

The suite runs a set of invariants against **every** blueprint in the catalogue, so a new one
inherits them automatically. Each of these is a real failure mode someone has hit:

| Invariant                                                                                      | Why                                                                         |
| ---------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| Parses against the frozen `blueprintSchema`                                                    | Everything else assumes it did                                              |
| Exactly one `primary: true` port, and unique port names                                        | "The address" has to be unambiguous                                         |
| `recommendedMemoryMb >= minMemoryMb`                                                           | The picker shows both                                                       |
| Every `signals` pattern compiles, and `ready` is non-empty                                     | Without a ready pattern a server never leaves `starting`                    |
| Every variable `pattern` compiles                                                              | A bad regex breaks validation for every operator                            |
| The image is pinned — no `:latest`, `:stable`, `:dev`, `:main`, `:master`, `:edge`, `:nightly` | A moving tag means an operator's server silently changes version under them |
| `strategy: 'command'` implies a non-empty `command` **and** `features.console: true`           | A stop command is undeliverable without a console                           |
| `strategy: 'signal'` implies `command: null` and a `SIG…` signal name                          | Same, from the other side                                                   |
| `stop.timeoutSeconds > 0`                                                                      | Zero means SIGKILL immediately, which loses the world                       |

### Getting a blueprint right

The schema will not catch these; a reviewer will.

- **Use an image the community already runs and trusts**, pinned to a tag or digest. Platter runs
  the same containers you would run by hand — it does not fork, patch or reimplement any part of a
  game server. See [how a game starts](docs/ARCHITECTURE.md#1-how-a-game-starts).
- **Prefer `strategy: 'command'`.** Most games only write the world on autosave or on a clean exit.
  A signal skips that. Terraria's `exit`, Minecraft's `stop` — use the game's own save-and-quit,
  and give it a `timeoutSeconds` long enough for a big world.
- **Mark admin ports `bindLocal: true`.** RCON is plaintext and a successful auth is arbitrary
  console execution; a port bound to `0.0.0.0` by default is an unauthenticated-until-password
  remote shell facing your whole network. Platter binds `bindLocal` ports to `127.0.0.1` on a local
  node.
- **`type: 'password'` for anything secret.** Those variables are redacted in every API response
  and listed by key in `redactedVariables`.
- **Write descriptions for a person who has not run this game before.** "Only used when the world
  is first generated" is the kind of sentence that stops a support thread before it starts.
- **`saveCommands` where the game has them.** Archiving a region directory mid-write produces a
  file that passes its own checksum and still restores a corrupt world. `flush` then `resume`, and
  `resume` runs even when the backup failed.
- **Be honest in `features`.** `rcon: false` for a game that does not speak it; `playerList: false`
  where there is no way to read one. Platter reports "unavailable" rather than inventing a number,
  and a lie here becomes a UI that shows zero players forever.

### When a blueprint is not enough

A few blueprints need environment that cannot be static data — a JVM heap size derived from the
container's memory limit, or an advertised address built from an allocated port. Those get an
**environment hook** in `ENVIRONMENT_HOOKS`, keyed by blueprint key. A hook receives the resolved
variables and the server's limits and allocations, and returns values merged _over_ them. Every
existing hook returns `{}` when the operator has already set the variable, which keeps "the
operator wins" true by construction. Add one only when static data genuinely cannot express it.

---

## Commits and pull requests

### Commits

Present tense, imperative, and say what changed and why. The "why" is the part that is expensive
to recover later.

```
Bind RCON ports to loopback on local nodes

RCON is plaintext and a successful auth is arbitrary console execution, so a
port published on 0.0.0.0 is an unauthenticated-until-password remote shell.
Remote nodes keep the wide bind, because Platter itself could not reach it
otherwise.
```

Conventional Commits are welcome but not required. What is required is that the message is about
the change, not about the process — `fix stuff`, `wip`, `address review` tell a future reader
nothing.

### Pull requests

Include:

1. **What changed and why.** If it fixes an issue, link it.
2. **How you know it works.** Paste the real output of `pnpm verify`, or of the specific test. A
   false green is worse than a known gap — if something is untested, say so.
3. **Screenshots for UI changes.** Light and dark, and both states of anything that has states.
4. **Anything you decided not to do**, and why. That is often the most useful part of the
   description.

Keep them focused. A blueprint addition, a bug fix and a refactor are three pull requests.

### Style

Prettier and ESLint decide formatting; do not argue with them, and do not reformat files you did
not otherwise touch.

Beyond that, one convention that matters here more than most: **comments explain why, not what.**
The existing codebase is dense with comments recording the reasoning behind a non-obvious choice —
why the rate limiter keys on `request.ip` and nothing else, why refresh reuse burns the whole
family, why the metrics database is a separate file. Match that. A comment restating the line
below it is noise; a comment recording the thing that will otherwise be rediscovered painfully in
six months is the most valuable thing in the diff.

### What will get pushed back

- **Anything that reimplements part of a game server.** A custom jar, a fork of Paper or Fabric, a
  patched runtime, anything that makes a Platter-managed server behave differently from the same
  image run by hand. This boundary is permanent and is written down in
  [ARCHITECTURE.md §1](docs/ARCHITECTURE.md#1-how-a-game-starts).
- **An MCP tool that installs, updates or removes a file.** An agent proposes; a human approves.
  This is enforced by the dependency graph and by a test that parses the MCP source for banned
  imports — including dynamic ones. See [SECURITY.md](docs/SECURITY.md#the-mod-supply-chain).
- **A green tick that is not true.** A status the code cannot actually verify, a metric invented
  where the game does not report one, a reachability claim stronger than the evidence. Platter says
  "unavailable" and "reachable on your local network but not necessarily from the internet"
  precisely because those are the honest answers.
- **New dependencies without a reason.** Say what it does that the existing surface cannot.
- **Changes to `packages/shared` schemas without both sides updated.** That package exists so the
  wire format has one source of truth; a change that only compiles on one side has broken the
  contract, not moved it.

---

## Releasing

Pushing a tag is the whole publish step. `.github/workflows/release.yml` re-runs the full gate
against the tagged tree, builds and pushes `linux/amd64` and `linux/arm64` images to GHCR,
smoke-tests the published image before anyone can pull it, and writes the GitHub release from
the matching `CHANGELOG.md` section. Nothing is published if the gate fails.

1. **Bump the version in all four manifests** — the root, `apps/api`, `apps/web` and
   `packages/shared`. The API reports its own `package.json` version as the running version,
   and the update check compares that against the newest release: an image built from an
   unbumped manifest tells every operator an update is available and keeps telling them after
   they take it. The release workflow refuses a tag that disagrees with the manifests, so this
   fails loudly rather than shipping.
2. **Write the `CHANGELOG.md` section** for that version, dated. It becomes the release body
   verbatim; a missing section publishes a pointer instead, which nobody deciding whether to
   upgrade can use.
3. Tag and push: `git tag -a v0.2.0 -m "Platter 0.2.0" && git push origin v0.2.0`.

A tag containing a hyphen (`v0.2.0-rc.1`) is treated as a prerelease: the image is published
under that version and `latest` is deliberately not moved. The manifests keep the plain
`0.2.0` — the suffix is stripped before they are compared.

If a release is prepared somewhere without permission to push a tag, stage it under
[`releases/`](releases/) instead and publish from somewhere that has.

---

## Where the contracts live

| Reference                             | Use it for                                                 |
| ------------------------------------- | ---------------------------------------------------------- |
| [Architecture](docs/ARCHITECTURE.md)  | Game startup, the Rust workers and the TypeScript packages |
| [Design](docs/DESIGN.md)              | Components, interaction states, accessibility and voice    |
| [Security](docs/SECURITY.md)          | Trust boundaries, permissions and mod approval             |
| [MCP](docs/MCP.md)                    | Agent tools, scopes and restrictions                       |
| [Shared package](packages/shared/src) | Lifecycle transitions, error codes and API schemas         |

When a contract changes, update its tests and both callers in the same change.
For UI work, see the [Shark UI component reference](docs/reference/shark-ui-llms.txt).
