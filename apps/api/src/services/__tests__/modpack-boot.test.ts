import { describe, expect, it, vi } from 'vitest';
import { LogDecoder } from '../../orchestration/log-decoder.js';
import { LogHub } from '../../orchestration/log-buffer.js';
import type { ContainerState } from '../../orchestration/driver.js';
import {
  attemptedPack,
  stagedPack,
  describePackBoot,
  PackStartup,
  pingBoot,
  readyPack,
} from '../modpack-boot.js';

const boot = { id: 'private-id', startedAt: '2026-01-01T01:00:00.123123456Z' };
const state: ContainerState = {
  ...boot,
  exists: true,
  running: true,
  state: 'running',
  exitCode: null,
  finishedAt: null,
  restarting: false,
  oomKilled: false,
};
const release = {
  VERSION: '1.21.1',
  MODRINTH_MODPACK: 'Pack1234',
  MODRINTH_VERSION: 'First123',
  MODRINTH_LOADER: 'fabric',
  JAVA_VERSION: '21',
  MEMORY: '',
};
const attemptedAt = new Date('2026-01-01T01:00:00.122Z');
const line = '[10:34:10] [main/INFO]: Loading Minecraft 1.21.1 with Fabric Loader 0.16.1';
const attempted = attemptedPack(release, 4096, boot.id, attemptedAt);
const live = async () => state;
function finished(...lines: string[]) {
  const startup = new PackStartup();
  for (const text of lines) startup.observe(boot, text);
  return readyPack(attempted, startup.ready(boot))!;
}
const read = (raw: string | null, inspect = live) =>
  describePackBoot(raw, release, 4096, '0.16.1', inspect);

