import {
  bedrockEndpointProblem,
  bedrockPublicIpSchema,
  bedrockTransport,
  PlatterError,
} from '@platter/shared';
import type { BlueprintDefinition, EnvironmentHook } from './index.js';

const modernVersionHelp =
  'Choose LATEST, PREVIEW or a Bedrock release from 1.26.70 onward. Earlier NetherNet builds use a different address format.';

export const bedrockEnvironment: EnvironmentHook = ({ server, values }): Record<string, string> => {
  const game = server.allocations.find((row) => row.name === 'game');
  const signal = server.allocations.find((row) => row.name === 'signal');
  const transport = bedrockTransport(values['VERSION'] ?? 'LATEST');
  const ip = values['SERVER_PUBLIC_IP'];
  if (!game || game.protocol !== 'udp' || !game.primary) {
    throw new PlatterError(
      'invalid_state',
      'Bedrock needs a primary UDP game port. Check Network before starting.',
    );
  }

  if (transport === 'unsupported') throw new PlatterError('invalid_state', modernVersionHelp);
  if (transport === 'legacy' || transport === 'custom') {
    if (server.allocations.length !== 1 || game.containerPort !== 19132 || ip) {
      throw new PlatterError(
        'invalid_state',
        'These ports are set up for a newer Bedrock release. Check the server version in Settings before starting.',
      );
    }
    return { SERVER_PORT: '19132' };
  }
  if (!signal) {
    throw new PlatterError(
      'invalid_state',
      'Bedrock now needs TCP and UDP. Open Network and enable TCP before starting.',
    );
  }
  if (
    server.allocations.length !== 2 ||
    signal.primary ||
    signal.protocol !== 'tcp' ||
    signal.hostIp !== game.hostIp ||
    signal.hostPort !== game.hostPort ||
    game.containerPort !== game.hostPort ||
    signal.containerPort !== game.hostPort
  ) {
    throw new PlatterError(
      'invalid_state',
      'Bedrock needs TCP and UDP on the same address and port. Check Network before starting.',
    );
  }
  if (!bedrockPublicIpSchema.safeParse(ip).success) {
    throw new PlatterError(
      'invalid_state',
      'Enter the IPv4 address players can reach in Bedrock settings before starting.',
    );
  }

  const port = String(game.hostPort);
  return { SERVER_PORT: port, SERVER_UDP_PORTS: port };
};

/**
 * Minecraft: Bedrock Edition, on `itzg/minecraft-bedrock-server`.
 *
 * A different product from Java Edition, not a variant of it: different protocol, different
 * world format, different port, and no RCON at all. It shares only the brand, which is why
 * it is a separate blueprint rather than a `TYPE` on the Java one.
 */
