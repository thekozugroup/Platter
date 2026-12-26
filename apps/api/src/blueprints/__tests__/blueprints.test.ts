import { describe, expect, it } from 'vitest';
import { PlatterError, blueprintSchema, type Blueprint } from '@platter/shared';
import {
  BLUEPRINT_DEFINITIONS,
  ENVIRONMENT_HOOKS,
  compareMinecraftVersions,
  jvmHeapMb,
  minecraftAcceptsPlugins,
  minecraftModTarget,
  minecraftServerType,
  minecraftSupportsRcon,
  minecraftVersionAtLeast,
  parseMinecraftVersion,
} from '../index.js';
import {
  buildEnvironment,
  getBlueprint,
  listBlueprintSummaries,
  listBlueprints,
  renderFileTemplates,
  validateVariables,
} from '../../services/blueprints.js';
import type { BlueprintServerContext } from '../index.js';

const blueprints = listBlueprints();

function serverContext(overrides: Partial<BlueprintServerContext> = {}): BlueprintServerContext {
  return {
    id: 'srv_test',
    name: 'test',
    limits: { memoryMb: 4096, cpuCores: 2 },
    allocations: [
      {
        name: 'game',
        hostIp: '0.0.0.0',
        hostPort: 25731,
        containerPort: 25565,
        protocol: 'tcp',
        primary: true,
      },
    ],
    ...overrides,
  };
}

describe('catalogue', () => {
  it('loads every definition', () => {
    expect(blueprints).toHaveLength(BLUEPRINT_DEFINITIONS.length);
    expect(blueprints.length).toBeGreaterThanOrEqual(12);
  });

  it('leads with Minecraft', () => {
    expect(blueprints[0]?.key).toBe('minecraft-java');
    expect(blueprints[1]?.key).toBe('minecraft-bedrock');
  });

  it.each(blueprints.map((blueprint) => [blueprint.key, blueprint] as const))(
    '%s parses against the frozen schema',
    (_key, blueprint) => {
      expect(() => blueprintSchema.parse(blueprint)).not.toThrow();
    },
  );

  it.each(blueprints.map((blueprint) => [blueprint.key, blueprint] as const))(
    '%s has exactly one primary port and unique port names',
    (_key, blueprint) => {
      expect(blueprint.ports.filter((port) => port.primary)).toHaveLength(1);
      const names = blueprint.ports.map((port) => port.name);
      expect(new Set(names).size).toBe(names.length);
    },
  );

  it.each(blueprints.map((blueprint) => [blueprint.key, blueprint] as const))(
    '%s recommends at least its minimum memory',
    (_key, blueprint) => {
      expect(blueprint.recommendedMemoryMb).toBeGreaterThanOrEqual(blueprint.minMemoryMb);
    },
  );

  it.each(blueprints.map((blueprint) => [blueprint.key, blueprint] as const))(
    '%s has signal patterns that compile',
    (_key, blueprint) => {
      const patterns = [
        ...blueprint.signals.ready,
        ...blueprint.signals.crash,
        ...blueprint.signals.playerJoin,
        ...blueprint.signals.playerLeave,
      ];
      expect(patterns.length).toBeGreaterThan(0);
      for (const pattern of patterns) {
        expect(() => new RegExp(pattern)).not.toThrow();
      }
      expect(blueprint.signals.ready.length).toBeGreaterThan(0);
    },
  );

  it.each(blueprints.map((blueprint) => [blueprint.key, blueprint] as const))(
    '%s has variable patterns that compile',
    (_key, blueprint) => {
      for (const variable of blueprint.variables) {
        if (variable.pattern === null) continue;
        expect(() => new RegExp(variable.pattern as string)).not.toThrow();
      }
    },
  );

  it.each(blueprints.map((blueprint) => [blueprint.key, blueprint] as const))(
    '%s pins its image to a tag or digest that cannot move',
    (_key, blueprint) => {
      const moving = /(?::(latest|stable|dev|main|master|edge|nightly)$)/;
      expect(blueprint.image).toMatch(/[@:]/);
      expect(blueprint.image).not.toMatch(moving);
    },
  );

  it.each(blueprints.map((blueprint) => [blueprint.key, blueprint] as const))(
    '%s stops in a way that cannot corrupt a save',
    (_key, blueprint) => {
      if (blueprint.stop.strategy === 'command') {
        expect(blueprint.stop.command).toBeTruthy();
        // A console command is only deliverable if the console is wired up.
        expect(blueprint.features.console).toBe(true);
      } else {
        expect(blueprint.stop.command).toBeNull();
        expect(blueprint.stop.signal).toMatch(/^SIG[A-Z]+$/);
      }
      expect(blueprint.stop.timeoutSeconds).toBeGreaterThan(0);
    },
  );

  it('registers environment hooks only for blueprints that exist', () => {
    for (const key of ENVIRONMENT_HOOKS.keys()) {
      expect(() => getBlueprint(key)).not.toThrow();
    }
  });

  it('throws not_found for an unknown key', () => {
    try {
      getBlueprint('halo-3');
      expect.unreachable('getBlueprint should have thrown');
    } catch (error) {
      expect(error).toBeInstanceOf(PlatterError);
      expect((error as PlatterError).code).toBe('not_found');
    }
  });
});

