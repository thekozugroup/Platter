import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { expect, it } from 'vitest';

it('upgrades without enrolling existing servers and cascades watch deletion without touching backups', () => {
  const db = new DatabaseSync(':memory:');
  const migrate = (name: string) =>
    db.exec(
      readFileSync(
        new URL('../../../prisma/migrations/' + name + '/migration.sql', import.meta.url),
        'utf8',
      ),
    );
  try {
    for (const name of [
      '00000000000000_init',
      '20260908000000_drop_unused_ai_tables',
      '20261226000000_backup_modrinth_pin',
      '20261226010000_backup_last_restored_at',
      '20261226020000_modpack_boot',
      '20261226030000_session_family_lookup',
    ])
      migrate(name);
    db.exec(`
     PRAGMA foreign_keys=ON;
     INSERT INTO "User" (id,email,username,displayName,passwordHash,updatedAt)
       VALUES ('usr_a','a@example.test','owner','Owner','x',CURRENT_TIMESTAMP),('usr_b','b@example.test','admin','Admin','x',CURRENT_TIMESTAMP);
     INSERT INTO "Node" (id,name,endpoint,publicHost,portRangeStart,portRangeEnd,memoryTotalMb,diskTotalMb,cpuCores)
       VALUES ('nod_a','Test','mock://local','localhost',25000,25999,1024,8192,2);
     INSERT INTO "Server" (id,name,blueprintKey,nodeId,ownerId,memoryMb,diskMb,cpuCores,updatedAt)
       VALUES ('srv_a','Game','minecraft-java','nod_a','usr_a',1024,8192,1,CURRENT_TIMESTAMP);
     INSERT INTO "Backup" (id,serverId,name,status,locked,checksum,sizeBytes)
       VALUES ('bak_a','srv_a','Legacy','completed',1,'digest',3000000000);
   `);
    const original = db.prepare('SELECT * FROM "Server"').get();
    const backup = db.prepare('SELECT * FROM "Backup"').get();
    migrate('20261226040000_modpack_watch');
    const all = () => db.prepare('SELECT * FROM "ModpackWatch"').all();
    expect(all()).toEqual([]);
    expect(db.prepare('SELECT * FROM "Server"').get()).toEqual(original);
    expect(db.prepare('SELECT * FROM "Backup"').get()).toEqual(backup);
    const add = (actor: string) =>
      db
        .prepare('INSERT INTO "ModpackWatch" (serverId,revision,actorId) VALUES (?,?,?)')
        .run('srv_a', 'watch', actor);
    add('usr_b');
    db.exec("DELETE FROM User WHERE id='usr_b'");
    expect(all()).toEqual([]);
    add('usr_a');
    db.exec("DELETE FROM Server WHERE id='srv_a'");
    expect(all()).toEqual([]);
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  } finally {
    db.close();
  }
});