export const minecraftBedrockBlueprint: BlueprintDefinition = {
  key: 'minecraft-bedrock',
  name: 'Minecraft: Bedrock Edition',
  game: 'Minecraft',
  summary: 'The console, mobile and Windows edition. Cross-play with phones and consoles.',
  description: [
    'Host a Bedrock world for mobile, Windows and console clients. Share the server address',
    'and port. Current releases use TCP to connect and UDP to play. Some consoles restrict custom servers.',
    'Use the console for commands. Bedrock uses its own worlds, behavior packs and resource',
    'packs. Java mods and plugins do not work here.',
  ].join(' '),
  category: 'sandbox',
  image: 'itzg/minecraft-bedrock-server:2026.12.2',
  icon: { monogram: 'BE', hue: 38, glyph: 'block' },
  minMemoryMb: 512,
  recommendedMemoryMb: 1536,
  minDiskMb: 2048,
  // Current BDS needs both protocols on one number. Older games only
  // get the UDP entry. Never add a binding on restart.
  ports: [
    { name: 'game', label: 'Game', containerPort: 19132, protocol: 'udp', primary: true },
    { name: 'signal', label: 'Connection', containerPort: 19132, protocol: 'tcp' },
  ],
  variables: [
    {
      key: 'EULA',
      label: 'I accept the Minecraft EULA',
      description:
        'Mojang requires every server operator to accept the Minecraft End User Licence Agreement at https://aka.ms/MinecraftEULA. The server will not start until you do.',
      type: 'boolean',
      default: null,
      required: true,
    },
    {
      key: 'VERSION',
      label: 'Server version',
      description:
        'LATEST tracks releases. PREVIEW requires preview clients. Choose 1.26.70 or later for TCP and UDP. EXISTING keeps a previous UDP-only installation.',
      type: 'string',
      default: 'LATEST',
      max: 32,
      pattern: '^(?:LATEST|PREVIEW|EXISTING|\\d+(?:\\.\\d+){2,3})$',
    },
    {
      key: 'SERVER_PUBLIC_IP',
      label: 'Player-facing IPv4 address',
      description:
        'Enter the address players can reach, such as a LAN address for local play. Leave out the port. Current versions share it with players and use both TCP and UDP on the game port.',
      type: 'string',
      default: '',
      // Let validation flag a pasted port instead of silently clipping it.
      max: 64,
    },
    {
      key: 'SERVER_NAME',
      label: 'Server name',
      description: 'Shown in the friends and servers lists on every client.',
      type: 'string',
      default: 'Platter',
      max: 96,
    },
    {
      key: 'GAMEMODE',
      label: 'Game mode',
      type: 'enum',
      default: 'survival',
      options: [
        { value: 'survival', label: 'Survival' },
        { value: 'creative', label: 'Creative' },
        { value: 'adventure', label: 'Adventure' },
      ],
    },
    {
      key: 'DIFFICULTY',
      label: 'Difficulty',
      type: 'enum',
      default: 'easy',
      options: [
        { value: 'peaceful', label: 'Peaceful — no hostile mobs' },
        { value: 'easy', label: 'Easy' },
        { value: 'normal', label: 'Normal' },
        { value: 'hard', label: 'Hard' },
      ],
    },
    {
      key: 'MAX_PLAYERS',
      label: 'Player slots',
      type: 'number',
      default: 10,
      min: 1,
      max: 100,
    },
    {
      key: 'LEVEL_NAME',
      label: 'World name',
      description:
        'The folder inside worlds/. Choose an existing folder to load it. A new name creates a new world.',
      type: 'string',
      default: 'Bedrock level',
      max: 64,
      pattern: '^[A-Za-z0-9 _.-]+$',
    },
    {
      key: 'LEVEL_SEED',
      label: 'World seed',
      description: 'Leave empty for a random world. Only used the first time the world generates.',
      type: 'string',
      default: '',
      max: 128,
    },
    {
      key: 'LEVEL_TYPE',
      label: 'World type',
      type: 'enum',
      default: 'DEFAULT',
      options: [
        { value: 'DEFAULT', label: 'Infinite' },
        { value: 'FLAT', label: 'Superflat' },
        { value: 'LEGACY', label: 'Legacy (finite world)' },
      ],
    },
    {
      key: 'ALLOW_CHEATS',
      label: 'Allow cheats',
      description: 'Required for /gamemode, /give and the rest of the operator commands in game.',
      type: 'boolean',
      default: false,
    },
    {
      key: 'ONLINE_MODE',
      label: 'Verify Xbox Live accounts',
      description: 'Turn this off only on a private network where no client can sign in.',
      type: 'boolean',
      default: true,
    },
    {
      key: 'ALLOW_LIST',
      label: 'Allow list only',
      description:
        'Restrict access using allowlist.json. To open access, clear Allowed players and turn this off.',
      type: 'boolean',
      default: false,
    },
    {
      key: 'ALLOW_LIST_USERS',
      label: 'Allowed players',
      description:
        'Turn on Allow list only before supplying gamertags. Enter a comma-separated list of names or name:XUID pairs. A nonempty list replaces allowlist.json on startup. Clearing this field leaves the file in place.',
      type: 'string',
      default: '',
      max: 4000,
    },
    {
      key: 'OPS',
      label: 'Operators',
      description:
        'Comma-separated XUIDs or gamertags replace permissions.json on startup, including other roles. The image looks up gamertags using mcprofile.io. Clearing this field does not revoke access. While stopped, remove old grants in Files too.',
      type: 'string',
      default: '',
      max: 1000,
    },
    {
      key: 'VIEW_DISTANCE',
      label: 'View distance',
      description: 'Chunks sent to each player. The biggest lever on CPU and bandwidth.',
      type: 'number',
      default: 10,
      min: 4,
      max: 32,
    },
    {
      key: 'TICK_DISTANCE',
      label: 'Tick distance',
      description: 'Chunks that keep simulating around each player.',
      type: 'number',
      default: 4,
      min: 4,
      max: 12,
      advanced: true,
    },
    {
      key: 'PLAYER_IDLE_TIMEOUT',
      label: 'Idle kick (minutes)',
      description: '0 never kicks idle players.',
      type: 'number',
      default: 30,
      min: 0,
      max: 1440,
      advanced: true,
    },
    {
      key: 'DEFAULT_PLAYER_PERMISSION_LEVEL',
      label: 'Default permission level',
      description:
        'Operator gives every new player elevated privileges. Choose Member for normal play.',
      type: 'enum',
      default: 'member',
      options: [
        { value: 'visitor', label: 'Visitor — cannot build' },
        { value: 'member', label: 'Member' },
        { value: 'operator', label: 'Operator' },
      ],
      advanced: true,
    },
    {
      key: 'TEXTUREPACK_REQUIRED',
      label: 'Require resource packs',
      type: 'boolean',
      default: false,
      advanced: true,
    },
    { key: 'TZ', label: 'Timezone', type: 'string', default: 'UTC', max: 64, advanced: true },

    // Baseline for existing UDP-only installs. The runtime hook derives
    // both ports from the verified pair for current versions.
    { key: 'SERVER_PORT', label: 'Server port', type: 'number', default: 19132, hidden: true },
  ],
  signals: {
    // The Bedrock server prints `[INFO] Server started.` once it is accepting connections.
    ready: ['Server started\\.'],
    crash: [
      'must be set to TRUE',
      'Failed to bind to port',
      'Unable to start server',
      'Segmentation fault',
    ],
    // BDS logs `Player connected: Steve, xuid: 2535000000000000`. Group 1 is the gamertag.
    playerJoin: ['Player connected: (.+?), xuid:'],
    playerLeave: ['Player disconnected: (.+?), xuid:'],
  },
  stop: {
    // BDS has a console and `stop` is its clean shutdown: it flushes the level DB. Killing it
    // mid-write corrupts the LevelDB world, which is not repairable.
    strategy: 'command',
    command: 'stop',
    signal: 'SIGTERM',
    timeoutSeconds: 60,
  },
  // Bedrock's own pair. `save query` reports which files are ready; Platter does not read
  // that back, so the hold is best-effort — still far better than copying a live world.
  saveCommands: { flush: ['save hold', 'save query'], resume: ['save resume'] },
  dataPath: '/data',
  // No RCON in Bedrock — Mojang never implemented it. The console is the only control channel,
  // and the player list is derived from the connect/disconnect lines above.
  features: { console: true, rcon: false, mods: false, worldUpload: true, playerList: true },
  docsUrl: 'https://github.com/itzg/docker-minecraft-bedrock-server',
};

