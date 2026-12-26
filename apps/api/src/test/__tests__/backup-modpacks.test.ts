import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, expect, it } from 'vitest';
import { API_PREFIX, backupSchema, type Backup } from '@platter/shared';
import { prisma } from '../../db.js';
import { newId } from '../../lib/ids.js';
import {
  authHeaders,
  buildTestApp,
  closeTestHarness,
  createTestUser,
  ensureTestNode,
} from '../helpers.js';

afterAll(closeTestHarness);

it('upgrades preexisting SQLite archives without backfilling or losing metadata', () => {
  const db = new DatabaseSync(':memory:');
  function migrate(name: string) {
    const sql = new URL(`../../../prisma/migrations/${name}/migration.sql`, import.meta.url);
    db.exec(readFileSync(sql, 'utf8'));
  }
  try {
    migrate('00000000000000_init');
    migrate('20260908000000_drop_unused_ai_tables');
    db.exec(`
      INSERT INTO "User" (id,email,username,displayName,passwordHash,updatedAt)
        VALUES ('usr_a','a@example.test','owner','Owner','x',CURRENT_TIMESTAMP);
      INSERT INTO "Node" (id,name,endpoint,publicHost,portRangeStart,portRangeEnd,memoryTotalMb,diskTotalMb,cpuCores)
        VALUES ('nod_a','Test','mock://local','localhost',25000,25999,1024,8192,2);
      INSERT INTO "Server" (id,name,blueprintKey,nodeId,ownerId,memoryMb,diskMb,cpuCores,updatedAt)
        VALUES ('srv_a','Game','minecraft-java','nod_a','usr_a',1024,8192,1,CURRENT_TIMESTAMP);
      INSERT INTO "Backup" (id,serverId,name,status,locked,checksum,sizeBytes)
        VALUES ('bak_a','srv_a','Legacy','completed',1,'digest',3000000000);
    `);
    const before = db.prepare('SELECT * FROM "Backup"').get();
    migrate('20261226000000_backup_modrinth_pin');
    expect(db.prepare('SELECT * FROM "Backup"').get()).toEqual({
      ...before,
      modrinthProjectId: null,
      modrinthVersionId: null,
    });
    db.exec(
      `UPDATE "Backup" SET status='restoring', modrinthProjectId='Pack1234', modrinthVersionId='Older123'`,
    );
    const interrupted = db.prepare('SELECT * FROM "Backup"').get();
    migrate('20261226010000_backup_last_restored_at');
    expect(db.prepare('SELECT * FROM "Backup"').get()).toEqual({
      ...interrupted,
      lastRestoredAt: null,
    });
    // A previously installed container (even one running) is no evidence
    // of a specific pin having reached Minecraft readiness.
    db.exec(
      `UPDATE "Server" SET status='running', startedAt=CURRENT_TIMESTAMP, containerId='fixture'`,
    );
    const server = db.prepare('SELECT * FROM "Server"').get();
    migrate('20261226020000_modpack_boot');
    expect(db.prepare('SELECT * FROM "Server"').get()).toEqual({ ...server, modpackBoot: null });
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  } finally {
    db.close();
  }
});

it('limits snapshot IDs and restore times to backup readers, including on the lock route', async () => {
  const app = await buildTestApp();
  try {
    const owner = await createTestUser();
    const member = await createTestUser('member');
    const serverId = newId('srv');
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
        variables: JSON.stringify({ RCON_PASSWORD: 'fixture-private' }),
      },
    });
    const lastRestoredAt = '2026-10-25T01:30:00.123Z';
    const row = await prisma.backup.create({
      data: {
        id: newId('bak'),
        name: 'Before update',
        serverId,
        status: 'completed',
        modrinthProjectId: 'Pack1234',
        modrinthVersionId: 'Older123',
        lastRestoredAt: new Date(lastRestoredAt),
      },
    });
    const base = `${API_PREFIX}/servers/${serverId}/backups`;
    const url = `${base}/${row.id}`;
    const headers = authHeaders(member);
    expect((await app.inject({ url, headers })).statusCode).toBe(404);
    const grant = await prisma.serverSubuser.create({
      data: {
        id: newId('sub'),
        serverId,
        userId: member.id,
        permissions: JSON.stringify(['backups.delete']),
      },
    });
    const lock = (locked: boolean) =>
      app.inject({ method: 'PATCH', url, headers, payload: { locked } });
    const verify = () => app.inject({ method: 'POST', url: url + '/verify', headers, payload: {} });
    const download = () => app.inject({ url: url + '/download', headers });
    expect((await verify()).statusCode).toBe(403);
    expect((await download()).statusCode).toBe(403);
    expect((await app.inject({ url: base, headers })).statusCode).toBe(403);
    const limited = await lock(true);
    expect(limited.statusCode).toBe(200);
    expect(limited.json<Backup>().configuredModpack).toBeNull();
    expect(limited.json<Backup>().lastRestoredAt).toBeNull();
    expect(limited.body).not.toContain(lastRestoredAt);
    expect(limited.body).not.toContain(row.modrinthProjectId);
    await prisma.serverSubuser.update({
      where: { id: grant.id },
      data: { permissions: JSON.stringify(['backups.delete', 'backups.read']) },
    });
    expect((await verify()).json()).toMatchObject({ error: { code: 'invalid_state' } });
    const configured = { project: 'Pack1234', version: 'Older123' };
    expect((await lock(false)).json<Backup>()).toMatchObject({
      configuredModpack: configured,
      lastRestoredAt,
    });
    const list = await app.inject({ url: base, headers });
    expect(list.json<{ data: Backup[] }>().data[0]).toMatchObject({
      configuredModpack: configured,
      lastRestoredAt,
    });
    expect(list.body).not.toContain('fixture-private');
    const backup = (await app.inject({ url, headers })).json<Backup>();
    expect(backup.configuredModpack).toEqual(configured);
    expect(backup.lastRestoredAt).toBe(lastRestoredAt);
    expect(
      backupSchema.safeParse({ ...backup, configuredModpack: undefined, lastRestoredAt: undefined })
        .success,
    ).toBe(true);
    // Corrupt or incomplete imported data must not turn into a public link.
    await prisma.backup.update({
      where: { id: row.id },
      data: { modrinthProjectId: 'https://modrinth.com/modpack/a?key=private' },
    });
    const corrupt = await app.inject({ url, headers });
    expect(corrupt.json<Backup>().configuredModpack).toBeNull();
    expect(corrupt.body).not.toContain('private');
  } finally {
    await app.close();
  }
});