describe('listBlueprintSummaries', () => {
  it('drops variables and templates', () => {
    const [summary] = listBlueprintSummaries();
    expect(summary).toBeDefined();
    expect(summary).not.toHaveProperty('variables');
    expect(summary).not.toHaveProperty('files');
    expect(summary).not.toHaveProperty('image');
  });

  it('filters by category, feature and search', () => {
    expect(listBlueprintSummaries({ category: 'sandbox' }).every((b) => b.key !== 'valheim')).toBe(
      true,
    );
    expect(listBlueprintSummaries({ feature: 'rcon' }).every((b) => b.features.rcon)).toBe(true);
    expect(listBlueprintSummaries({ search: 'MINECRAFT' })).toHaveLength(2);
    expect(listBlueprintSummaries({ search: 'no such game' })).toHaveLength(0);
  });
});

describe('Minecraft Java lifecycle signals', () => {
  const signals = getBlueprint('minecraft-java').signals;
  const matches = (signal: 'ready' | 'crash', line: string) =>
    signals[signal].some((source) => new RegExp(source).test(line));
  const done = 'Done (4.625s)! For help, type "help"';

  it.each([
    ['vanilla', '[Server thread/INFO]: ' + done],
    ['itzg with date prefix', '2026-01-30 07:14:22 [07:14:22] [Server thread/INFO]: ' + done],
    ['Fabric', '[12:34:56] [Server thread/INFO]: ' + done],
    ['Paper', '[12:34:56 INFO]: Done (4,625s)! For help, type "help" or "?"'],
    ['Forge', '[12:34:56] [Server thread/INFO] [minecraft/DedicatedServer]: ' + done],
    [
      'NeoForge',
      '[12:34:56] [Server thread/INFO] [net.minecraft.server.dedicated.DedicatedServer]: ' + done,
    ],
    ['legacy', '2013-04-21 12:34:56 [INFO] ' + done + ' or "?"'],
    ['timestamped', '2025-01-01T12:34:56.001Z [12:34:56 INFO]: ' + done],
    ['colored', '\x1b[32m[12:34:56] [Server thread/\x1b[32mINFO\x1b[m]: \x1b[0m' + done + '\x1b[m'],
  ])('detects a completed %s boot', (_, line) => {
    expect(matches('ready', line)).toBe(true);
    expect(matches('crash', line)).toBe(false);
  });

  it('recognizes only direct failures and ignores chat, notices and partial startup', () => {
    for (const line of [
      '[Server thread/ERROR]: Encountered an unexpected exception',
      '[02:12:43] [Server thread/FATAL] [minecraft/MinecraftServer]: Exception in server tick loop',
      '[main/ERROR]: Failed to start the minecraft server',
      'Exception in thread "Server thread" java.lang.OutOfMemoryError: Java heap space',
    ])
      expect(matches('crash', line)).toBe(true);
    for (const line of [
      '[Server thread/INFO]: <Alex> ' + done,
      '[Server thread/INFO]: [Not Secure] <Alex> java.lang.OutOfMemoryError',
      '[Server thread/INFO]: RCON running on 0.0.0.0:25575',
      '[12:00:00 INFO]: [Plugin] ' + done,
      '[12:00:00 ERROR]: [Plugin] Encountered an unexpected exception',
      '[Server thread/ERROR] [example/Plugin]: Failed to start the minecraft server',
      '[init] ERROR: optional configuration unavailable',
      '[init] ERROR: Failed to start the minecraft server',
      '[Server thread/WARN]: Failed to bind to port',
      '[Server thread/INFO]: <Alex> [Server thread/ERROR]: Encountered an unexpected exception',
      '[Server thread/INFO]: <Alex> You need to agree to the EULA in order to run the server',
      'java.lang.OutOfMemoryError: Java heap space',
    ]) {
      expect(matches('ready', line)).toBe(false);
      expect(matches('crash', line)).toBe(false);
    }
  });
});

