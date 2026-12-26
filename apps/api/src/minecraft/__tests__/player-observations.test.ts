import { describe, expect, it } from 'vitest';
import { getBlueprint } from '../../services/blueprints.js';
import { assertPlayerName, compilePlayerSignals, matchPlayerEvent } from '../players.js';

const match = (game: string, line: string) =>
  matchPlayerEvent(line, compilePlayerSignals(getBlueprint(game).signals, game));

describe('display names from game announcements', () => {
  const name = '[Chat] Zoë 山田 the Third';
  it.each([
    [
      'rust',
      `127.0.0.1:50/10000000000000000/${name} joined [windows/10000000000000000]`,
      `127.0.0.1:50/10000000000000000/${name} disconnecting: quit`,
    ],
    [
      'counter-strike-2',
      `L 01/01/2026 - 12:00:02: "${name}<2><[U:1:1234]><>" connected, address "127.0.0.1:27005"`,
      `"${name}<2><[U:1:1234]><CT>" disconnected (reason "quit")`,
    ],
    [
      'factorio',
      `2026-01-01 12:00:02 [JOIN] ${name} joined the game`,
      `2026-01-01 12:00:30 [LEAVE] ${name} left the game`,
    ],
    ['terraria', `${name} has joined.`, `${name} has left.`],
    [
      'dont-starve-together',
      `[00:01:05]: [Join Announcement] ${name}`,
      `[00:01:50]: [Leave Announcement] ${name}`,
    ],
  ])(
    'keeps the full %s display name, including spaces, clan tags and Unicode',
    (game, join, leave) => {
      expect(match(game, join)).toEqual({ kind: 'join', name });
      expect(match(game, leave)).toEqual({ kind: 'leave', name });
    },
  );

  it('keeps spaced Bedrock gamertags distinct and excludes the account identifier', () => {
    for (const name of ['Ada East', 'Ada West']) {
      for (const [verb, kind] of [
        ['connected', 'join'],
        ['disconnected', 'leave'],
      ]) {
        const line = `[INFO] Player ${verb}: ${name}, xuid: 1000000000000000`;
        expect(match('minecraft-bedrock', line)).toEqual({ kind, name });
      }
    }
  });

  it('treats a Valheim spawn as a sighting and never identifies a player by a socket', () => {
    expect(match('valheim', `Got character ZDOID from ${name} : 123:1`)).toEqual({
      kind: 'join',
      name,
    });
    expect(match('valheim', 'Closing socket 10000000000000000')).toBeNull();
  });

  it.each([
    ['rust', '[CHAT] Alice: /10000000000000000/Bob joined [windows/10000000000000000]'],
    ['counter-strike-2', '"Alice<1><[U:1:1234]><>" say "Bob<2><[U:1:123]><>" disconnected'],
    ['factorio', '2026-01-01 12:00:02 [CHAT] Alice: [JOIN] Bob joined the game'],
    ['terraria', '<Alice Smith> Bob has joined.'],
    ['dont-starve-together', '[00:01:05]: [Say] Alice: [Join Announcement] Bob'],
    ['valheim', '[Chat] Alice: Got character ZDOID from Bob : 123:1'],
  ])('ignores echoed chat in %s', (game, line) => expect(match(game, line)).toBeNull());

  it.each(['   ', '\u200b', 'a\u202eb', 'a\x00b', 'x'.repeat(129)])(
    'drops unusable display name %j',
    (value) => {
      expect(match('factorio', `[JOIN] ${value} joined the game`)).toBeNull();
    },
  );

  it('keeps names display-only, normalizes canonical Unicode and strips terminal escapes', () => {
    expect(match('factorio', '[JOIN] \x1b[32mCafe\u0301\x1b[0m joined the game')).toEqual({
      kind: 'join',
      name: 'Café',
    });
    expect(() => assertPlayerName(name)).toThrow();
    expect(match('minecraft-java', '[CHAT] <Alice> Bob joined the game')).toBeNull();
    expect(match('minecraft-java', '[Server thread/INFO]: Alice joined the game')).toEqual({
      kind: 'join',
      name: 'Alice',
    });
  });

  it.each(['project-zomboid', 'palworld', 'enshrouded', 'satisfactory'])(
    'never invents signals for %s',
    (game) => {
      expect(match(game, '[JOIN] Alice joined the game')).toBeNull();
    },
  );
});
