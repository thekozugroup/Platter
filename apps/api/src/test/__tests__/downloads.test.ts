import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { API_PREFIX } from '@platter/shared';
import { prisma } from '../../db.js';
import { newId } from '../../lib/ids.js';
import { serverBackupDir, serverDataDir } from '../../lib/paths.js';
import { generateApiKey } from '../../plugins/auth.js';
import {
  authHeaders,
  apiKeyHeaders,
  buildTestApp,
  closeTestHarness,
  createTestUser,
  ensureTestNode,
} from '../helpers.js';

const app = await buildTestApp();
const owner = await createTestUser();
const member = await createTestUser('member');
const headers = { ...authHeaders(owner), 'sec-fetch-site': 'same-origin' };
async function newLogin() {
  const refresh = await app.issueRefreshToken(owner);
  Object.assign(
    headers,
    authHeaders({ accessToken: app.issueAccessToken(owner, refresh.familyId) }),
  );
}
const serverId = newId('srv');
const id = newId('bak');
const root = `${API_PREFIX}/servers/${serverId}`;
const file = root + '/files/download';
const backup = root + '/backups/' + id + '/download';
const path = "Builder's world (界).dat";
const bytes = Buffer.from([0, 1, 2, 130, 255]);
const form = {
  'content-type': 'application/x-www-form-urlencoded',
  'sec-fetch-site': 'same-origin',
};
type Proof = { id: string; token: string };
const consume = (ticket: Proof, h: Record<string, string> = form) =>
  app.inject({
    method: 'POST',
    url: API_PREFIX + '/downloads/consume',
    headers: h,
    payload: new URLSearchParams(ticket).toString(),
  });
const status = (ticket: Proof, h: Record<string, string> = headers) =>
  app.inject({
    method: 'POST',
    url: API_PREFIX + '/downloads/status',
    headers: h,
    payload: { id: ticket.id },
  });
const issue = (url = file, payload: object = { path }, h: Record<string, string> = headers) =>
  app.inject({ method: 'POST', url: url + '-grant', headers: h, payload });
async function grant(url = file, payload: object = { path }, h: Record<string, string> = headers) {
  const issued = await issue(url, payload, h);
  expect(issued.statusCode).toBe(200);
  expect(issued.headers['cache-control']).toContain('no-store');
  return issued.json<Proof>();
}
beforeAll(async () => {
  await prisma.server.create({
    data: {
      id: serverId,
      name: 'Test',
      ownerId: owner.id,
      nodeId: await ensureTestNode(),
      blueprintKey: 'minecraft-java',
      memoryMb: 1024,
      diskMb: 8192,
      cpuCores: 1,
    },
  });
  await prisma.backup.create({
    data: {
      id,
      name: 'Before update',
      serverId,
      status: 'completed',
      sizeBytes: BigInt(bytes.length),
    },
  });
  for (const dir of [serverDataDir(serverId), serverBackupDir(serverId)])
    await mkdir(dir, { recursive: true });
  await writeFile(join(serverDataDir(serverId), path), bytes);
  await writeFile(join(serverBackupDir(serverId), id + '.tar.gz'), bytes);
});
afterAll(async () => {
  await app.close();
  await closeTestHarness();
});

it.each([file, backup])(
  'hands off a single descriptor exactly once, keeping the GET contract on %s',
  async (url) => {
    const legacy = await app.inject({
      url: url === file ? url + '?path=' + encodeURIComponent(path) : url,
      headers,
    });
    expect(legacy.statusCode).toBe(200);
    expect(legacy.rawPayload).toEqual(bytes);
    const ticket = await grant(url, url === file ? { path } : {});
    expect((await status(ticket)).json()).toEqual({ state: 'pending' });
    expect((await status(ticket, authHeaders(member))).statusCode).toBe(404);
    const responses = await Promise.all([consume(ticket), consume(ticket)]);
    expect(responses.map((response) => response.statusCode).sort()).toEqual([200, 204]);
    const received = responses.find((response) => response.statusCode === 200)!;
    expect(received.rawPayload).toEqual(bytes);
    expect(received.headers['x-accel-buffering']).toBe('no');
    if (url === file)
      expect(received.headers['content-disposition']).toContain(
        "filename*=UTF-8''Builder%27s%20world%20%28%E7%95%8C%29.dat",
      );
    for (const key of ['content-type', 'content-disposition', 'content-length', 'cache-control'])
      expect(received.headers[key]).toEqual(legacy.headers[key]);
    expect((await status(ticket)).json()).toEqual({ state: 'accepted', sizeBytes: bytes.length });
    expect((await consume(ticket)).statusCode).toBe(204);
  },
);