describe('minecraft server types', () => {
  const minecraft = getBlueprint('minecraft-java');
  const typeVariable = minecraft.variables.find((variable) => variable.key === 'TYPE');

  it('offers every type as a guided option', () => {
    expect(typeVariable?.type).toBe('enum');
    const values = typeVariable?.options.map((option) => option.value) ?? [];
    for (const expected of [
      'VANILLA',
      'PAPER',
      'PURPUR',
      'SPIGOT',
      'BUKKIT',
      'FOLIA',
      'PUFFERFISH',
      'LEAF',
      'FABRIC',
      'FORGE',
      'NEOFORGE',
      'QUILT',
      'MOHIST',
      'MAGMA',
      'ARCLIGHT',
      'KETTING',
      'CRUCIBLE',
      'SPONGEVANILLA',
      'LIMBO',
      'AUTO_CURSEFORGE',
      'MODRINTH',
      'FTBA',
      'CUSTOM',
    ]) {
      expect(values).toContain(expected);
    }
  });

  it('routes mods and plugins to the right directory', () => {
    expect(minecraftModTarget('PAPER')).toBe('plugins');
    expect(minecraftModTarget('purpur')).toBe('plugins');
    expect(minecraftModTarget('FABRIC')).toBe('mods');
    expect(minecraftModTarget('NEOFORGE')).toBe('mods');
    expect(minecraftModTarget('MODRINTH')).toBe('mods');
    expect(minecraftModTarget('VANILLA')).toBeNull();
    expect(minecraftModTarget('CUSTOM')).toBeNull();
    expect(minecraftModTarget('NOT_A_TYPE')).toBeNull();
  });

  it('knows hybrids take both', () => {
    expect(minecraftAcceptsPlugins('MOHIST')).toBe(true);
    expect(minecraftAcceptsPlugins('FABRIC')).toBe(false);
    expect(minecraftServerType('ARCLIGHT')?.family).toBe('hybrid');
  });

  it('does not claim RCON for servers that have none', () => {
    expect(minecraftSupportsRcon('PAPER')).toBe(true);
    expect(minecraftSupportsRcon('LIMBO')).toBe(false);
    expect(minecraftSupportsRcon('NOT_A_TYPE')).toBe(false);
  });

  it('requires the EULA and never pre-accepts it', () => {
    const eula = minecraft.variables.find((variable) => variable.key === 'EULA');
    expect(eula?.required).toBe(true);
    expect(eula?.default).toBeNull();
    expect(eula?.hidden).toBe(false);
  });
});

describe('compareMinecraftVersions', () => {
  it('orders 1.9 below 1.10, which string comparison gets backwards', () => {
    expect('1.9' > '1.10').toBe(true);
    expect(compareMinecraftVersions('1.9', '1.10')).toBeLessThan(0);
    expect(compareMinecraftVersions('1.10', '1.9')).toBeGreaterThan(0);
  });

  it('orders patch releases above their base version', () => {
    expect(compareMinecraftVersions('1.20.2', '1.20')).toBeGreaterThan(0);
    expect(compareMinecraftVersions('1.20', '1.9')).toBeGreaterThan(0);
    expect(compareMinecraftVersions('1.20', '1.20.0')).toBe(0);
    expect(compareMinecraftVersions('1.21.4', '1.21.10')).toBeLessThan(0);
  });

  it('sorts a list the way a human would', () => {
    const sorted = ['1.10', '1.9', '1.20.2', '1.8.9', '1.20', '1.21'].sort(
      compareMinecraftVersions,
    );
    expect(sorted).toEqual(['1.8.9', '1.9', '1.10', '1.20', '1.20.2', '1.21']);
  });

  it('places pre-releases and candidates below the final release', () => {
    expect(compareMinecraftVersions('1.20.5-pre3', '1.20.5')).toBeLessThan(0);
    expect(compareMinecraftVersions('1.20.5-pre1', '1.20.5-pre3')).toBeLessThan(0);
    expect(compareMinecraftVersions('1.20.5-pre3', '1.20.5-rc1')).toBeLessThan(0);
    expect(compareMinecraftVersions('1.20.5-rc1', '1.20.4')).toBeGreaterThan(0);
  });

  it('orders snapshots among themselves and above releases', () => {
    expect(compareMinecraftVersions('24w14a', '24w13b')).toBeGreaterThan(0);
    expect(compareMinecraftVersions('24w14a', '24w14b')).toBeLessThan(0);
    expect(compareMinecraftVersions('23w45a', '24w01a')).toBeLessThan(0);
    expect(compareMinecraftVersions('24w14a', '1.21')).toBeGreaterThan(0);
  });

  it('ranks the moving aliases above everything concrete', () => {
    expect(compareMinecraftVersions('LATEST', '1.21')).toBeGreaterThan(0);
    expect(compareMinecraftVersions('LATEST', 'SNAPSHOT')).toBeGreaterThan(0);
    expect(compareMinecraftVersions('SNAPSHOT', '24w14a')).toBeGreaterThan(0);
  });

  it('is a total order even for values it cannot parse', () => {
    expect(compareMinecraftVersions('nonsense', 'nonsense')).toBe(0);
    expect(compareMinecraftVersions('1.20', 'nonsense')).toBeGreaterThan(0);
    expect(compareMinecraftVersions('nonsense', '1.20')).toBeLessThan(0);
    expect(parseMinecraftVersion('nonsense')).toBeNull();
    expect(parseMinecraftVersion('')).toBeNull();
  });

  it('backs minecraftVersionAtLeast', () => {
    expect(minecraftVersionAtLeast('1.20.4', '1.20')).toBe(true);
    expect(minecraftVersionAtLeast('1.9', '1.10')).toBe(false);
    expect(minecraftVersionAtLeast('1.20', '1.20')).toBe(true);
  });
});

describe('jvmHeapMb', () => {
  it('always leaves the container room outside the heap', () => {
    for (const limit of [1024, 2048, 4096, 8192, 16384, 65536]) {
      const heap = jvmHeapMb(limit);
      expect(heap).toBeLessThan(limit);
      expect(heap).toBeGreaterThan(0);
    }
  });

  it('reserves at least half a gigabyte', () => {
    expect(1024 - jvmHeapMb(1024)).toBeGreaterThanOrEqual(512);
    expect(4096 - jvmHeapMb(4096)).toBeGreaterThanOrEqual(512);
  });
});

