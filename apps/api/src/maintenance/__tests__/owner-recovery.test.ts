import { spawnSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  linkSync,
  mkdtempSync,
  renameSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Secret, TOTP } from 'otpauth';
import { afterEach, beforeAll, beforeEach, expect, test, vi } from 'vitest';
import { hashPassword, verifyPassword } from '../../lib/password.js';
import {
  generateTotpSecret,
  generateRecoveryCodes,
  hashRecoveryCode,
  verifyTotp,
} from '../../lib/totp.js';
import { testPaths } from '../../test/setup.js';
import { recoverOwner, type RecoveryTerminal } from '../owner-recovery.js';

const it = test.runIf(process.platform === 'linux');
const oldPassword = 'original-private-passphrase';
const nextPassword = 'replacement-private-passphrase';
const email = 'owner@example.test';
const username = 'fjord';
const secret = generateTotpSecret();
const recovery = generateRecoveryCodes(1)[0]!;
const digests = JSON.stringify([hashRecoveryCode(recovery)]);
const marker = '.platter-store.abcdef123456';
const confirmation = [email, username, 'RECOVER'];
let db: DatabaseSync;
let dir: string;
let file: string;
let hash: string;
let env: NodeJS.ProcessEnv;

function token(key: string) {
  return new TOTP({ secret: Secret.fromBase32(key) }).generate();
}

function terminal(...answers: (string | (() => string))[]) {
  const shown: string[] = [];
  const io: RecoveryTerminal = {
    ask: async () => {
      const answer = answers.shift();
      if (answer === undefined) throw new Error('Cancelled input');
      return typeof answer === 'string' ? answer : answer();
    },
    display: (text) => shown.push(text),
  };
  return { io, shown };
}

beforeAll(async () => {
  hash = await hashPassword(oldPassword);
});
beforeEach(() => {
  vi.spyOn(Date, 'now').mockReturnValue(1_800_000_012_000);
  dir = mkdtempSync(path.join(testPaths.workdir, 'recovery-'));
  file = path.join(dir, 'instance.db');
  copyFileSync(testPaths.databasePath, file);
  env = { DATA_DIR: dir, DATABASE_URL: 'file:' + file };
  db = new DatabaseSync(file);
  db.prepare(
    `INSERT INTO User (id,username,email,displayName,passwordHash,role,totpEnabled,totpSecret,recoveryCodes,updatedAt)
    VALUES ('usr_a',?,?,'North',?,'owner',1,?,?,CURRENT_TIMESTAMP)`,
  ).run(username, email, hash, secret, digests);
  db.exec(`INSERT INTO User(id,username,email,displayName,passwordHash,role,updatedAt)
    VALUES ('usr_b','other','other@example.test','Other','unused','admin',CURRENT_TIMESTAMP);
    INSERT INTO Session (id,userId,tokenHash,familyId,expiresAt,revokedAt) VALUES
    ('ses_a','usr_a','X','a',1900000000000,NULL),('ses_b','usr_a','Y','b',1900000000000,NULL),
    ('ses_c','usr_a','Z','a',1900000000000,1700000000000),('ses_d','usr_b','ZZ','c',1900000000000,NULL);
    INSERT INTO ApiKey (id,userId,name,prefix,tokenHash) VALUES
    ('key_a','usr_a','Test','one','A'),('key_b','usr_b','Other','two','B');`);
});
afterEach(() => {
  db.close();
  vi.restoreAllMocks();
});

function owner() {
  return db.prepare("SELECT * FROM User WHERE id='usr_a'").get()!;
}
function assertUnchanged() {
  expect(owner().passwordHash).toBe(hash);
  expect(owner().totpSecret).toBe(secret);
  expect(db.prepare('SELECT id FROM AuditLog').all()).toHaveLength(0);
  expect(db.prepare('SELECT id FROM Session WHERE revokedAt IS NULL').all()).toHaveLength(3);
  expect(db.prepare('SELECT id FROM ApiKey').all()).toHaveLength(2);
}

function assertRevoked(mode: string) {
  expect(db.prepare('SELECT id FROM Session WHERE revokedAt IS NULL').all()).toEqual([
    { id: 'ses_d' },
  ]);
  expect(db.prepare("SELECT revokedAt FROM Session WHERE id='ses_c'").get()?.revokedAt).toBe(
    1700000000000,
  );
  expect(db.prepare('SELECT id FROM ApiKey').all()).toEqual([{ id: 'key_b' }]);
  const events = db.prepare('SELECT action,actorName,targetId,metadata FROM AuditLog').all();
  expect(events).toHaveLength(1);
  expect(events[0]).toMatchObject({
    action: 'user.updated',
    actorName: 'Host recovery',
    targetId: 'usr_a',
  });
  expect(JSON.parse(events[0]!.metadata as string)).toEqual({
    source: 'offline_owner_recovery',
    mode,
    sessionsRevoked: 2,
    keysRevoked: 1,
  });
  expect(db.prepare('SELECT id FROM User').all()).toHaveLength(2);
}