it('refuses same-length damage before handing a small backup to the browser', async () => {
  const archive = join(serverBackupDir(serverId), id + '.tar.gz');
  const checksum = createHash('sha256').update(bytes).digest('hex');
  await prisma.backup.update({ where: { id }, data: { checksum } });
  try {
    expect((await consume(await grant(backup, {}))).rawPayload).toEqual(bytes);
    await writeFile(archive, Buffer.alloc(bytes.length));
    const direct = await app.inject({ url: backup, headers });
    expect(direct.statusCode).toBe(409);
    expect(direct.headers['content-disposition']).toBeUndefined();
    const ticket = await grant(backup, {});
    expect((await consume(ticket)).statusCode).toBe(204);
    expect((await status(ticket)).json()).toEqual({ state: 'failed' });
  } finally {
    await writeFile(archive, bytes);
    await prisma.backup.update({ where: { id }, data: { checksum: null } });
  }
});

it('preflights a large archive before sending a download header, even for damage in its last byte', async () => {
  // Injection buffers the entire reply. Exercise actual HTTP framing and
  // cancellation on loopback, with a synthetic file and the native worker.
  const base = await app.listen({ host: '127.0.0.1', port: 0 });
  const data = Buffer.alloc(2 * 1024 * 1024, 0x32);
  const archive = join(serverBackupDir(serverId), id + '.tar.gz');
  const checksum = createHash('sha256').update(data).digest('hex');
  const url = base + backup;
  await prisma.backup.update({ where: { id }, data: { checksum, sizeBytes: BigInt(data.length) } });
  try {
    await writeFile(archive, data);
    const interrupted = await fetch(url, { headers });
    await interrupted.body!.cancel();
    const good = await fetch(url, { headers });
    expect(good.headers.get('content-length')).toBe(String(data.length));
    expect(Buffer.from(await good.arrayBuffer()).equals(data)).toBe(true);
    data[data.length - 1] = 0;
    await writeFile(archive, data);
    const damaged = await fetch(url, { headers });
    expect(damaged.status).toBe(409);
    expect(damaged.headers.get('content-disposition')).toBeNull();
    expect(await damaged.json()).toMatchObject({ error: { code: 'conflict' } });
    const ticket = await grant(backup, {});
    const refused = await consume(ticket);
    expect(refused.statusCode).toBe(204);
    expect(refused.rawPayload).toHaveLength(0);
    expect((await status(ticket)).json()).toEqual({ state: 'failed' });
  } finally {
    await writeFile(archive, bytes);
    await prisma.backup.update({
      where: { id },
      data: { checksum: null, sizeBytes: BigInt(bytes.length) },
    });
  }
});

it('requires JWT, keeps API keys on GET, and refuses a cross-site form even with a live proof', async () => {
  const key = generateApiKey();
  await prisma.apiKey.create({
    data: {
      id: 'key_transfer',
      userId: owner.id,
      name: 'transfer',
      prefix: key.prefix,
      tokenHash: key.tokenHash,
      scopes: JSON.stringify(['files.read']),
    },
  });
  expect(
    (
      await app.inject({
        url: file + '?path=' + encodeURIComponent(path),
        headers: apiKeyHeaders(key.token),
      })
    ).statusCode,
  ).toBe(200);
  expect((await issue(file, { path }, apiKeyHeaders(key.token))).statusCode).toBe(403);
  expect((await issue(file, { path }, {})).statusCode).toBe(401);
  expect(
    (await issue(file, { path }, { ...headers, 'sec-fetch-site': 'cross-site' })).statusCode,
  ).toBe(403);
  const ticket = await grant();
  expect((await status(ticket, {})).statusCode).toBe(401);
  expect((await consume(ticket, { ...form, 'sec-fetch-site': 'cross-site' })).statusCode).toBe(204);
  expect((await consume(ticket, { 'content-type': form['content-type'] })).statusCode).toBe(204);
  expect((await consume({ ...ticket, token: '0'.repeat(64) })).statusCode).toBe(204);
  expect((await consume(ticket)).rawPayload).toEqual(bytes);
});

it('binds clients without Fetch Metadata to independent short-lived browser cookies', async () => {
  const one = await issue(file, { path }, authHeaders(owner));
  const two = await issue(file, { path }, authHeaders(owner));
  const cookie = (issued: typeof one) => String(issued.headers['set-cookie']).split(';')[0]!;
  expect(one.headers['set-cookie']).toMatch(/HttpOnly.*SameSite=Strict/i);
  expect(cookie(one)).not.toEqual(cookie(two));
  const h = { 'content-type': form['content-type'] };
  expect((await consume(one.json(), h)).statusCode).toBe(204);
  expect((await consume(one.json(), { ...h, cookie: cookie(two) })).statusCode).toBe(204);
  for (const issued of [one, two]) {
    const received = await consume(issued.json(), { ...h, cookie: cookie(issued) });
    expect(received.statusCode).toBe(200);
    expect(received.rawPayload).toEqual(bytes);
  }
});

