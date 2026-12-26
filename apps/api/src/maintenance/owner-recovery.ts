import {
  closeSync,
  constants,
  openSync,
  fstatSync,
  lstatSync,
  readdirSync,
  readFileSync,
  realpathSync,
} from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import { emailSchema, passwordSchema, usernameSchema } from '@platter/shared';
import { z } from 'zod';
import { newId } from '../lib/ids.js';
import { constantTimeEqual, hashPassword, verifyPassword } from '../lib/password.js';
import {
  generateRecoveryCodes,
  generateTotpSecret,
  hashRecoveryCode,
  verifyTotp,
} from '../lib/totp.js';

export interface RecoveryTerminal {
  signal?: AbortSignal;
  ask(prompt: string): Promise<string>;
  display(text: string): void;
}

export class RecoveryError extends Error {}
const invalidStorage = 'Check the existing data mount, database and storage identity.';
const invalidProof =
  'Recovery could not be verified. Check the owner details and required credentials.';

function requireSafe(value: unknown, message = invalidProof): asserts value {
  if (!value) throw new RecoveryError(message);
}

// No dotenv, API startup, migrations or database creation in this host-only path.
// The mount is trusted and must remain offline throughout the operation.
function storage(env: NodeJS.ProcessEnv) {
  const { DATA_DIR: root, DATABASE_URL: url, PLATTER_STORAGE_ID: marker } = env;
  requireSafe(
    root &&
      path.isAbsolute(root) &&
      realpathSync(root) === root &&
      url &&
      url.startsWith('file:' + root + '/'),
    invalidStorage,
  );
  const file = url.slice(5);
  requireSafe(
    path.resolve(file) === file &&
      !/[?#%]/.test(file) &&
      realpathSync(path.dirname(file)) === path.dirname(file),
    invalidStorage,
  );
  if (marker) {
    requireSafe(/^\.platter-store\.[A-Za-z0-9]{12}$/.test(marker), invalidStorage);
    const name = path.join(root, marker);
    const info = lstatSync(name);
    const active =
      JSON.stringify({ id: marker, database: path.relative(root, file), state: 'active' }) + '\n';
    requireSafe(
      info.isFile() &&
        info.nlink === 1 &&
        info.size <= 8192 &&
        readFileSync(name, 'utf8') === active,
      invalidStorage,
    );
  } else {
    requireSafe(
      !readdirSync(root).some((name) => name.startsWith('.platter-store.')),
      invalidStorage,
    );
  }
  const db = lstatSync(file, { bigint: true });
  requireSafe(db.isFile() && db.nlink === 1n && db.size > 0n, invalidStorage);
  for (const suffix of ['-journal', '-wal', '-shm']) {
    const side = lstatSync(file + suffix, { throwIfNoEntry: false });
    requireSafe(!side || (side.isFile() && side.nlink === 1), invalidStorage);
  }
  return { file, dev: db.dev, ino: db.ino };
}

const account = z.object({
  id: z.string().min(1),
  passwordHash: z.string().min(1),
  totpEnabled: z.union([z.literal(1), z.literal(0)]),
  totpSecret: z.string().nullable(),
  lastTotpStep: z.number().int().nullable(),
  recoveryCodes: z.string(),
  updatedAt: z.union([z.string(), z.number()]),
});
type Owner = z.infer<typeof account>;

async function changePassword(owner: Owner, io: RecoveryTerminal) {
  const password = await io.ask('New password');
  requireSafe(
    passwordSchema.safeParse(password).success &&
      password === (await io.ask('Repeat new password')) &&
      !(await verifyPassword(owner.passwordHash, password)),
    'Choose a different password that meets panel requirements and enter it twice.',
  );
  const passwordHash = await hashPassword(password);
  if (!owner.totpEnabled) {
    // Discard any incomplete enrollment belonging to the previous sessions.
    return { passwordHash, totpSecret: null, lastTotpStep: null, recoveryCodes: '[]' };
  }
  requireSafe(owner.totpSecret);
  const step = verifyTotp(
    owner.totpSecret,
    await io.ask('Fresh six-digit code from your existing authenticator'),
    owner.lastTotpStep,
  );
  requireSafe(step !== null);
  return {
    passwordHash,
    totpSecret: owner.totpSecret,
    lastTotpStep: step,
    recoveryCodes: owner.recoveryCodes,
  };
}

async function replaceAuthenticator(owner: Owner, io: RecoveryTerminal) {
  requireSafe(
    owner.totpEnabled &&
      owner.totpSecret &&
      (await verifyPassword(owner.passwordHash, await io.ask('Current password'))),
  );
  const code = await io.ask('Unused recovery code');
  requireSafe(code.length >= 4 && code.length <= 32);
  const digest = hashRecoveryCode(code);
  const hashes = z
    .array(z.string().regex(/^[0-9a-f]{64}$/))
    .safeParse(JSON.parse(owner.recoveryCodes));
  requireSafe(hashes.success && hashes.data.some((hash) => constantTimeEqual(hash, digest)));
  const totpSecret = generateTotpSecret();
  io.display(
    'Add a new time-based Platter account (SHA-1, 6 digits, 30 seconds). Setup key: ' + totpSecret,
  );
  const step = verifyTotp(totpSecret, await io.ask('Six-digit code from your new authenticator'));
  requireSafe(step !== null);
  const codes = generateRecoveryCodes();
  return {
    credentials: {
      passwordHash: owner.passwordHash,
      totpSecret,
      lastTotpStep: step,
      recoveryCodes: JSON.stringify(codes.map(hashRecoveryCode)),
    },
    codes,
  };
}

export async function recoverOwner(
  mode: 'password' | 'authenticator',
  io: RecoveryTerminal,
  env: NodeJS.ProcessEnv,
) {
  requireSafe(process.platform === 'linux', 'Run recovery from the Linux panel image.');
  const mount = storage(env);
  const email = emailSchema.safeParse(await io.ask('Owner email'));
  const username = usernameSchema.safeParse(await io.ask('Owner username'));
  requireSafe(email.success && username.success);
  requireSafe(
    (await io.ask(
      'Confirm the panel is stopped. This revokes all your sessions and API keys. Type RECOVER',
    )) === 'RECOVER',
    'Cancelled.',
  );
  requireSafe(isDeepStrictEqual(mount, storage(env)), invalidStorage);
  // Node 22 SQLite does not consistently support URI mode=rw. Open the
  // existing file without O_CREAT, then ask SQLite to resolve that descriptor
  // to the original filename for journal and WAL sidecars.
  const fd = openSync(mount.file, constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let connection: DatabaseSync | undefined;
  try {
    const info = fstatSync(fd, { bigint: true });
    requireSafe(info.dev === mount.dev && info.ino === mount.ino, invalidStorage);
    connection = new DatabaseSync('/proc/self/fd/' + fd);
    const db = connection;
    requireSafe(db.prepare('PRAGMA database_list').get()?.file === mount.file, invalidStorage);
    db.exec('PRAGMA trusted_schema=OFF');
    const select =
      db.prepare(`SELECT id,passwordHash,totpEnabled,totpSecret,lastTotpStep,recoveryCodes,updatedAt
      FROM User WHERE email=? AND username=? AND role='owner' AND suspended=0`);
    const read = () => select.get(email.data, username.data);
    const found = account.safeParse(read());
    requireSafe(found.success);
    const owner = found.data;
    // Finish interaction and password hashing before taking SQLite's write lock.
    const { credentials: next, codes } =
      mode === 'password'
        ? { credentials: await changePassword(owner, io), codes: null }
        : await replaceAuthenticator(owner, io);
    requireSafe(isDeepStrictEqual(mount, storage(env)), invalidStorage);
    requireSafe(!io.signal?.aborted, 'Cancelled.');
    db.exec('BEGIN EXCLUSIVE');
    try {
      const current = account.safeParse(read());
      requireSafe(
        current.success && isDeepStrictEqual(current.data, owner),
        'Account changed. Stop the panel and begin again.',
      );
      const now = Date.now();
      const updated = db
        .prepare(
          `UPDATE User SET passwordHash=?,totpSecret=?,lastTotpStep=?,recoveryCodes=?,updatedAt=?
        WHERE id=? AND role='owner' AND suspended=0`,
        )
        .run(
          next.passwordHash,
          next.totpSecret,
          next.lastTotpStep,
          next.recoveryCodes,
          now,
          owner.id,
        );
      requireSafe(updated.changes === 1);
      const sessions = db
        .prepare('UPDATE Session SET revokedAt=? WHERE userId=? AND revokedAt IS NULL')
        .run(now, owner.id).changes;
      const keys = db.prepare('DELETE FROM ApiKey WHERE userId=?').run(owner.id).changes;
      const audit = db
        .prepare(
          `INSERT INTO AuditLog (id,action,actorName,targetType,targetId,targetName,metadata,createdAt)
        VALUES (?,'user.updated','Host recovery','user',?,'owner account',?,?)`,
        )
        .run(
          newId('aud'),
          owner.id,
          JSON.stringify({
            source: 'offline_owner_recovery',
            mode,
            sessionsRevoked: sessions,
            keysRevoked: keys,
          }),
          now,
        );
      requireSafe(audit.changes === 1);
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    io.display('Recovery committed. Your previous sessions and API keys are revoked.');
    if (codes)
      io.display(
        'Store these new single-use recovery codes privately. They appear once.\n' +
          codes.join('\n'),
      );
    if (owner.totpEnabled) io.display('Wait for the next authenticator code before signing in.');
  } finally {
    try {
      connection?.close();
    } finally {
      closeSync(fd);
    }
  }
}