describe('Modrinth boot evidence', () => {
  it('attaches private provenance only to whole Docker lines after the inspected start', () => {
    const decoder = new LogDecoder(true, boot);
    const data = ['', boot.startedAt + ' ', '2026-01-01T00:59:59Z ', '2026-01-01T01:00:01Z ']
      .map((prefix) => prefix + line + '\n')
      .join('');
    const lines = [...decoder.push(Buffer.from(data))];
    expect(lines.map((row) => row.boot)).toEqual([undefined, undefined, undefined, boot]);
    const hub = new LogHub('fixture');
    const listen = vi.fn();
    hub.subscribe(listen);
    hub.append(lines[3]!);
    expect(listen).toHaveBeenCalledWith(expect.objectContaining({ type: 'line', boot }));
    expect(hub.backlog()[0]).not.toHaveProperty('boot');
    expect(JSON.stringify(hub.backlog())).not.toContain(boot.id);
    const long = [
      ...decoder.push(Buffer.from('2026-01-01T01:00:01Z ' + 'a'.repeat(80_000) + line + '\n')),
    ];
    expect(long.every((row) => row.wrapped && !row.boot)).toBe(true);
    expect([...decoder.push(Buffer.from('2026-01-01T01:00:02Z ' + line))]).toEqual([]);
    expect([...decoder.flush()][0]?.boot).toBeUndefined();
  });
  it.each([
    ['fabric', '0.16.1', '\u001b[0m' + line + '\u001b[0m'],
    ['quilt', '0.27.1', '[main/INFO]: Loading Minecraft 1.21.1 with Quilt Loader 0.27.1'],
    [
      'forge',
      '52.0.6',
      '[12:01:03] [modloading-worker-0/INFO] [ne.mi.co.ForgeMod/FORGEMOD]: Forge mod loading, version 52.0.6, for MC 1.21.1 with MCP 20240808.104432',
    ],
    [
      'neoforge',
      '21.1.6-beta',
      '2026-01-01 12:01:03 [modloading-worker-1/INFO] [ne.ne.ne.co.NeoForgeMod/NEOFORGE-MOD]: NeoForge mod loading, version 21.1.6-beta, for MC 1.21.1',
    ],
  ])(
    'compares the acknowledged %s loader, build and game without storing log text',
    async (loader, version, text) => {
      const vars = { ...release, MODRINTH_LOADER: loader };
      const startup = new PackStartup();
      startup.observe(boot, text);
      startup.observe(boot, text);
      const raw = readyPack(attemptedPack(vars, 4096, boot.id, attemptedAt), startup.ready(boot))!;
      expect(raw).not.toContain(version);
      expect(raw).not.toContain('INFO');
      const output = await describePackBoot(raw, vars, 4096, version, live);
      expect(output).toMatchObject({ state: 'ready', settingsChanged: false, loader: 'same' });
      expect(JSON.stringify(output)).not.toContain(boot.id);
      expect(await describePackBoot(raw, vars, 4096, '99.0.0', live)).toMatchObject({
        loader: 'different',
      });
      expect(await describePackBoot(raw, vars, 4096, null, live)).toMatchObject({
        loader: 'unavailable',
      });
    },
  );
  it('keeps ambiguous, unrelated and stale boot messages inconclusive', async () => {
    const replay = new PackStartup();
    replay.observe({ ...boot, id: 'other' }, line);
    expect(replay.ready(boot).loader).toBeNull();
    expect(readyPack(attempted, { ...boot, id: 'new', loader: null })).toBeUndefined();
    for (const texts of [
      [line, line.replace('0.16.1', '0.17.0')],
      ['[Server thread/INFO]: <Player> ' + line],
      ['[main/INFO]: [Plugin] ' + line],
      ['[init] ' + line],
      [line + 'x'.repeat(500)],
      ['[main/INFO]: Loading Minecraft 1.21.1 with Fabric Loader provider.invalid'],
      [
        '[main/INFO] [QuiltLoader/GameProvider]: Loading Minecraft 1.21.1 with Fabric Loader 0.16.1',
      ],
      [],
    ]) {
      expect((await read(finished(...texts))).loader).toBe('unavailable');
    }
    expect((await read(finished(line.replace('1.21.1', '1.20.1')))).loader).toBe('different');
    for (const change of [
      { id: 'other' },
      { startedAt: '2026-01-01T01:00:00.123123457Z' },
      { running: false },
      { restarting: true },
      { state: 'paused' },
    ]) {
      expect((await read(finished(line), async () => ({ ...state, ...change }))).loader).toBe(
        'unavailable',
      );
    }
    expect(
      (
        await read(finished(line), async () => {
          throw Error('private');
        })
      ).loader,
    ).toBe('unavailable');
    expect(pingBoot({ ...state, minecraftResponding: true })).toBeUndefined();
    expect(
      pingBoot({ ...state, minecraftResponding: true, minecraftProbeSinceBoot: true }),
    ).toEqual(boot);
  });
  it('keeps settings changes separate from attempts, staging, edited secrets and different pins', async () => {
    expect(await read(stagedPack(release))).toMatchObject({
      state: 'staged',
      settingsChanged: null,
      attemptedAt: null,
    });
    expect(await read(attempted)).toMatchObject({
      state: 'attempted',
      settingsChanged: false,
      readyAt: null,
    });
    for (const changes of [{ JAVA_VERSION: '25' }, { MEMORY: '2G' }]) {
      expect(
        (await describePackBoot(attempted, { ...release, ...changes }, 4096, null)).settingsChanged,
      ).toBe(true);
    }
    expect((await describePackBoot(attempted, release, 8192, null)).settingsChanged).toBe(true);
    expect(
      (await describePackBoot(attempted, { ...release, RCON_PASSWORD: 'fixture' }, 4096, null))
        .settingsChanged,
    ).toBe(false);
    expect(
      (await describePackBoot(attempted, { ...release, MODRINTH_VERSION: 'Other123' }, 4096, null))
        .state,
    ).toBe('unknown');
  });
  it('treats missing, malformed, oversized and mismatched private checkpoints as unknown', async () => {
    const inspect = vi.fn(live);
    for (const input of [
      null,
      'invalid',
      '{}',
      '[]',
      attempted.padEnd(1025),
      attempted.replace('attempted', 'newer'),
      finished(line).replace('readyAt', 'different'),
      JSON.stringify({ ...JSON.parse(finished(line)), extra: 'field' }),
    ]) {
      expect(await read(input, inspect)).toEqual({
        state: 'unknown',
        settingsChanged: null,
        attemptedAt: null,
        readyAt: null,
        loader: 'unavailable',
      });
    }
    expect(inspect).not.toHaveBeenCalled();
  });
});