describe('validateVariables', () => {
  const minecraft = getBlueprint('minecraft-java');

  it('applies defaults and normalises values', () => {
    const result = validateVariables(minecraft, { EULA: 'yes' });
    expect(result.ok).toBe(true);
    expect(result.values['EULA']).toBe('true');
    expect(result.values['TYPE']).toBe('PAPER');
    expect(result.values['MAX_PLAYERS']).toBe('20');
  });

  it('catches a missing required variable', () => {
    const result = validateVariables(minecraft, {});
    expect(result.ok).toBe(false);
    expect(result.errors['variables.EULA']).toBeDefined();
  });

  it('catches a bad enum choice', () => {
    const result = validateVariables(minecraft, { EULA: 'true', TYPE: 'BEDROCK' });
    expect(result.ok).toBe(false);
    expect(result.errors['variables.TYPE']?.[0]).toMatch(/offered options/);
  });

  it('catches an out-of-range number', () => {
    const low = validateVariables(minecraft, { EULA: 'true', MAX_PLAYERS: '0' });
    expect(low.ok).toBe(false);
    expect(low.errors['variables.MAX_PLAYERS']?.[0]).toMatch(/cannot be below 1/);

    const high = validateVariables(minecraft, { EULA: 'true', VIEW_DISTANCE: '999' });
    expect(high.ok).toBe(false);
    expect(high.errors['variables.VIEW_DISTANCE']?.[0]).toMatch(/cannot be above 32/);

    const wrong = validateVariables(minecraft, { EULA: 'true', MAX_PLAYERS: 'lots' });
    expect(wrong.ok).toBe(false);
    expect(wrong.errors['variables.MAX_PLAYERS']?.[0]).toMatch(/must be a number/);
  });

  it('catches a value the pattern rejects', () => {
    const result = validateVariables(minecraft, { EULA: 'true', VERSION: '1.20; rm -rf /' });
    expect(result.ok).toBe(false);
    expect(result.errors['variables.VERSION']).toBeDefined();
  });

  it('rejects unitless and too-small Minecraft heaps before rendering the environment', () => {
    for (const MEMORY of ['4096', '0G', '2M', '2048K']) {
      const result = validateVariables(minecraft, { EULA: 'true', MEMORY });
      expect(result.errors['variables.MEMORY']?.[0]).toMatch(/Java heap/);
    }
    expect(validateVariables(minecraft, { EULA: 'true', MEMORY: '128m' }).ok).toBe(true);
  });

  it('reports every bad field at once, not just the first', () => {
    const result = validateVariables(minecraft, { TYPE: 'NOPE', MAX_PLAYERS: '-5' });
    expect(Object.keys(result.errors).sort()).toEqual([
      'variables.EULA',
      'variables.MAX_PLAYERS',
      'variables.TYPE',
    ]);
  });

  it('drops undeclared keys instead of exporting them', () => {
    const result = validateVariables(minecraft, { EULA: 'true', LD_PRELOAD: '/tmp/evil.so' });
    expect(result.ok).toBe(true);
    expect(result.values['LD_PRELOAD']).toBeUndefined();
  });

  it('ignores an attempt to set a hidden variable', () => {
    const result = validateVariables(minecraft, { EULA: 'true', SERVER_PORT: '1234' });
    expect(result.values['SERVER_PORT']).toBe('25565');
  });

  it('enforces a minimum length on a password', () => {
    const zomboid = getBlueprint('project-zomboid');
    const result = validateVariables(zomboid, {
      ADMIN_PASSWORD: 'short',
      RCON_PASSWORD: 'shorter',
    });
    expect(result.ok).toBe(false);
    expect(result.errors['variables.ADMIN_PASSWORD']?.[0]).toMatch(/at least 8 characters/);
  });
});

