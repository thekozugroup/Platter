import { expect, it } from 'vitest';
import { getBlueprint } from '../../services/blueprints.js';
import { compilePlayerSignals, matchPlayerEvent, parseListOutput } from '../players.js';

const java = compilePlayerSignals(getBlueprint('minecraft-java').signals);
it.each([
  '[12:00:00] [Server thread/INFO]: Ada joined the game',
  '[12:00:00 INFO]: Ada joined the game',
  '2026-01-01 12:00:00 [INFO] Ada joined the game',
  '[12:00:00] [Server thread/INFO] [minecraft/MinecraftServer]: Ada joined the game',
  '[Server thread/INFO] [minecraft/PlayerList]: Ada[/[2001:db8::1]:21000] logged in with entity id 2 at (0.0, 61.0, -0.5)',
  '[Server thread/INFO] [net.minecraft.server.players.PlayerList]: Ada[/203.0.113.10:10] logged in with entity id 3 at ([world]1.2, 60.1, 2.3)',
  '\x1b[0m[12:01:01 INFO]: \x1b[93mAda\x1b[m joined the game\x1b[0m',
  '[Server thread/INFO]: Ada (formerly known as Eve) joined the game',
])('recognizes an exact Java join with a supported logger %s', (line) => {
  expect(matchPlayerEvent(line, java)).toEqual({ kind: 'join', name: 'Ada' });
});
it('captures the complete account name only', () => {
  expect(matchPlayerEvent('[12:04:00 INFO]: §eX left the game', java)).toEqual({
    kind: 'leave',
    name: 'X',
  });
});
it.each([
  '[Server thread/INFO]: [Plugin] Ada joined the game',
  '[Server thread/INFO]: [Server] Ada joined the game',
  '[Server thread/INFO]: [CHAT] [VIP] Eve: Ada left the game',
  '[12:00:00 INFO]: Eve issued server command: /say Ada joined the game',
  '[12:00:00 INFO]: Eve lost connection: Ada joined the game',
  '[12:00:00 INFO]: Ada joined the game was the old message',
  '[Server thread/INFO]: Guest-Ada joined the game',
  '[Server thread/INFO]: Ada[/203.0.113.1:321] logged in with entity id unknown',
  '[12:00:00 INFO]: Ada joined the game\n[12:00:00 INFO]: Eve left the game',
  '[Async Chat Thread/INFO]: Ada joined the game',
])('ignores quoted or incomplete Java joins and leaves %s', (line) =>
  expect(matchPlayerEvent(line, java)).toBeNull(),
);

it.each([
  'not a username',
  'ReallyLongUsername123',
  'A-B',
  '(hidden)',
  '203.0.113.1',
  '[Admin]',
  '[[rank] Alice',
  'Ada (incomplete',
  'x'.repeat(8192),
])('never turns a partial token into a player', (raw) => {
  expect(parseListOutput('There are 2 of a max of 20 players online: Grace, ' + raw)).toMatchObject(
    { players: ['Grace'], complete: false },
  );
});
it('rejects impossible counts and non-list chat, and keeps decorated users intact', () => {
  expect(
    parseListOutput('There are ' + '9'.repeat(512) + ' of a max of 20 players online:'),
  ).toBeNull();
  expect(parseListOutput('<Bob> There are 0 of a max of 20 players online:')).toBeNull();
  expect(
    parseListOutput('There are 3/20 players online:\n[A] Alice, Bob (123), [VIP] Carol (1-2)'),
  ).toMatchObject({ players: ['Alice', 'Bob', 'Carol'], complete: true });
});
