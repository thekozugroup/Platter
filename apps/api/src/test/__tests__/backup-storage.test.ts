import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterAll, expect, it } from 'vitest';
import { API_PREFIX, backupStorageSchema } from '@platter/shared';
import { prisma } from '../../db.js';
import { newId } from '../../lib/ids.js';
import { serverBackupDir } from '../../lib/paths.js';
import {
  authHeaders,
  buildTestApp,
  closeTestHarness,
  createTestUser,
  ensureTestNode,
} from '../helpers.js';

afterAll(closeTestHarness);

it('limits backup storage reports to a single authorized server without listing private paths or unrelated names', async () => {
  const app = await buildTestApp();
  try {
    const owner = await createTestUser();
    const reader = await createTestUser('member');
    const headers = authHeaders(reader);
    const serverId = newId('srv'),
      other = newId('srv');
    const nodeId = await ensureTestNode();
    const base = (id: string) => API_PREFIX + '/servers/' + id + '/backups/storage';
    for (const id of [serverId, other]) {
      await prisma.server.create({
        data: {
          id,
          name: 'Fixture',
          ownerId: owner.id,
          nodeId,
          blueprintKey: 'minecraft-java',
          memoryMb: 1024,
          diskMb: 8192,
          cpuCores: 1,
          status: 'offline',
        },
      });
      await mkdir(serverBackupDir(id), { recursive: true });
    }
    const active = newId('bak'),
      privateId = newId('bak');
    await prisma.backup.createMany({
      data: [
        {
          serverId,
          id: active,
          name: 'Private name',
          status: 'completed',
          locked: true,
          error: 'Private error',
        },
        { serverId: other, id: privateId, name: 'Private server', status: 'completed' },
      ],
    });
    await writeFile(path.join(serverBackupDir(other), privateId + '.tar.gz'), 'Private bytes');
    await writeFile(path.join(serverBackupDir(serverId), 'private.tar.gz'), 'private');
    await writeFile(path.join(serverBackupDir(serverId), 'bak_abandoned.tar.gz.part'), 'staged');
    const url = base(serverId);
    expect((await app.inject({ url })).statusCode).toBe(401);
    expect((await app.inject({ url, headers })).statusCode).toBe(404);
    const grant = await prisma.serverSubuser.create({
      data: {
        id: newId('sub'),
        serverId,
        userId: reader.id,
        permissions: JSON.stringify(['backups.create']),
      },
    });
    expect((await app.inject({ url, headers })).statusCode).toBe(403);
    await prisma.serverSubuser.update({
      where: { id: grant.id },
      data: { permissions: JSON.stringify(['backups.read']) },
    });
    expect((await app.inject({ url: base(other), headers })).statusCode).toBe(404);
    const response = await app.inject({ url, headers });
    expect(response.statusCode).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');
    const report = backupStorageSchema.parse(response.json());
    expect(report).toMatchObject({ complete: true, recognizedFiles: 1, checkedBackups: 1 });
    expect(report.issues).toEqual([
      {
        backupId: active,
        file: 'archive',
        reason: 'missing',
        sizeBytes: null,
        expectedSizeBytes: null,
      },
      {
        backupId: 'bak_abandoned',
        file: 'partial',
        reason: 'partial',
        sizeBytes: 6,
        expectedSizeBytes: null,
      },
    ]);
    expect(response.body).not.toContain(privateId);
    expect(response.body).not.toContain(serverBackupDir(serverId));
    expect(response.body).not.toMatch(/private|staged/i);
    await prisma.backup.update({ where: { id: active }, data: { status: 'restoring' } });
    expect((await app.inject({ url, headers })).statusCode).toBe(409);
  } finally {
    await app.close();
  }
});