it('resets an existing password with a fresh factor while preserving enrollment and consuming its step', async () => {
  env.PLATTER_STORAGE_ID = marker;
  writeFileSync(
    path.join(dir, marker),
    JSON.stringify({ id: marker, database: 'instance.db', state: 'active' }) + '\n',
  );
  const proof = token(secret);
  const { io, shown } = terminal(...confirmation, nextPassword, nextPassword, proof);
  await recoverOwner('password', io, env);
  const row = owner();
  expect(row).toMatchObject({
    totpEnabled: 1,
    totpSecret: secret,
    recoveryCodes: digests,
    role: 'owner',
    suspended: 0,
  });
  expect(await verifyPassword(row.passwordHash as string, nextPassword)).toBe(true);
  expect(verifyTotp(secret, proof, row.lastTotpStep as number)).toBeNull();
  assertRevoked('password');
  for (const value of [email, secret, nextPassword, proof, recovery])
    expect(shown.join(' ')).not.toContain(value);
});

it('permits password recovery without an active factor and clears only unfinished enrollment', async () => {
  db.exec("UPDATE User SET totpEnabled=0 WHERE id='usr_a'");
  await recoverOwner('password', terminal(...confirmation, nextPassword, nextPassword).io, env);
  expect(owner()).toMatchObject({ totpEnabled: 0, totpSecret: null, recoveryCodes: '[]' });
  assertRevoked('password');
});

it('checks an existing password and unused code before verifying a new device, issuing codes once', async () => {
  let key = '',
    proof = '';
  const run = terminal(...confirmation, oldPassword, recovery.toLowerCase(), () => {
    key = run.shown[0]!.split('Setup key: ')[1]!;
    proof = token(key);
    return proof;
  });
  await recoverOwner('authenticator', run.io, env);
  const row = owner();
  expect(key).not.toBe(secret);
  expect(row).toMatchObject({ totpEnabled: 1, passwordHash: hash, totpSecret: key });
  expect(verifyTotp(key, proof, row.lastTotpStep as number)).toBeNull();
  const lines = run.shown.filter((text) => text.includes('single-use'));
  expect(lines).toHaveLength(1);
  const codes = lines[0]!.split('\n').slice(1);
  expect(codes).toHaveLength(10);
  expect(JSON.parse(row.recoveryCodes as string)).toEqual(codes.map(hashRecoveryCode));
  const repeated = terminal(...confirmation, oldPassword, recovery);
  await expect(recoverOwner('authenticator', repeated.io, env)).rejects.toThrow('verified');
  expect(repeated.shown).toEqual([]);
  assertRevoked('authenticator');
});

it.each([
  "role='admin'",
  "role='member'",
  'suspended=1',
  "username='othername'",
  "email='different@example.test'",
])('refuses an ineligible target (%s)', async (change) => {
  db.exec('UPDATE User SET ' + change + " WHERE id='usr_a'");
  await expect(
    recoverOwner(
      'password',
      terminal(...confirmation, nextPassword, nextPassword, token(secret)).io,
      env,
    ),
  ).rejects.toThrow('verified');
  assertUnchanged();
});

it('refuses missing confirmation, weak or mismatched passwords, missing, spent or substituted factors', async () => {
  const run = (...answers: string[]) =>
    recoverOwner('password', terminal(email, username, ...answers).io, env);
  await expect(run('cancel')).rejects.toThrow('Cancelled');
  await expect(run('RECOVER', 'weak', 'weak')).rejects.toThrow('different password');
  await expect(run('RECOVER', nextPassword, 'mismatch')).rejects.toThrow('different password');
  await expect(run('RECOVER', nextPassword, nextPassword)).rejects.toThrow('Cancelled');
  await expect(run('RECOVER', nextPassword, nextPassword, recovery)).rejects.toThrow('verified');
  db.exec("UPDATE User SET lastTotpStep=60000000 WHERE id='usr_a'");
  await expect(run('RECOVER', nextPassword, nextPassword, token(secret))).rejects.toThrow(
    'verified',
  );
  assertUnchanged();
});

it('rejects every incomplete authenticator proof without issuing recovery codes', async () => {
  for (const pair of [
    ['wrong password', recovery],
    [oldPassword, 'wrong code'],
    [oldPassword, recovery],
  ]) {
    const { io, shown } = terminal(...confirmation, ...pair, 'bad');
    await expect(recoverOwner('authenticator', io, env)).rejects.toThrow('verified');
    expect(shown).toHaveLength(pair[0] === oldPassword && pair[1] === recovery ? 1 : 0);
    assertUnchanged();
  }
});

it('rolls back changes and revocation if the audit cannot be written', async () => {
  db.exec('CREATE TRIGGER reject BEFORE INSERT ON AuditLog BEGIN SELECT RAISE(IGNORE); END');
  await expect(
    recoverOwner(
      'password',
      terminal(...confirmation, nextPassword, nextPassword, token(secret)).io,
      env,
    ),
  ).rejects.toThrow();
  assertUnchanged();
});