describe('renderFileTemplates', () => {
  const terraria = getBlueprint('terraria');
  const factorio = getBlueprint('factorio');

  it('substitutes declared placeholders', () => {
    const { values } = validateVariables(terraria, { WORLD_NAME: 'Corruption', MAX_PLAYERS: '4' });
    const [file] = renderFileTemplates(terraria, values);
    expect(file?.path).toBe('config/serverconfig.txt');
    expect(file?.content).toContain('worldname=Corruption');
    expect(file?.content).toContain('maxplayers=4');
    expect(file?.content).not.toContain('{{');
  });

  it('keeps Terraria worlds and config in the host bind across upgrades', () => {
    const oldRoot = '/root/.local/share/Terraria';
    const env = buildEnvironment(
      terraria,
      {
        WORLD_NAME: 'My old world',
        WORLDPATH: oldRoot + '/Worlds',
        CONFIGPATH: oldRoot + '/config',
      },
      serverContext(),
    );
    const [file] = renderFileTemplates(terraria, env);
    const destination = terraria.dataPath;
    expect(destination).toBe(oldRoot + '/Worlds');
    expect(env['WORLDPATH']).toBe(destination + '/Worlds');
    expect(env['WORLD_FILENAME']).toBeUndefined();
    expect(env['CONFIGPATH'] + '/' + env['CONFIG_FILENAME']).toBe(destination + '/' + file!.path);
    expect(file!.content).toContain('world=' + destination + '/Worlds/My old world.wld\n');
    expect(file!.content).toContain('worldpath=' + destination + '/Worlds\n');
  });

  it('renders a declared placeholder with no value as empty', () => {
    const { values } = validateVariables(terraria, {});
    const [file] = renderFileTemplates(terraria, values);
    // SEED has an empty default, so it is absent from `values` and renders blank.
    expect(file?.content).toContain('seed=\n');
  });

  it('uses one Factorio save stem and avoids temporary or doubled file extensions', () => {
    const problem = (name: string) =>
      validateVariables(factorio, {
        RCON_PASSWORD: 'fixture-password',
        SAVE_NAME: name,
      }).errors['variables.SAVE_NAME'];
    for (const name of [
      '.',
      '..',
      '../old',
      'a/b',
      'order\\2',
      '--help',
      'a\0b',
      'name.tmp',
      'MAP.ZIP',
      'name ',
    ]) {
      expect(problem(name), name).toBeDefined();
    }
    for (const name of ['Blue circuits 2.0', '_autosave1', '世界 2', 'a'.repeat(64)]) {
      expect(problem(name), name).toBeUndefined();
    }
  });

  it('produces valid JSON for a JSON template', () => {
    const { values } = validateVariables(factorio, {
      RCON_PASSWORD: 'hunter2hunter2',
      SERVER_NAME: 'The "Best" Server',
    });
    const settings = renderFileTemplates(factorio, values).find(
      (file) => file.path === 'config/server-settings.json',
    );
    expect(settings).toBeDefined();
    const parsed = JSON.parse(settings?.content ?? '') as { name: string; max_players: number };
    expect(parsed.name).toBe('The "Best" Server');
    expect(parsed.max_players).toBe(0);
  });

  it('cannot be used to forge an extra config line', () => {
    const { values } = validateVariables(terraria, { MOTD: 'hello\npassword=letmein' });
    const [file] = renderFileTemplates(terraria, values);
    expect(file?.content).not.toContain('\npassword=letmein');
    expect(file?.content).toContain('password=\n');
  });

  it('refuses an unknown placeholder rather than emptying it', () => {
    const forged: Blueprint = {
      ...terraria,
      files: [
        {
          path: 'config/serverconfig.txt',
          template: 'password={{NOT_DECLARED}}\n',
          format: 'properties',
          overwrite: true,
        },
      ],
    };
    expect(() => renderFileTemplates(forged, {})).toThrow(PlatterError);
    expect(() => renderFileTemplates(forged, {})).toThrow(/NOT_DECLARED/);
  });
});

describe('buildEnvironment', () => {
  it('routes the Zomboid UDP setting to the direct game port on existing servers', () => {
    const game = getBlueprint('project-zomboid');
    const env = buildEnvironment(game, { UDP_PORT: '8766' }, serverContext());
    expect(env['DEFAULT_PORT']).toBe('16261');
    expect(env['UDP_PORT']).toBe('16262');
    expect(game.ports.find((port) => port.name === 'direct')).toMatchObject({
      containerPort: Number(env['UDP_PORT']),
      protocol: 'udp',
    });
  });

  it('uses runtime image ownership knobs only where supported', () => {
    for (const key of ['valheim', 'palworld', 'satisfactory', 'factorio', 'enshrouded']) {
      const game = getBlueprint(key);
      expect(game.runAsEnv).toEqual({ uid: 'PUID', gid: 'PGID' });
      expect(game.variables.some((v) => ['PUID', 'PGID'].includes(v.key))).toBe(false);
    }
    expect(getBlueprint('minecraft-java').runAsEnv).toEqual({ uid: 'UID', gid: 'GID' });
    // CS2 only has build arguments, not runtime ownership settings.
    expect(getBlueprint('counter-strike-2').runAsEnv).toBeNull();
  });

  it('sizes the Java heap below the container limit', () => {
    const minecraft = getBlueprint('minecraft-java');
    const { values } = validateVariables(minecraft, { EULA: 'true' });
    const environment = buildEnvironment(minecraft, values, serverContext());

    const heap = Number(environment['MAX_MEMORY']?.replace(/M$/, ''));
    expect(heap).toBeGreaterThan(0);
    expect(heap).toBeLessThan(4096);
    expect(environment['INIT_MEMORY']).toBe(environment['MAX_MEMORY']);
    expect(environment['EULA']).toBe('true');
    expect(environment['SERVER_PORT']).toBe('25565');
  });

  it('leaves an explicit memory override alone', () => {
    const minecraft = getBlueprint('minecraft-java');
    const { values } = validateVariables(minecraft, { EULA: 'true', MEMORY: '3G' });
    const environment = buildEnvironment(minecraft, values, serverContext());
    expect(environment['MEMORY']).toBe('3G');
    expect(environment['MAX_MEMORY']).toBeUndefined();
  });

  it('advertises the published host port for Palworld', () => {
    const palworld = getBlueprint('palworld');
    const { values } = validateVariables(palworld, {});
    const environment = buildEnvironment(palworld, values, serverContext());
    expect(environment['PUBLIC_PORT']).toBe('25731');
    expect(environment['PORT']).toBe('8211');
  });

  it('omits empty values instead of exporting KEY=', () => {
    const minecraft = getBlueprint('minecraft-java');
    const { values } = validateVariables(minecraft, { EULA: 'true' });
    const environment = buildEnvironment(minecraft, values, serverContext());
    expect(environment['SEED']).toBeUndefined();
    expect(Object.values(environment).every((value) => value.length > 0)).toBe(true);
  });

  it('sizes the Zomboid heap below the container limit too', () => {
    const zomboid = getBlueprint('project-zomboid');
    const { values } = validateVariables(zomboid, {
      ADMIN_PASSWORD: 'hunter2hunter2',
      RCON_PASSWORD: 'hunter2hunter2',
    });
    const environment = buildEnvironment(
      zomboid,
      values,
      serverContext({ limits: { memoryMb: 8192, cpuCores: 4 } }),
    );
    expect(Number(environment['MAX_RAM']?.replace(/m$/, ''))).toBeLessThan(8192);
  });
});

