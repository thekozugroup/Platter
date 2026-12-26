import { afterAll, expect, it, vi } from 'vitest';
import { prisma, writeTransaction } from '../../db.js';
import { Deferred } from '../../lib/async.js';

afterAll(async () => prisma.$disconnect());

it('releases the SQLite writer after rollback and admits queued work in arrival order', async () => {
  const entered = new Deferred<void>();
  const release = new Deferred<void>();
  const ordered: number[] = [];
  const first = writeTransaction(async (tx) => {
    await tx.user.create({
      data: {
        id: 'usr_rolledback',
        email: 'held@platter.test',
        username: 'held',
        displayName: 'Held',
        passwordHash: 'unused',
      },
    });
    entered.resolve();
    await release.promise;
    throw new Error('roll back the first write');
  });
  await entered.promise;
  const following = Array.from({ length: 10 }, (_, index) =>
    writeTransaction(async (tx) => {
      ordered.push(index);
      return tx.user.count({ where: { id: 'usr_rolledback' } });
    }),
  );
  expect(ordered).toEqual([]);
  release.resolve();
  await expect(first).rejects.toThrow('roll back the first write');
  expect(await Promise.all(following)).toEqual(following.map(() => 0));
  expect(ordered).toEqual(following.map((_, index) => index));
});

it('bounds queued work, removes expired entries and never invokes a cancelled callback', async () => {
  const entered = new Deferred<void>();
  const release = new Deferred<void>();
  const first = writeTransaction(async () => {
    entered.resolve();
    await release.promise;
  });
  await entered.promise;
  const work = vi.fn(async () => undefined);
  // Expire the queued deadlines without holding a SQLite write lock for
  // two real seconds. Leave the first transaction's signal untouched.
  const clocks = Array.from({ length: 64 }, () => new AbortController());
  const timeout = vi.spyOn(AbortSignal, 'timeout');
  try {
    for (const clock of clocks) timeout.mockReturnValueOnce(clock.signal);
    const waiting = Promise.all(
      clocks.map(() =>
        expect(writeTransaction(work)).rejects.toMatchObject({
          code: 'service_unavailable',
          retryable: true,
        }),
      ),
    );
    await expect(writeTransaction(work)).rejects.toMatchObject({
      code: 'rate_limited',
      retryable: true,
    });
    for (const clock of clocks) clock.abort();
    await waiting;
  } finally {
    timeout.mockRestore();
    release.resolve();
    await first;
  }
  expect(work).not.toHaveBeenCalled();
  await expect(writeTransaction((tx) => tx.user.count())).resolves.toBe(0);
});