it('rejects a concurrently spent recovery code before commit', async () => {
  const run = terminal(...confirmation, oldPassword, recovery, () => {
    db.exec("UPDATE User SET recoveryCodes='[]' WHERE id='usr_a'");
    return token(run.shown[0]!.split('Setup key: ')[1]!);
  });
  await expect(recoverOwner('authenticator', run.io, env)).rejects.toThrow('Account changed');
  expect(run.shown).toHaveLength(1);
  expect(owner().recoveryCodes).toBe('[]');
  assertUnchanged();
});

it('refuses missing, linked, nonregular, external and unconfirmed storage without creating a DB', async () => {
  const run = (overrides: NodeJS.ProcessEnv = {}) =>
    recoverOwner(
      'password',
      terminal(...confirmation, nextPassword, nextPassword, token(secret)).io,
      { ...env, ...overrides },
    );
  const missing = path.join(dir, 'missing.db');
  await expect(run({ DATABASE_URL: 'file:' + missing })).rejects.toThrow();
  expect(existsSync(missing)).toBe(false);
  const linked = path.join(dir, 'link');
  symlinkSync(file, linked);
  for (const url of [linked, dir, testPaths.databasePath, file + '?mode=rw'])
    await expect(run({ DATABASE_URL: 'file:' + url })).rejects.toThrow();
  await expect(run({ PLATTER_STORAGE_ID: marker })).rejects.toThrow();
  writeFileSync(
    path.join(dir, marker),
    JSON.stringify({ id: marker, database: 'instance.db', state: 'pending' }) + '\n',
  );
  await expect(run()).rejects.toThrow('storage');
  await expect(run({ PLATTER_STORAGE_ID: marker })).rejects.toThrow('storage');
  assertUnchanged();
});

it('aborts a database replacement while the operator is answering', async () => {
  const { io } = terminal(...confirmation, nextPassword, nextPassword, () => {
    renameSync(file, file + '.old');
    copyFileSync(file + '.old', file);
    return token(secret);
  });
  await expect(recoverOwner('password', io, env)).rejects.toThrow('storage');
  assertUnchanged();
});

it('refuses hard-linked databases, ambiguous sidecars and stale active markers', async () => {
  const run = () =>
    recoverOwner(
      'password',
      terminal(...confirmation, nextPassword, nextPassword, token(secret)).io,
      env,
    );
  symlinkSync(file, file + '-journal');
  await expect(run()).rejects.toThrow('storage');
  renameSync(file + '-journal', file + '.link');
  env.PLATTER_STORAGE_ID = marker;
  writeFileSync(
    path.join(dir, marker),
    JSON.stringify({ id: marker, database: 'different.db', state: 'active' }) + '\n',
  );
  await expect(run()).rejects.toThrow('storage');
  writeFileSync(
    path.join(dir, marker),
    JSON.stringify({ id: marker, database: 'instance.db', state: 'active' }) + '\n',
  );
  linkSync(file, path.join(dir, 'hardlink'));
  await expect(run()).rejects.toThrow('storage');
  assertUnchanged();
});

it('keeps a lost factor active unless both current credentials and the new device prove possession', async () => {
  db.exec("UPDATE User SET recoveryCodes='[]' WHERE id='usr_a'");
  const attempt = () =>
    recoverOwner('authenticator', terminal(...confirmation, oldPassword, recovery).io, env);
  await expect(attempt()).rejects.toThrow('verified');
  db.prepare("UPDATE User SET recoveryCodes=?,totpEnabled=0 WHERE id='usr_a'").run(digests);
  await expect(attempt()).rejects.toThrow('verified');
  assertUnchanged();
});

it('refuses a concurrent writer and a suspended owner at commitment', async () => {
  const reset = (act: () => void) =>
    recoverOwner(
      'password',
      terminal(...confirmation, nextPassword, nextPassword, () => {
        act();
        return token(secret);
      }).io,
      env,
    );
  await expect(reset(() => db.exec('BEGIN IMMEDIATE'))).rejects.toThrow();
  db.exec('ROLLBACK');
  await expect(
    reset(() => db.exec("UPDATE User SET suspended=1 WHERE id='usr_a'")),
  ).rejects.toThrow('Account changed');
  assertUnchanged();
});

it('aborts after the final answer if the terminal closes while hashing', async () => {
  db.exec("UPDATE User SET totpEnabled=0 WHERE id='usr_a'");
  const controller = new AbortController();
  const run = terminal(...confirmation, nextPassword, () => {
    controller.abort();
    return nextPassword;
  });
  run.io.signal = controller.signal;
  await expect(recoverOwner('password', run.io, env)).rejects.toThrow('Cancelled');
  assertUnchanged();
});

it('will not accept piped answers or print those credentials', () => {
  const child = spawnSync(
    process.execPath,
    ['--import', 'tsx', 'src/maintenance/recover-owner.ts', 'password'],
    {
      cwd: new URL('../../../', import.meta.url),
      env,
      encoding: 'utf8',
      input: [...confirmation, nextPassword, nextPassword, token(secret)].join('\n') + '\n',
      timeout: 15_000,
    },
  );
  expect(child.status).toBe(1);
  expect(child.stderr).toContain('private interactive terminal');
  for (const sensitive of [email, username, secret, nextPassword, file])
    expect(child.stdout + child.stderr).not.toContain(sensitive);
  assertUnchanged();
});