/**
 * Settings that easy mode must never be able to hide.
 *
 * `advanced: true` on a variable is what removes it from the form for anybody who has not
 * turned advanced mode on, and the flag is set per blueprint by hand. These four are the
 * ones where hiding turns a five-second fix into a failure nobody can diagnose:
 *
 *   - `EULA` is required. A server that cannot be created is not an advanced problem.
 *   - `ENABLE_WHITELIST` is how somebody keeps strangers off a server that is already being
 *     joined by strangers, which is exactly when they will go looking for it.
 *   - `ONLINE_MODE` is the supported answer when a friend's account will not authenticate,
 *     or the server is on a LAN that cannot reach Mojang. Editing `server.properties` by
 *     hand does not survive a restart — the image re-derives the value from the environment
 *     on every boot — so with the field hidden there is no route to it at all.
 *
 * A test rather than a comment because the flag is one word on one line, and the cost of
 * getting it wrong is paid by the person least able to work out what happened.
 */
describe('variables easy mode must not hide', () => {
  const PINNED = ['EULA', 'ENABLE_WHITELIST', 'ONLINE_MODE'] as const;

  for (const blueprint of blueprints) {
    for (const key of PINNED) {
      const variable = blueprint.variables.find((entry) => entry.key === key);
      if (!variable) continue;

      it(`keeps ${key} visible on ${blueprint.key}`, () => {
        expect(variable.advanced ?? false).toBe(false);
      });
    }
  }

  it('never marks a required variable advanced, on any blueprint', () => {
    const hidden = blueprints.flatMap((blueprint) =>
      blueprint.variables
        .filter((variable) => variable.required === true && variable.advanced === true)
        .map((variable) => `${blueprint.key}.${variable.key}`),
    );

    expect(hidden, 'a required field behind a preference cannot be filled in').toEqual([]);
  });
});