it('requires the same resource permission after issue, including revocation or suspension', async () => {
  const h = { ...headers, ...authHeaders(member) };
  expect((await issue(file, { path }, h)).statusCode).toBe(404);
  await prisma.serverSubuser.create({
    data: { id: newId('sub'), userId: member.id, serverId, permissions: '["files.read"]' },
  });
  expect((await issue(backup, {}, h)).statusCode).toBe(403);
  const a = await grant(file, { path }, h);
  const b = await grant(file, { path }, h);
  await prisma.user.update({ where: { id: member.id }, data: { suspended: true } });
  expect((await consume(a)).statusCode).toBe(204);
  await prisma.user.update({ where: { id: member.id }, data: { suspended: false } });
  await prisma.serverSubuser.deleteMany({ where: { serverId } });
  expect((await consume(b)).statusCode).toBe(204);
  expect((await status(b, h)).json()).toEqual({ state: 'failed' });
});

it('isolates pending downloads across logins and checks the family again after cookie reuse', async () => {
  const session = await app.issueRefreshToken(owner);
  const other = {
    ...headers,
    ...authHeaders({ accessToken: app.issueAccessToken(owner, session.familyId) }),
  };
  const first = await grant();
  const second = await grant(file, { path }, other);
  expect((await status(first, other)).statusCode).toBe(404);
  expect((await status(second)).statusCode).toBe(404);
  const rotated = await app.rotateRefreshToken(session.token);
  expect((await status(second, other)).json()).toEqual({ state: 'pending' });
  await expect(app.rotateRefreshToken(session.token)).rejects.toMatchObject({
    code: 'token_expired',
  });
  expect((await consume(second)).statusCode).toBe(204);
  expect((await status(second, other)).statusCode).toBe(401);
  await expect(app.rotateRefreshToken(rotated.token)).rejects.toMatchObject({
    code: 'token_expired',
  });
  expect((await consume(first)).rawPayload).toEqual(bytes);
});

it('rejects expired or logged-out claims and bounds outstanding starts per account', async () => {
  const expired = await grant();
  const later = Date.now() + 31_000;
  const clock = vi.spyOn(Date, 'now').mockReturnValue(later);
  try {
    expect((await consume(expired)).statusCode).toBe(204);
  } finally {
    clock.mockRestore();
  }
  const pending = await grant();
  for (let i = 0; i < 8; i++) await issue();
  expect((await issue()).statusCode).toBe(429);
  await app.inject({ method: 'POST', url: API_PREFIX + '/auth/logout', headers, payload: {} });
  expect((await consume(pending)).statusCode).toBe(204);
  expect((await issue()).statusCode).toBe(401);
  await newLogin();
  expect((await issue()).statusCode).toBe(200);
});

it('keeps errors out of the native response, including when nothing can be opened', async () => {
  const ticket = await grant(file, { path: 'missing.txt' });
  const received = await consume(ticket);
  expect(received.statusCode).toBe(204);
  expect(received.payload).toBe('');
  expect((await status(ticket)).json()).toEqual({ state: 'failed' });
});

it('cancels an opening transfer when its owner logs out', async () => {
  const files = await import('../../services/files.js');
  let entered!: () => void;
  const waiting = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const open = vi.spyOn(files, 'getServerFileForDownload').mockImplementationOnce(
    async (_server, _path, signal) =>
      new Promise((_resolve, reject) => {
        signal!.addEventListener('abort', () => reject(new Error('stopped')), { once: true });
        entered();
      }),
  );
  try {
    const ticket = await grant();
    const pending = Promise.resolve(consume(ticket));
    await waiting;
    await app.inject({ method: 'POST', url: API_PREFIX + '/auth/logout', headers, payload: {} });
    expect((await pending).statusCode).toBe(204);
    expect((await status(ticket)).statusCode).toBe(401);
    await newLogin();
    expect((await status(ticket)).statusCode).toBe(404);
  } finally {
    open.mockRestore();
  }
});

