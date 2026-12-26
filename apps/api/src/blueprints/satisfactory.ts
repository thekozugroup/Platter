import { PlatterError } from '@platter/shared';
import type { BlueprintDefinition, EnvironmentHook } from './index.js';

// The v1.9.10 wrapper passes SERVERMESSAGINGPORT for both -ReliablePort
// and -ExternalReliablePort. Its HTTP API shares the game port number.
export const satisfactoryEnvironment: EnvironmentHook = ({ server }) => {
  const game = server.allocations.find((row) => row.name === 'game');
  const api = server.allocations.find((row) => row.name === 'api');
  const messaging = server.allocations.find((row) => row.name === 'messaging');
  if (
    !game ||
    !api ||
    game.protocol !== 'udp' ||
    api.protocol !== 'tcp' ||
    game.hostPort !== api.hostPort ||
    game.hostIp !== api.hostIp
  ) {
    throw new PlatterError(
      'invalid_state',
      'Satisfactory needs one game and API port. With the server stopped, open Network and change the API port to match the game port, then start the server.',
    );
  }
  if (!messaging || messaging.protocol !== 'tcp' || game.hostPort === messaging.hostPort) {
    throw new PlatterError(
      'invalid_state',
      'In Network, choose a separate TCP port for Satisfactory reliable messaging.',
    );
  }
  return { SERVERGAMEPORT: String(game.hostPort), SERVERMESSAGINGPORT: String(messaging.hostPort) };
};

/**
 * Satisfactory, on `wolveix/satisfactory-server`.
 *
 * Unusual among dedicated servers: it has no console and no RCON. All administration happens
 * from inside the game client after claiming the server, so Platter's job here is limited to
 * running it, sizing it and backing it up.
 */
export const satisfactoryBlueprint: BlueprintDefinition = {
  key: 'satisfactory',
  name: 'Satisfactory',
  game: 'Satisfactory',
  summary: 'Build a factory together. Reserve at least 8 GB of memory.',
  description: [
    'Start with 8 GB for a new factory. Large saves may need 12–16 GB or more.',
    'After the first start, add the server by address in the game and claim it there.',
    'You manage the name, password and session in game. Platter handles backups.',
    'Players need the game port over UDP and TCP plus a separate TCP messaging port.',
  ].join(' '),
  category: 'simulation',
  image: 'wolveix/satisfactory-server:v1.9.10',
  icon: { monogram: 'SF', hue: 258, glyph: 'factory' },
  minMemoryMb: 8192,
  recommendedMemoryMb: 12288,
  minDiskMb: 25600,
  ports: [
    { name: 'game', label: 'Game', containerPort: 7777, protocol: 'udp', primary: true },
    { name: 'api', label: 'Server API', containerPort: 7777, protocol: 'tcp' },
    { name: 'messaging', label: 'Reliable messaging', containerPort: 8888, protocol: 'tcp' },
  ],
  variables: [
    {
      key: 'MAXPLAYERS',
      label: 'Player slots',
      type: 'number',
      default: 4,
      min: 1,
      max: 32,
    },
    {
      key: 'AUTOSAVENUM',
      label: 'Autosave slots',
      description: 'How many rotating autosaves to keep.',
      type: 'number',
      default: 5,
      min: 1,
      max: 50,
    },
    {
      key: 'MAXTICKRATE',
      label: 'Maximum tick rate',
      description: 'Lower this to trade simulation smoothness for CPU on a busy host.',
      type: 'number',
      default: 30,
      min: 5,
      max: 120,
      advanced: true,
    },
    {
      key: 'MAXOBJECTS',
      label: 'Maximum world objects',
      description:
        'Raise this only if a very large factory starts refusing to place buildings. It costs memory.',
      type: 'number',
      default: 2162688,
      min: 1000000,
      max: 20000000,
      advanced: true,
    },
    {
      key: 'DISABLESEASONALEVENTS',
      label: 'Disable seasonal events',
      type: 'boolean',
      default: false,
      advanced: true,
    },
    {
      key: 'SERVERSTREAMING',
      label: 'Enable world streaming',
      description: 'Loads distant parts of the world on demand. Off uses more memory.',
      type: 'boolean',
      default: true,
      advanced: true,
    },
    {
      key: 'SKIPUPDATE',
      label: 'Skip the update check on start',
      description:
        'Keep the installed game build on restart. First setup still downloads the server.',
      type: 'boolean',
      default: false,
      advanced: true,
    },
    {
      key: 'STEAMBETA',
      label: 'Use the experimental branch',
      description: 'Players must be on the experimental client too.',
      type: 'boolean',
      default: false,
      advanced: true,
    },
    {
      key: 'TIMEOUT',
      label: 'Client timeout (seconds)',
      description: 'How long to wait for a player to connect or respond before disconnecting.',
      type: 'number',
      default: 30,
      min: 5,
      max: 300,
      advanced: true,
    },
    {
      key: 'VMOVERRIDE',
      label: 'Skip the virtual CPU model check',
      description:
        'Only for compatible virtual machines reporting a generic KVM or QEMU CPU. Skipping the check can cause crashes.',
      type: 'boolean',
      default: false,
      advanced: true,
    },

    // Hidden defaults are replaced with the actual allocations on each start.
    { key: 'SERVERGAMEPORT', label: 'Game port', type: 'number', default: 7777, hidden: true },
    {
      key: 'SERVERMESSAGINGPORT',
      label: 'Messaging port',
      type: 'number',
      default: 8888,
      hidden: true,
    },
  ],
  signals: {
    // From the image's own captured server.log: the API listener is the last thing to come up.
    ready: ['Server API listening on', 'LogHttpListener: Created new HttpListener'],
    crash: ['LowLevelFatalError', 'Fatal error', 'Signal 11 caught', 'Assertion failed'],
    // Satisfactory logs nothing usable on join or leave, and it exposes no player-count API
    // Platter can reach. Better an empty list than a pattern that never fires.
    playerJoin: [],
    playerLeave: [],
  },
  stop: {
    // v1.9.10 run.sh forwards SIGTERM as SIGINT to the game. Docker
    // controls the shutdown grace period independently of client TIMEOUT.
    strategy: 'signal',
    command: null,
    signal: 'SIGTERM',
    timeoutSeconds: 120,
  },
  runAsEnv: { uid: 'PUID', gid: 'PGID' },
  dataPath: '/config',
  features: { console: false, rcon: false, mods: false, worldUpload: true, playerList: false },
  docsUrl: 'https://github.com/wolveix/satisfactory-server',
};