describe('image settings for survival games', () => {
  const valheim = getBlueprint('valheim');
  const settings = { SERVER_PASS: 'fixture' };
  const defaults = { UPDATE_CRON: '*/15 * * * *', RESTART_CRON: '' };
  it('distinguishes a disabled Valheim schedule from an omitted setting', () => {
    expect(validateVariables(valheim, settings).values).toMatchObject(defaults);
    expect(buildEnvironment(valheim, settings, serverContext())).toMatchObject(defaults);
    const disabled = { UPDATE_CRON: '', RESTART_CRON: '' };
    const { ok, values } = validateVariables(valheim, {
      ...settings,
      ...disabled,
      SERVER_ARGS: '',
      OTHER: '',
    });
    expect(ok).toBe(true);
    expect(values).toMatchObject(disabled);
    const env = buildEnvironment(valheim, values, serverContext());
    expect(env).toMatchObject(disabled);
    expect(buildEnvironment(valheim, { UPDATE_CRON: '  ' }, serverContext())).toMatchObject(
      disabled,
    );
    expect(env).not.toHaveProperty('OTHER');
    expect(env).not.toHaveProperty('SERVER_ARGS');
    expect(
      buildEnvironment({ ...valheim, key: 'another' }, disabled, serverContext()),
    ).not.toHaveProperty('UPDATE_CRON');
  });

  it.each([
    '0 0 1 1 0',
    '59 23 31 12 6',
    '*/5 8-17 * Jan,feb Mon-Fri',
    '0\t4 * * SAT,sun',
    '0 23-2 * dec-jan fri-mon',
    '1' + ' '.repeat(56) + '* * * *',
    '@daily',
    ' @daily  ',
    '@midnight',
    '@weekly',
    '@monthly',
    '@yearly',
    '@annually',
    '@hourly',
    '@reboot',
  ])('keeps BusyBox schedule %s unchanged', (schedule) => {
    const supplied = { UPDATE_CRON: schedule, RESTART_CRON: schedule };
    const result = validateVariables(valheim, { ...settings, ...supplied });
    expect(result.ok).toBe(true);
    expect(buildEnvironment(valheim, result.values, serverContext())).toMatchObject(supplied);
  });

  it.each([
    '60 1 * * *',
    '1 24 * * *',
    '0 0 0 * *',
    '0 0 32 * *',
    '0 0 1 0 *',
    '0 0 1 13 *',
    '0 0 * * 7',
    '*/0 2 * * *',
    '*/2147483648 2 * * *',
    '0 3 * * Fri\n',
    '* */ * * *',
    '* *- * * *',
    '* * * JAN, *',
    '0 3 * * friday',
    '0 3 * * Mon-Fry',
    '* * * ? *',
    '0 1 * *',
    '* * * * * *',
    '@weekly extra',
    '@sometimes',
    '@daily\n',
    '* * * * *\n0 1 * * *',
    '1' + ' '.repeat(57) + '* * * *',
  ])('rejects unsupported BusyBox schedule %j on edit and legacy launch', (schedule) => {
    const supplied = { ...settings, UPDATE_CRON: schedule, RESTART_CRON: schedule };
    const result = validateVariables(valheim, supplied);
    expect(result.errors).toMatchObject({
      'variables.UPDATE_CRON': [expect.stringMatching(/64|cron/)],
      'variables.RESTART_CRON': [expect.stringMatching(/64|cron/)],
    });
    expect(() => buildEnvironment(valheim, supplied, serverContext())).toThrow(/settings/);
  });

  it('translates Rust flags into literal numeric switches without changing stored values', () => {
    const rust = getBlueprint('rust');
    expect(buildEnvironment(rust, {}, serverContext())).toMatchObject({
      RUST_RCON_WEB: '1',
      RUST_OXIDE_ENABLED: '0',
      RUST_UPDATE_CHECKING: '0',
    });
    const choices = {
      RUST_RCON_WEB: 'false',
      RUST_OXIDE_ENABLED: 'true',
      RUST_UPDATE_CHECKING: 'true',
    };
    const { ok, values } = validateVariables(rust, {
      ...choices,
      RUST_RCON_PASSWORD: 'test-fixture',
    });
    expect(ok).toBe(true);
    expect(buildEnvironment(rust, values, serverContext())).toMatchObject({
      RUST_RCON_WEB: '0',
      RUST_OXIDE_ENABLED: '1',
      RUST_UPDATE_CHECKING: '1',
    });
    expect(values).toMatchObject(choices);
  });

  it('maps the existing DST 32-bit choice to x86 and caps supervisor shutdown at 720s', () => {
    const dst = getBlueprint('dont-starve-together');
    expect(buildEnvironment(dst, {}, serverContext()).DST_SERVER_ARCH).toBe('amd64');
    expect(
      buildEnvironment(dst, { DST_SERVER_ARCH: 'i386' }, serverContext()).DST_SERVER_ARCH,
    ).toBe('x86');
    expect(dst.stop.timeoutSeconds).toBe(720);
    expect(
      blueprintSchema.safeParse({ ...dst, stop: { ...dst.stop, timeoutSeconds: 721 } }).success,
    ).toBe(false);
  });
});