// The image inserts names verbatim and chooses one list format by looking
// for a colon anywhere in ALLOW_LIST_USERS. Only validate settings being
// edited. A pre-existing list can force access restrictions even while the
// stored toggle is off, so silently dropping the list would open the server.
export function checkBedrockSettings(
  values: Record<string, string>,
  problem: (key: string, message: string) => void,
  previous?: Readonly<Record<string, string>>,
): void {
  const changed = (key: string) =>
    !previous || (values[key] ?? '') !== (previous[key] ?? (key === 'ALLOW_LIST' ? 'false' : ''));
  const ip = 'SERVER_PUBLIC_IP';
  if (
    !previous ||
    changed(ip) ||
    (values['VERSION'] ?? 'LATEST') !== (previous['VERSION'] ?? 'LATEST')
  ) {
    const error = bedrockEndpointProblem(
      values['VERSION'] ?? 'LATEST',
      values[ip] ?? '',
      !previous ? 'create' : previous[ip] ? 'paired' : 'udp',
    );
    if (error) problem(error.key, error.message);
  }
  const level = values['LEVEL_NAME'];
  if (
    level &&
    changed('LEVEL_NAME') &&
    (level === '.' || level === '..' || level.trim() !== level)
  ) {
    problem(
      'LEVEL_NAME',
      'Choose a world folder name without leading or trailing spaces. The names . and .. are reserved.',
    );
  }
  for (const key of ['MAX_PLAYERS', 'VIEW_DISTANCE', 'TICK_DISTANCE', 'PLAYER_IDLE_TIMEOUT']) {
    if (values[key] && changed(key) && !Number.isInteger(Number(values[key])))
      problem(key, 'Use a whole number.');
  }
  for (const key of ['ALLOW_LIST_USERS', 'OPS']) {
    const raw = values[key];
    const users = key === 'ALLOW_LIST_USERS';
    if (!raw || !(changed(key) || (users && changed('ALLOW_LIST')))) continue;
    if (users && values['ALLOW_LIST'] !== 'true') {
      problem(key, 'Turn on Allow list only, or clear Allowed players before opening access.');
      continue;
    }
    const pairs = users && raw.includes(':');
    const fields = raw
      .split(/,|\r?\n/)
      .map((item) => item.trim())
      .filter(Boolean);
    const list: string[] = [];
    for (const field of fields) {
      const [name, id, extra] = field.split(':').map((part) => part.trim());
      if (!name || /\p{Cc}/u.test(name) || extra !== undefined) break;
      if (pairs ? !id || !/^\d{1,20}$/.test(id) : id !== undefined) break;
      list.push(pairs ? `${name}:${id}` : name);
    }
    if (list.length === 0 || list.length !== fields.length) {
      problem(
        key,
        users
          ? 'List gamertags only or give every gamertag a numeric XUID as name:XUID. Separate entries with commas.'
          : 'Enter comma-separated XUIDs or gamertags. Clear the field to manage permissions.json directly.',
      );
      continue;
    }
    values[key] = list.join(',');
  }
}
