import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, afterEach, beforeEach, expect, it, vi } from 'vitest';
import { prisma } from '../../db.js';
import { Deferred } from '../../lib/async.js';
import { loadAuthUser } from '../../plugins/auth.js';
import {
  buildTestApp,
  closeTestHarness,
  createTestUser,
  resetDatabase,
} from '../../test/helpers.js';
import {
  pruneExpiredSessions,
  startSessionCleanup,
  stopSessionCleanup,
} from '../session-cleanup.js';

const app = await buildTestApp();
beforeEach(async () => {
  await resetDatabase();
});
afterEach(async () => {
  await stopSessionCleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});
afterAll(async () => {
  await app.close();
  await closeTestHarness();
});

it('upgrades existing families without changing sessions and indexes active and expiry lookups', () => {
  const db = new DatabaseSync(':memory:');
  function migrate(name: string) {
    db.exec(
      readFileSync(
        new URL(`../../../prisma/migrations/${name}/migration.sql`, import.meta.url),
        'utf8',
      ),
    );
  }
  try {
    migrate('00000000000000_init');
    db.exec(`
      INSERT INTO "User" (id,email,username,displayName,passwordHash,updatedAt)
        VALUES ('a','a@example.test','a','a','fixture',0);
      INSERT INTO "Session" (id,userId,tokenHash,familyId,expiresAt,revokedAt)
        VALUES ('old','a','old','f',1000,10),('new','a','new','f',2000,NULL);
    `);
    const sessions = () => db.prepare('SELECT * FROM "Session" ORDER BY id').all();
    const before = sessions();
    migrate('20261226030000_session_family_lookup');
    expect(sessions()).toEqual(before);
    const plan = (query: string) =>
      db
        .prepare('EXPLAIN QUERY PLAN ' + query)
        .all()
        .map((row) => row.detail)
        .join(' ');
    expect(
      plan(`SELECT id FROM "User" WHERE id=? AND EXISTS (
      SELECT userId FROM "Session" WHERE familyId=? AND revokedAt IS NULL AND expiresAt>? AND userId="User".id
    )`),
    ).toContain('Session_familyId_revokedAt_expiresAt_idx');
    expect(plan('SELECT id FROM "Session" WHERE expiresAt<=? LIMIT ?')).toContain(
      'Session_expiresAt_idx',
    );
    expect(
      db
        .prepare('PRAGMA index_list("Session")')
        .all()
        .map((row) => row.name),
    ).not.toContain('Session_familyId_idx');
  } finally {
    db.close();
  }
});

it('removes active and spent rows exactly at their own expiration, never one millisecond early', async () => {
  const { id: userId } = await createTestUser();
  vi.useFakeTimers({ toFake: ['Date'] });
  const now = Date.now();
  await prisma.session.createMany({
    data: [-1, 0, 1].flatMap((delta) =>
      ['active', 'spent'].map((kind) => ({
        id: kind + delta,
        tokenHash: kind + delta,
        familyId: 'family',
        userId,
        expiresAt: new Date(now + delta),
        revokedAt: kind === 'spent' ? new Date(now - 100) : null,
      })),
    ),
  });
  expect(await pruneExpiredSessions()).toBe(4);
  expect(
    await prisma.session.findMany({
      where: { familyId: 'family' },
      select: { id: true },
      orderBy: { id: 'asc' },
    }),
  ).toEqual([{ id: 'active1' }, { id: 'spent1' }]);
  vi.setSystemTime(now + 1);
  expect(await pruneExpiredSessions()).toBe(2);
  expect(await prisma.session.count()).toBe(1);
});

it('bounds concurrent sweeps and keeps replay detection during rotation', async () => {
  const user = await createTestUser();
  const browser = await app.issueRefreshToken(user);
  const other = await app.issueRefreshToken(user);
  await prisma.session.createMany({
    data: Array.from({ length: 260 }, (_, i) => ({
      id: 'expired' + i,
      tokenHash: 'expired' + i,
      userId: user.id,
      familyId: browser.familyId,
      expiresAt: new Date(1000),
      revokedAt: new Date(100),
    })),
  });
  const [a, b] = await Promise.all([
    pruneExpiredSessions(),
    pruneExpiredSessions(),
    app.rotateRefreshToken(browser.token),
  ]);
  expect([a, b]).toEqual([128, 128]);
  expect(await pruneExpiredSessions()).toBe(4);
  expect(await loadAuthUser(user.id, browser.familyId)).toBeTruthy();
  await expect(app.rotateRefreshToken(browser.token)).rejects.toMatchObject({
    code: 'token_expired',
  });
  expect(await loadAuthUser(user.id, browser.familyId)).toBeNull();
  expect(await loadAuthUser(user.id, other.familyId)).toBeTruthy();
  expect(await pruneExpiredSessions()).toBe(0);
});

it('runs once at boot, retries quietly, skips overlaps and drains on shutdown', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const gate = new Deferred<{ count: number }>();
  const warn = vi.fn();
  const sessions: { deleteMany(): Promise<{ count: number }> } = prisma.session;
  const remove = vi
    .spyOn(sessions, 'deleteMany')
    .mockRejectedValueOnce(new Error('private fixture'))
    .mockReturnValueOnce(gate.promise)
    .mockResolvedValue({ count: 0 });
  try {
    startSessionCleanup({ warn });
    startSessionCleanup({ warn });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(warn).toHaveBeenCalledOnce();
    expect(warn.mock.calls.flat().join(' ')).not.toContain('private fixture');
    expect(remove).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(remove).toHaveBeenCalledTimes(2);
    const drained = vi.fn();
    const done = stopSessionCleanup().then(drained);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(drained).not.toHaveBeenCalled();
    gate.resolve({ count: 0 });
    await done;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(remove).toHaveBeenCalledTimes(2);
    startSessionCleanup({ warn });
    await stopSessionCleanup();
    expect(remove).toHaveBeenCalledTimes(3);
  } finally {
    gate.resolve({ count: 0 });
  }
});

it('rejects an expired spent token before and after cleanup without revoking its successor', async () => {
  const user = await createTestUser();
  const old = await app.issueRefreshToken(user);
  const current = await app.rotateRefreshToken(old.token);
  await prisma.session.update({
    where: { id: old.sessionId },
    data: { expiresAt: new Date(Date.now() - 1) },
  });
  await expect(app.rotateRefreshToken(old.token)).rejects.toMatchObject({ code: 'token_expired' });
  expect(await loadAuthUser(user.id, old.familyId)).toBeTruthy();
  expect(await pruneExpiredSessions()).toBe(1);
  await expect(app.rotateRefreshToken(old.token)).rejects.toMatchObject({ code: 'token_expired' });
  expect((await app.rotateRefreshToken(current.token)).familyId).toBe(old.familyId);
});