describe('Bedrock launcher settings', () => {
  const game = getBlueprint('minecraft-bedrock');
  const settings = { EULA: 'false', SERVER_PUBLIC_IP: '192.0.2.9' };
  const gamePort = {
    name: 'game',
    hostIp: '0.0.0.0',
    hostPort: 25180,
    containerPort: 25180,
    protocol: 'udp' as const,
    primary: true,
  };
  const signalPort = { ...gamePort, name: 'signal', protocol: 'tcp' as const, primary: false };
  const current = serverContext({ allocations: [gamePort, signalPort] });
  const oldGame = { ...gamePort, containerPort: 19132 };

  it.each(['LATEST', 'PREVIEW', '1.26.70.24', '1.26.71.1'])(
    'matches both game protocols to the host number for %s',
    (VERSION) => {
      const result = validateVariables(game, {
        ...settings,
        VERSION,
        SERVER_UDP_PORTS: '<public_ip>:20000:20000',
        SERVER_PORT: '30000',
        SERVER_IP: 'bad',
        TRANSPORT: 'raknet',
        ENABLE_SSH: 'true',
      });
      expect(result.ok).toBe(true);
      const env = buildEnvironment(game, result.values, current);
      expect(game.image).toBe('itzg/minecraft-bedrock-server:2026.12.2');
      expect(env).toMatchObject({
        ...settings,
        VERSION,
        SERVER_PORT: '25180',
        SERVER_UDP_PORTS: '25180',
      });
      for (const key of ['SERVER_IP', 'TRANSPORT', 'ENABLE_SSH'])
        expect(env).not.toHaveProperty(key);
    },
  );

  it.each(['EXISTING', '1.21.0.03', '1.26.49.1'])(
    'keeps a legacy UDP installation for %s',
    (VERSION) => {
      const result = validateVariables(game, { VERSION, EULA: 'false' });
      expect(result.ok).toBe(true);
      const env = buildEnvironment(game, result.values, serverContext({ allocations: [oldGame] }));
      expect(env.SERVER_PORT).toBe('19132');
      expect(env).not.toHaveProperty('SERVER_UDP_PORTS');
      expect(env).not.toHaveProperty('SERVER_PUBLIC_IP');
      expect(() => buildEnvironment(game, result.values, current)).toThrow(/newer Bedrock/);
      expect(validateVariables(game, { ...settings, VERSION }).ok).toBe(false);
    },
  );

  it('does not launch a moving version on stale, incomplete or repurposed bindings', () => {
    for (const allocations of [
      [],
      [oldGame],
      [gamePort],
      [signalPort],
      [gamePort, { ...signalPort, hostPort: 31200 }],
      [gamePort, { ...signalPort, hostIp: '127.0.0.1' }],
      [gamePort, { ...signalPort, containerPort: 19132 }],
      [gamePort, { ...signalPort, primary: true }],
      [gamePort, { ...signalPort, protocol: 'udp' as const }],
      [gamePort, signalPort, { ...signalPort, name: 'admin' }],
    ]) {
      expect(() => buildEnvironment(game, settings, serverContext({ allocations }))).toThrow(
        PlatterError,
      );
    }
    for (const SERVER_PUBLIC_IP of [
      '',
      'localhost',
      '<public_ip>',
      '127.0.0.1',
      '192.0.2.1:19132',
    ]) {
      const values = { ...settings, SERVER_PUBLIC_IP };
      expect(validateVariables(game, values).ok).toBe(false);
      expect(() => buildEnvironment(game, values, current)).toThrow(/IPv4/);
    }
    const transition = { ...settings, VERSION: '1.26.66.1' };
    expect(validateVariables(game, transition).ok).toBe(false);
    expect(() => buildEnvironment(game, transition, current)).toThrow(/1.26.70/);
  });

  it('normalizes permitted name lists without adding privileges, startup archives or hidden ports', () => {
    const result = validateVariables(game, {
      ...settings,
      ALLOW_LIST: 'true',
      ALLOW_LIST_USERS: ' Rose White,\n Harper ',
      OPS: '1000000000000000,\r\n Ada Blue',
      MEMBERS: 'bad',
      VISITORS: 'bad',
      MC_PACK: '/data/ignore',
      FORCE_WORLD_COPY: 'true',
      SERVER_PORT: '1',
    });
    expect(result.ok).toBe(true);
    const env = buildEnvironment(game, result.values, current);
    expect(env).toMatchObject({
      EULA: 'false',
      ALLOW_LIST: 'true',
      ALLOW_LIST_USERS: 'Rose White,Harper',
      OPS: '1000000000000000,Ada Blue',
      SERVER_PORT: '25180',
    });
    for (const key of ['MC_PACK', 'FORCE_WORLD_COPY', 'MEMBERS', 'VISITORS'])
      expect(env).not.toHaveProperty(key);
  });

  it('keeps name to XUID pairs and permits a file-managed allow list with no users variable', () => {
    const enabled = { ...settings, ALLOW_LIST: 'true' };
    const pairs = validateVariables(game, {
      ...enabled,
      ALLOW_LIST_USERS: 'Rose : 1234567890, Oliver:0987654321',
    });
    expect(pairs.values.ALLOW_LIST_USERS).toBe('Rose:1234567890,Oliver:0987654321');
    const managed = validateVariables(game, { ...enabled, ALLOW_LIST_USERS: '', OPS: '' });
    expect(managed.ok).toBe(true);
    const env = buildEnvironment(game, managed.values, current);
    expect(env.ALLOW_LIST).toBe('true');
    expect(env).not.toHaveProperty('OPS');
    expect(env).not.toHaveProperty('ALLOW_LIST_USERS');
  });

  it.each([
    ['ALLOW_LIST_USERS', 'Rose:123, Oliver'],
    ['ALLOW_LIST_USERS', 'Rose:text'],
    ['ALLOW_LIST_USERS', 'Rose:1:2'],
    ['ALLOW_LIST_USERS', ',,'],
    ['OPS', 'Rose:123'],
    ['OPS', '  '],
    ['MAX_PLAYERS', '2.5'],
    ['VIEW_DISTANCE', '8.5'],
    ['TICK_DISTANCE', '4.5'],
    ['PLAYER_IDLE_TIMEOUT', '0.5'],
    ['LEVEL_NAME', '.'],
    ['LEVEL_NAME', '..'],
    ['LEVEL_NAME', ' world '],
  ])('rejects an ambiguous %s value %j', (key, value) => {
    expect(
      validateVariables(game, { ...settings, ALLOW_LIST: 'true', [key]: value }).errors[
        'variables.' + key
      ],
    ).toHaveLength(1);
  });
  it('requires a deliberate access choice when an allow-list setting would be overridden', () => {
    for (const requested of [{}, { ALLOW_LIST: 'false' }]) {
      const result = validateVariables(game, {
        ...settings,
        ...requested,
        ALLOW_LIST_USERS: 'Rose',
      });
      expect(result.errors['variables.ALLOW_LIST_USERS']).toEqual([
        expect.stringContaining('clear Allowed players'),
      ]);
    }
  });
});
