import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { API_PREFIX, PlatterError, idSchema, readFileQuerySchema } from '@platter/shared';
import { prisma } from '../db.js';
import type { BackupProgress } from '../lib/file-stream.js';
import { clientAbortSignal } from '../lib/client-abort.js';
import { forbidden, notFound, tokenExpired } from '../lib/errors.js';
import { loadAuthUser, effectiveServerPermissions } from '../plugins/auth.js';
import { getBackupDownload } from '../services/backups.js';
import { getServerFileForDownload } from '../services/files.js';

type Target = { serverId: string } & (
  { kind: 'file'; path: string } | { kind: 'backup'; id: string }
);

// Both REST and the browser form stream the same open descriptor.
export async function attachment(target: Target, signal: AbortSignal, onCheck?: BackupProgress) {
  if (target.kind === 'backup') {
    const archive = await getBackupDownload(target.serverId, target.id, signal, onCheck);
    return {
      ...archive,
      type: 'application/gzip',
      disposition: `attachment; filename="${archive.filename}"`,
    };
  }
  const file = await getServerFileForDownload(target.serverId, target.path, signal);
  const ascii = file.name.replace(/[^\x20-\x7E]/g, '_').replace(/"/g, "'");
  // RFC 8187 attribute values also escape apostrophes, stars and parentheses.
  const encoded = encodeURIComponent(file.name).replace(
    /['()*]/g,
    (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase(),
  );
  return {
    ...file,
    type: file.mimeType ?? 'application/octet-stream',
    disposition: `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`,
  };
}

export function sendAttachment(reply: FastifyReply, file: Awaited<ReturnType<typeof attachment>>) {
  reply
    .header('cache-control', 'private, no-store')
    .header('x-accel-buffering', 'no')
    .header('content-type', file.type)
    .header('content-length', file.sizeBytes)
    .header('content-disposition', file.disposition);
  return file.stream;
}

const TTL = 30_000;
const CHECK_DEADLINE = 60 * 60_000;
const consumePath = '/downloads/consume';
const cookie = { path: API_PREFIX + consumePath, sameSite: 'strict', httpOnly: true } as const;
const hash = (token: string, nonce: string) =>
  createHash('sha256').update(token).update(nonce).digest();
const server = z.object({ serverId: z.string().min(1).max(64) });
const statusId = z.string().regex(/^[a-f0-9]{32}$/);

type Grant = {
  owner: string;
  familyId: string;
  expires: number;
  validUntil: number;
  checking?: { state: 'checking'; checkedBytes: number; sizeBytes: number | null };
  timer: NodeJS.Timeout;
  claim?: { target: Target; digest: Buffer; paired: boolean };
  opening?: AbortController;
  outcome?: { state: 'failed' } | { state: 'accepted'; sizeBytes: number };
};

async function allowed(grant: Grant, target: Target) {
  const [account, row] = await Promise.all([
    loadAuthUser(grant.owner, grant.familyId),
    prisma.server.findUnique({
      where: { id: target.serverId },
      select: { id: true, ownerId: true },
    }),
  ]);
  if (!account || account.suspended || !row) return false;
  const permission = target.kind === 'backup' ? 'backups.read' : 'files.read';
  const held = await effectiveServerPermissions(
    {
      user: account,
      scopes: new Set([permission]),
    },
    row,
  );
  return held.has(permission);
}

function browser(request: FastifyRequest) {
  if (request.auth?.via !== 'jwt') throw forbidden();
  return request.auth;
}

/** Each instance holds only unredeemed claims, active handoffs and brief status receipts.
 * No access token, stream or archive lives here. Never grant authority to a status id.
 */
export function browserDownloads() {
  const grants = new Map<string, Grant>();
  function erase(id: string) {
    const grant = grants.get(id);
    if (!grant) return;
    grants.delete(id);
    clearTimeout(grant.timer);
    grant.opening?.abort();
  }
  function expireIn(id: string, grant: Grant, ms: number) {
    clearTimeout(grant.timer);
    grant.expires = Date.now() + ms;
    grant.timer = setTimeout(() => erase(id), ms).unref();
  }
  function revoke(owner: string, familyId?: string) {
    for (const [id, grant] of grants)
      if (grant.owner === owner && (!familyId || grant.familyId === familyId)) erase(id);
  }
  const routes: FastifyPluginAsync = async (fastify) => {
    const app = fastify.withTypeProvider<ZodTypeProvider>();
    app.addHook('onClose', async () => {
      for (const id of grants.keys()) erase(id);
    });
    app.addHook('onRequest', async (request, reply) => {
      reply.header('cache-control', 'private, no-store');
      const site = request.headers['sec-fetch-site'];
      if (site !== undefined && site !== 'same-origin') throw forbidden();
    });

    function issue(request: FastifyRequest, reply: FastifyReply, target: Target) {
      const {
        user: { id: owner },
        familyId,
        validUntil,
      } = browser(request);
      if (
        grants.size >= 256 ||
        Array.from(grants.values()).filter((g) => g.owner === owner).length >= 8
      )
        throw new PlatterError(
          'rate_limited',
          'Too many downloads are starting. Try again shortly.',
        );
      const now = Date.now();
      const expires = Math.min(now + TTL, validUntil);
      if (!Number.isFinite(expires) || expires - now < 1000) throw tokenExpired();

      const id = randomBytes(16).toString('hex');
      const token = randomBytes(32).toString('hex');
      // HTTP on a LAN and older browsers may omit Fetch Metadata. Bind the
      // proof to this browser as well, without comparing proxy Host headers.
      const nonce = request.headers['sec-fetch-site'] ? '' : randomBytes(16).toString('hex');
      if (nonce)
        reply.setCookie('platter_dl_' + id, nonce, {
          ...cookie,
          maxAge: TTL / 1000,
          secure: request.protocol === 'https',
        });
      grants.set(id, {
        owner,
        familyId,
        expires,
        validUntil,
        timer: setTimeout(() => erase(id), expires - now).unref(),
        claim: { target, digest: hash(token, nonce), paired: !!nonce },
      });
      return { id, token };
    }

    app.post(
      '/servers/:serverId/files/download-grant',
      {
        preHandler: app.requireServerAccess('files.read'),
        schema: { hide: true, params: server, body: readFileQuerySchema.strict() },
      },
      async (request, reply) =>
        issue(request, reply, {
          kind: 'file',
          serverId: request.params.serverId,
          path: request.body.path,
        }),
    );
    app.post(
      '/servers/:serverId/backups/:id/download-grant',
      {
        preHandler: app.requireServerAccess('backups.read'),
        schema: { hide: true, params: server.extend({ id: idSchema }), body: z.strictObject({}) },
      },
      async (request, reply) => issue(request, reply, { kind: 'backup', ...request.params }),
    );

    app.post(
      '/downloads/status',
      {
        preHandler: app.authenticate,
        schema: {
          hide: true,
          body: z.strictObject({ id: statusId, cancel: z.literal(true).optional() }),
        },
      },
      async (request) => {
        const grant = grants.get(request.body.id);
        const session = browser(request);
        if (
          !grant ||
          grant.owner !== session.user.id ||
          grant.familyId !== session.familyId ||
          grant.expires <= Date.now()
        )
          throw notFound('download');
        if (grant.outcome) {
          erase(request.body.id);
          return grant.outcome;
        }
        if (request.body.cancel) {
          erase(request.body.id);
          return { state: 'cancelled' };
        }
        // A session can renew during a long checksum check. Only a
        // successful poll in this same sign-in proves a fresh token.
        if (grant.checking) {
          grant.validUntil = Math.max(grant.validUntil, session.validUntil);
          return grant.checking;
        }
        return { state: 'pending' };
      },
    );

    // Strict form parser isolated to this plugin. The proof is never in a URL.
    app.addContentTypeParser(
      'application/x-www-form-urlencoded',
      { parseAs: 'string', bodyLimit: 128 },
      (_request, body, done) => {
        const match = /^id=([a-f0-9]{32})&token=([a-f0-9]{64})$/.exec(String(body));
        done(null, match ? { id: match[1], token: match[2] } : null);
      },
    );
    // A navigation with no attachment must leave the panel open. Only
    // the authenticated tab can read the outcome through /downloads/status.
    app.post(
      '/downloads/consume',
      {
        bodyLimit: 128,
        schema: { hide: true },
        errorHandler: (_error, _request, reply) => reply.code(204).send(),
      },
      async (request, reply) => {
        const skip = () => reply.code(204).send();
        if (
          request.headers['content-type']?.split(';')[0] !== 'application/x-www-form-urlencoded' ||
          !request.body
        )
          return skip();
        const { id, token } = request.body as { id: string; token: string };
        const grant = grants.get(id);
        const claim = grant?.claim;
        if (!grant || !claim || grant.expires <= Date.now()) return skip();
        const key = 'platter_dl_' + id;
        const nonce = claim.paired ? request.cookies[key] : '';
        if (
          nonce === undefined ||
          (!claim.paired && !request.headers['sec-fetch-site']) ||
          !timingSafeEqual(claim.digest, hash(token, nonce))
        )
          return skip();

        // Consume before the first await. The remaining receipt has no authority.
        delete grant.claim;
        if (claim.paired) reply.clearCookie(key, cookie);
        grant.opening = new AbortController();
        const signal = AbortSignal.any([clientAbortSignal(reply), grant.opening.signal]);
        let file: Awaited<ReturnType<typeof attachment>> | undefined;
        try {
          if (!(await allowed(grant, claim.target))) throw forbidden();
          file = await attachment(claim.target, signal, (checkedBytes, sizeBytes) => {
            if (signal.aborted || grant.expires <= Date.now()) throw forbidden();
            // Extend only a spent receipt when the checksum worker
            // starts. The single-use proof can never gain more time.
            if (!grant.checking) expireIn(id, grant, CHECK_DEADLINE);
            grant.checking = { state: 'checking', checkedBytes, sizeBytes };
          });
          // Opening a busy transfer can queue. Check the live account, owner and
          // permission after that wait, before a single byte reaches the caller.
          if (
            !(await allowed(grant, claim.target)) ||
            signal.aborted ||
            grant.validUntil <= Date.now() ||
            grant.expires <= Date.now()
          )
            throw forbidden();
          const stream = sendAttachment(reply, file);
          grant.outcome = { state: 'accepted', sizeBytes: file.sizeBytes };
          return stream;
        } catch {
          file?.stream.destroy();
          grant.outcome = { state: 'failed' };
          return skip();
        } finally {
          delete grant.opening;
          delete grant.checking;
          // Preserve the receipt for a late status poll, never the spent claim.
          if (grants.has(id)) expireIn(id, grant, TTL);
        }
      },
    );
  };
  return { routes, revoke };
}