it('never sends a different server’s backup via another server grant', async () => {
  const other = await prisma.server.create({
    data: {
      id: newId('srv'),
      name: 'Test',
      ownerId: owner.id,
      nodeId: await ensureTestNode(),
      blueprintKey: 'minecraft-java',
      memoryMb: 1024,
      diskMb: 8192,
      cpuCores: 1,
    },
  });
  const ticket = await grant(backup.replace(serverId, other.id), {});
  expect((await consume(ticket)).statusCode).toBe(204);
  expect((await status(ticket)).json()).toEqual({ state: 'failed' });
});

it('requires the live permission after waiting for a descriptor', async () => {
  const files = await import('../../services/files.js');
  const real = files.getServerFileForDownload;
  await prisma.serverSubuser.create({
    data: { id: newId('sub'), userId: member.id, serverId, permissions: '["files.read"]' },
  });
  const h = { ...headers, ...authHeaders(member) };
  const ticket = await grant(file, { path }, h);
  const open = vi
    .spyOn(files, 'getServerFileForDownload')
    .mockImplementationOnce(async (...args) => {
      const result = await real(...args);
      await prisma.serverSubuser.deleteMany({ where: { serverId } });
      return result;
    });
  try {
    expect((await consume(ticket)).statusCode).toBe(204);
    expect((await status(ticket, h)).json()).toEqual({ state: 'failed' });
  } finally {
    open.mockRestore();
  }
});

it('allows only the issuing session to cancel a live checksum check after the proof is spent', async () => {
  const backups = await import('../../services/backups.js');
  let onStart!: () => void;
  const started = new Promise<void>((resolve) => {
    onStart = resolve;
  });
  const open = vi.spyOn(backups, 'getBackupDownload').mockImplementationOnce(
    async (_server, _id, signal, progress) =>
      new Promise((_resolve, reject) => {
        signal!.addEventListener('abort', () => reject(new Error('cancelled')), { once: true });
        progress!(0, 100_000_000);
        progress!(67_108_864, 100_000_000);
        onStart();
      }),
  );
  const cancel = (ticket: Proof, auth: Record<string, string>) =>
    app.inject({
      method: 'POST',
      url: API_PREFIX + '/downloads/status',
      headers: auth,
      payload: { id: ticket.id, cancel: true },
    });
  try {
    const ticket = await grant(backup, {});
    const response = Promise.resolve(consume(ticket));
    await started;
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now + 31_000);
    try {
      expect((await status(ticket)).json()).toEqual({
        state: 'checking',
        checkedBytes: 67_108_864,
        sizeBytes: 100_000_000,
      });
      expect((await consume(ticket)).statusCode).toBe(204);
      expect((await cancel(ticket, authHeaders(member))).statusCode).toBe(404);
      expect((await status(ticket)).json()).toMatchObject({ state: 'checking' });
      expect((await cancel(ticket, headers)).json()).toEqual({ state: 'cancelled' });
      expect((await response).statusCode).toBe(204);
      expect((await status(ticket)).statusCode).toBe(404);
      expect(open).toHaveBeenCalledTimes(1);
    } finally {
      clock.mockRestore();
    }
  } finally {
    open.mockRestore();
  }
});

it('can cancel a proof while the form is still in transit', async () => {
  const ticket = await grant(backup, {});
  const result = await app.inject({
    method: 'POST',
    url: API_PREFIX + '/downloads/status',
    headers,
    payload: { id: ticket.id, cancel: true },
  });
  expect(result.json()).toEqual({ state: 'cancelled' });
  expect((await consume(ticket)).statusCode).toBe(204);
  expect((await status(ticket)).statusCode).toBe(404);
});

it('rechecks the live scope before sending a direct backup GET after a long archive read', async () => {
  const key = generateApiKey();
  const keyId = newId('key');
  await prisma.apiKey.create({
    data: {
      id: keyId,
      userId: owner.id,
      name: 'backup-reader',
      prefix: key.prefix,
      tokenHash: key.tokenHash,
      scopes: JSON.stringify(['backups.read']),
    },
  });
  const request = () => app.inject({ url: backup, headers: apiKeyHeaders(key.token) });
  const backups = await import('../../services/backups.js');
  const original = backups.getBackupDownload;
  expect((await request()).rawPayload).toEqual(bytes);
  const opening = vi.spyOn(backups, 'getBackupDownload').mockImplementationOnce(async (...args) => {
    const result = await original(...args);
    await prisma.apiKey.update({ where: { id: keyId }, data: { scopes: '["files.read"]' } });
    return result;
  });
  try {
    const denied = await request();
    expect(denied.statusCode).toBe(403);
    expect(denied.headers['content-disposition']).toBeUndefined();
    expect(opening).toHaveBeenCalledTimes(1);
  } finally {
    opening.mockRestore();
    await prisma.apiKey.delete({ where: { id: keyId } });
  }
});
