import fastifyCookie from '@fastify/cookie';
import fastifyJwt from '@fastify/jwt';
import type { Prisma, Server as ServerRecord } from '@prisma/client';
import type {
  FastifyInstance,
  FastifyPluginAsync,
  FastifyRequest,
  preHandlerHookHandler,
} from 'fastify';
import {
  API_PREFIX,
  SERVER_PERMISSIONS,
  roleAtLeast,
  type ApiKeyScope,
  type ServerPermission,
  type UserRole,
} from '@platter/shared';
import { config, isProduction } from '../config.js';
import { prisma, writeTransaction } from '../db.js';
import { ConsoleGrants } from '../lib/console-grants.js';
import { forbidden, internal, notFound, tokenExpired, unauthenticated } from '../lib/errors.js';
import { newId } from '../lib/ids.js';
import { constantTimeEqual, randomToken, sha256Hex } from '../lib/password.js';
import { parseScopes } from '../lib/scopes.js';

/** The projection of a user that is safe to hang off a request. Never carries secrets. */
export interface AuthenticatedUser {
  id: string;
  email: string;
  username: string;
  displayName: string;
  role: UserRole;
  avatarColor: string;
  totpEnabled: boolean;
  suspended: boolean;
  lastLoginAt: Date | null;
  createdAt: Date;
}

/** Browser sessions are tied to one rotating refresh family. API keys
 * instead carry their own immutable scope limit. */
export interface BrowserAuth {
  user: AuthenticatedUser;
  via: 'jwt';
  apiKeyId: null;
  scopes: null;
  familyId: string;
  validUntil: number;
}

export type AuthContext =
  | BrowserAuth
  | {
      user: AuthenticatedUser;
      via: 'apikey';
      apiKeyId: string;
      scopes: ReadonlySet<ApiKeyScope> | null;
    };

export interface RefreshTokenMeta {
  userAgent?: string | null;
  ip?: string | null;
}

export interface IssuedRefreshToken {
  token: string;
  sessionId: string;
  familyId: string;
  expiresAt: Date;
}

export interface RotatedRefreshToken extends IssuedRefreshToken {
  user: AuthenticatedUser;
}

interface AccessTokenPayload {
  fid: string;
  exp?: number;
  sub: string;
  role: UserRole;
  /** Distinguishes access tokens from anything else we might ever sign with this key. */
  typ: 'access';
}

export type { ServerRecord };

declare module 'fastify' {
  interface FastifyRequest {
    /** Populated by `authenticate` / `requireRole` / `requireServerAccess`; null otherwise. */
    auth: AuthContext | null;
    /**
     * The server resolved by `requireServerAccess`, so handlers do not refetch it.
     * Not named `server`: Fastify already owns `request.server` (the instance).
     */
    gameServer: ServerRecord | null;
  }

  interface FastifyInstance {
    authenticate: preHandlerHookHandler;
    /**
     * Authenticated, and acting *as the account* rather than on something it owns.
     *
     * Everything under `/auth` is in this category: the profile, the key list, the session
     * list. A restricted API key is refused outright, because no scope in the vocabulary
     * names "may change the account's login email", and treating the absence of a name as
     * permission is how a read-only key ends up locking an owner out of their own panel.
     */
    requireAccount: preHandlerHookHandler;
    /** Resolves credentials when present and never rejects — for routes with optional auth. */
    tryAuthenticate: preHandlerHookHandler;
    requireRole(minimum: UserRole): preHandlerHookHandler;
    requireServerAccess(permission: ServerPermission): preHandlerHookHandler;
    /** For routes with no `:serverId` to hang a per-server permission off. */
    requireScope(scope: ApiKeyScope): preHandlerHookHandler;

    issueAccessToken(user: AuthenticatedUser, familyId: string): string;
    issueRefreshToken(
      user: AuthenticatedUser,
      meta?: RefreshTokenMeta,
      tx?: Prisma.TransactionClient,
    ): Promise<IssuedRefreshToken>;
    rotateRefreshToken(token: string, meta?: RefreshTokenMeta): Promise<RotatedRefreshToken>;
    revokeRefreshToken(
      token: string | undefined,
      session?: BrowserAuth,
    ): Promise<{ userId: string; familyId: string } | null>;
    /** Verifies an access token off the wire (the console socket's `auth` frame). */
    verifySocketToken(token: string): Promise<BrowserAuth>;
    consoleGrants: ConsoleGrants;
  }
}

/** Selection shared by every path that materialises an `AuthenticatedUser`. */
export const AUTH_USER_SELECT = {
  id: true,
  email: true,
  username: true,
  displayName: true,
  role: true,
  avatarColor: true,
  totpEnabled: true,
  suspended: true,
  lastLoginAt: true,
  createdAt: true,
} as const;

interface UserRow {
  id: string;
  email: string;
  username: string;
  displayName: string;
  role: string;
  avatarColor: string;
  totpEnabled: boolean;
  suspended: boolean;
  lastLoginAt: Date | null;
  createdAt: Date;
}

const VALID_ROLES: readonly string[] = ['owner', 'admin', 'member'];

/**
 * Roles are stored as strings because SQLite has no enums, so the union is re-established
 * here on the way out. A row with an unrecognised role is a corrupted row, and treating it
 * as `member` would silently grant it more than nothing.
 */
export function toAuthenticatedUser(row: UserRow): AuthenticatedUser {
  if (!VALID_ROLES.includes(row.role)) {
    throw internal(`User ${row.id} has an unrecognised role`);
  }
  return { ...row, role: row.role as UserRole };
}

export const REFRESH_COOKIE_NAME = 'platter_refresh';

/** Scoped to the auth routes: no other endpoint has any use for the refresh token. */
export const REFRESH_COOKIE_PATH = `${API_PREFIX}/auth`;

const API_KEY_HEADER = 'x-api-key';
const BEARER_PREFIX = 'Bearer ';

/**
 * `plt_xxxxxxxx.<secret>` — the part before the dot is stored in the clear and indexed, so
 * a presented key costs one lookup, and the secret half is compared against a digest.
 */
const API_KEY_PREFIX_BYTES = 6;
const API_KEY_SECRET_BYTES = 32;

export interface GeneratedApiKey {
  token: string;
  prefix: string;
  tokenHash: string;
}

export function generateApiKey(): GeneratedApiKey {
  const prefix = `plt_${randomToken(API_KEY_PREFIX_BYTES)}`;
  const token = `${prefix}.${randomToken(API_KEY_SECRET_BYTES)}`;
  return { token, prefix, tokenHash: sha256Hex(token) };
}

function apiKeyPrefixOf(token: string): string | null {
  const separator = token.indexOf('.');
  if (separator < 1) return null;
  const prefix = token.slice(0, separator);
  return prefix.startsWith('plt_') ? prefix : null;
}

/** One write per key per minute at most, instead of one per request. */
const API_KEY_TOUCH_INTERVAL_MS = 60_000;

function extractBearerToken(request: FastifyRequest): string | null {
  const header = request.headers.authorization;
  if (typeof header !== 'string' || !header.startsWith(BEARER_PREFIX)) return null;
  const token = header.slice(BEARER_PREFIX.length).trim();
  return token.length > 0 ? token : null;
}

function isExpiredJwtError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const code = (error as { code?: unknown }).code;
  // fast-jwt raises the first; @fastify/jwt re-wraps it as the second.
  return code === 'FAST_JWT_EXPIRED' || code === 'FST_JWT_AUTHORIZATION_TOKEN_EXPIRED';
}

export function activeFamily(familyId: string) {
  return { sessions: { some: { familyId, revokedAt: null, expiresAt: { gt: new Date() } } } };
}

export function freshInteractiveAuthWhere(session: BrowserAuth) {
  if (session.validUntil <= Date.now()) throw tokenExpired();
  return { id: session.user.id, suspended: false, ...activeFamily(session.familyId) };
}

/** Recheck credentials inside a delayed write. Grants and role decisions
 * must then use this snapshot and the rows read in the same transaction. */
export async function liveActor(
  db: Prisma.TransactionClient,
  auth: AuthContext,
): Promise<AuthContext> {
  if (auth.via === 'jwt') {
    const user = await db.user.findUnique({
      where: freshInteractiveAuthWhere(auth),
      select: AUTH_USER_SELECT,
    });
    if (!user) throw tokenExpired();
    return { ...auth, user: toAuthenticatedUser(user) };
  }
  const key = await db.apiKey.findUnique({
    where: { id: auth.apiKeyId, userId: auth.user.id },
    select: { scopes: true, expiresAt: true, user: { select: AUTH_USER_SELECT } },
  });
  if (!key) throw unauthenticated('That API key is not valid.');
  if (key.expiresAt && key.expiresAt.getTime() <= Date.now())
    throw tokenExpired('That API key has expired.');
  if (key.user.suspended) throw forbidden('This account is suspended.');
  const stored = parseScopes(key.scopes);
  // A changed scope cannot widen the request that is already in progress.
  const scopes =
    stored && auth.scopes
      ? new Set([...auth.scopes].filter((value) => stored.has(value)))
      : (stored ?? auth.scopes);
  return { ...auth, user: toAuthenticatedUser(key.user), scopes };
}

export async function loadAuthUser(
  userId: string,
  familyId: string,
): Promise<AuthenticatedUser | null> {
  // Fold the indexed family predicate into the user lookup already needed
  // to see live roles and suspension. Never authorize a revoked generation
  // unless the same login still has a current refresh token.
  const row = await prisma.user.findUnique({
    where: { id: userId, ...activeFamily(familyId) },
    select: AUTH_USER_SELECT,
  });
  return row ? toAuthenticatedUser(row) : null;
}

/**
 * The second half of "authorised twice" (docs/ARCHITECTURE.md §4), applied to REST.
 *
 * A scoped key is refused before anything touches the database: an under-scoped credential
 * should learn nothing about which servers exist, and a rejection that costs no query is
 * also the cheapest thing to do under a key looping on a call it may not make.
 *
 * `scope: null` means "this surface has no scope that expresses it" — the admin routes,
 * where there is no per-server permission a subuser could hold either. A restricted key is
 * refused there rather than assumed to hold a grant the vocabulary cannot name.
 */
export function assertScope(auth: AuthContext, scope: ApiKeyScope | null): void {
  if (auth.scopes === null) return;
  if (scope !== null && auth.scopes.has(scope)) return;
  throw forbidden(
    scope === null
      ? 'This API key is not allowed to act on the account itself.'
      : `This API key is not scoped for ${scope}.`,
  );
}

/**
 * The same check from inside a handler, for a route whose required permission is only known
 * once the body has been parsed — the power endpoint, where the action names the grant.
 */
export function assertRequestScope(request: FastifyRequest, scope: ApiKeyScope): void {
  if (!request.auth) throw unauthenticated();
  assertScope(request.auth, scope);
}

interface PermissionLogger {
  error(context: Record<string, unknown>, message: string): void;
}

function parsePermissions(
  raw: string,
  serverId: string,
  log?: PermissionLogger,
): ServerPermission[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    log?.error({ serverId }, 'subuser permissions column is not valid JSON');
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  // Unknown strings are dropped rather than trusted: a permission this build does not
  // recognise must never widen access.
  return parsed.filter(
    (value): value is ServerPermission =>
      typeof value === 'string' && (SERVER_PERMISSIONS as readonly string[]).includes(value),
  );
}

/**
 * Everything the acting principal may do on one server, as a set.
 *
 * Owners and admins hold the whole vocabulary; a collaborator holds their stored grant; a
 * scoped API key intersects whichever of those applies with its own scopes, because a key
 * must never be able to do something over one surface that it could not do over another.
 * Someone with no relationship to the server at all holds nothing.
 */
export async function effectiveServerPermissions(
  auth: Pick<AuthContext, 'user' | 'scopes'>,
  server: Pick<ServerRecord, 'id' | 'ownerId'>,
  log?: PermissionLogger,
): Promise<ReadonlySet<ServerPermission>> {
  let held: readonly ServerPermission[];
  if (roleAtLeast(auth.user.role, 'admin') || server.ownerId === auth.user.id) {
    held = SERVER_PERMISSIONS;
  } else {
    const subuser = await prisma.serverSubuser.findUnique({
      where: { serverId_userId: { serverId: server.id, userId: auth.user.id } },
      select: { permissions: true },
    });
    held = subuser ? parsePermissions(subuser.permissions, server.id, log) : [];
  }

  const scopes = auth.scopes;
  return new Set(scopes === null ? held : held.filter((permission) => scopes.has(permission)));
}

/**
 * A second per-server permission, checked inside a handler that already ran behind
 * `requireServerAccess`.
 *
 * This exists because "authorised at the door" is not the same as "authorised in the room".
 * A schedule is a stored instruction to do something to a server, and the executor that
 * runs it later has no principal to check — so the check has to happen where the principal
 * is still present, against the permission the *action* needs rather than the one the
 * route needs.
 */
export async function assertServerPermission(
  request: FastifyRequest,
  permission: ServerPermission,
): Promise<void> {
  const auth = request.auth;
  if (!auth) throw unauthenticated();
  // Scope first and unconditionally: a key without the scope learns nothing further, and
  // the message names the scope rather than the server.
  assertScope(auth, permission);
  const server = requireServer(request);
  const held = await effectiveServerPermissions(auth, server, request.log);
  if (!held.has(permission)) {
    throw forbidden('You do not have permission to do that on this server.');
  }
}

const authPlugin: FastifyPluginAsync = async (app) => {
  await app.register(fastifyCookie);
  await app.register(fastifyJwt, {
    secret: config.jwtSecret,
    sign: { expiresIn: config.accessTokenTtl },
  });

  app.decorate('consoleGrants', new ConsoleGrants());
  app.decorateRequest('auth', null);
  app.decorateRequest('gameServer', null);

  // -------------------------------------------------------------------------
  // Credential resolution
  // -------------------------------------------------------------------------

  function verifyAccessToken(token: string): AccessTokenPayload {
    let payload: AccessTokenPayload;
    try {
      payload = app.jwt.verify<AccessTokenPayload>(token);
    } catch (error) {
      throw isExpiredJwtError(error) ? tokenExpired() : unauthenticated('That token is not valid.');
    }
    if (payload.typ !== 'access' || typeof payload.sub !== 'string') {
      throw unauthenticated('That token is not valid.');
    }
    return payload;
  }

  async function resolveJwt(token: string): Promise<BrowserAuth> {
    const payload = verifyAccessToken(token);
    if (typeof payload.exp !== 'number' || !Number.isSafeInteger(payload.exp * 1000))
      throw unauthenticated('That token is not valid.');
    // Old unbound access tokens must rotate once before they can be used.
    if (typeof payload.fid !== 'string' || !payload.fid) throw tokenExpired();
    const user = await loadAuthUser(payload.sub, payload.fid);
    if (!user) throw tokenExpired();
    if (user.suspended) throw forbidden('This account is suspended.');
    return {
      user,
      via: 'jwt',
      apiKeyId: null,
      scopes: null,
      familyId: payload.fid,
      validUntil: payload.exp * 1000,
    };
  }

  async function resolveApiKey(token: string): Promise<AuthContext> {
    const prefix = apiKeyPrefixOf(token);
    if (!prefix) throw unauthenticated('That API key is not valid.');

    const record = await prisma.apiKey.findUnique({
      where: { prefix },
      select: {
        id: true,
        tokenHash: true,
        scopes: true,
        expiresAt: true,
        lastUsedAt: true,
        user: { select: AUTH_USER_SELECT },
      },
    });

    // Hash unconditionally so a wrong prefix and a wrong secret take the same time.
    const presented = sha256Hex(token);
    if (!record || !constantTimeEqual(record.tokenHash, presented)) {
      throw unauthenticated('That API key is not valid.');
    }
    if (record.expiresAt !== null && record.expiresAt.getTime() <= Date.now()) {
      throw tokenExpired('That API key has expired.');
    }
    if (record.user.suspended) throw forbidden('This account is suspended.');

    touchApiKey(record.id, record.lastUsedAt);
    return {
      user: toAuthenticatedUser(record.user),
      via: 'apikey',
      apiKeyId: record.id,
      scopes: parseScopes(record.scopes),
    };
  }

  /**
   * Deliberately not awaited: "when was this key last used" is telemetry, and making every
   * API request wait on a write to record it would be a poor trade.
   */
  function touchApiKey(id: string, lastUsedAt: Date | null): void {
    const now = Date.now();
    if (lastUsedAt !== null && now - lastUsedAt.getTime() < API_KEY_TOUCH_INTERVAL_MS) return;

    void prisma.apiKey
      .update({ where: { id }, data: { lastUsedAt: new Date(now) } })
      .catch((error: unknown) => {
        app.log.warn({ err: error, apiKeyId: id }, 'failed to record API key usage');
      });
  }

  async function resolveAuth(request: FastifyRequest): Promise<AuthContext | null> {
    const apiKey = request.headers[API_KEY_HEADER];
    if (typeof apiKey === 'string' && apiKey.length > 0) return resolveApiKey(apiKey);

    const bearer = extractBearerToken(request);
    if (bearer) return resolveJwt(bearer);

    return null;
  }

  /**
   * Idempotent so `requireRole` and `requireServerAccess` work whether or not
   * `authenticate` also ran — a route that lists both preHandlers pays for one lookup.
   */
  async function ensureAuth(request: FastifyRequest): Promise<AuthContext> {
    if (request.auth) return request.auth;
    const auth = await resolveAuth(request);
    if (!auth) throw unauthenticated();
    request.auth = auth;
    return auth;
  }

  const authenticate: preHandlerHookHandler = async (request) => {
    await ensureAuth(request);
  };
  app.decorate('authenticate', authenticate);

  const requireAccount: preHandlerHookHandler = async (request) => {
    assertScope(await ensureAuth(request), null);
  };
  app.decorate('requireAccount', requireAccount);

  const tryAuthenticate: preHandlerHookHandler = async (request) => {
    if (request.auth) return;
    try {
      request.auth = await resolveAuth(request);
    } catch {
      // Bad credentials on an optional-auth route are the same as no credentials: the
      // route decides what an anonymous caller sees.
      request.auth = null;
    }
  };
  app.decorate('tryAuthenticate', tryAuthenticate);

  app.decorate('requireRole', (minimum: UserRole): preHandlerHookHandler => {
    const handler: preHandlerHookHandler = async (request) => {
      const auth = await ensureAuth(request);
      assertScope(auth, null);
      if (!roleAtLeast(auth.user.role, minimum)) throw forbidden();
    };
    return handler;
  });

  app.decorate('requireScope', (scope: ApiKeyScope): preHandlerHookHandler => {
    const handler: preHandlerHookHandler = async (request) => {
      assertScope(await ensureAuth(request), scope);
    };
    return handler;
  });

  // -------------------------------------------------------------------------
  // Per-server authorisation
  // -------------------------------------------------------------------------

  app.decorate('requireServerAccess', (permission: ServerPermission): preHandlerHookHandler => {
    const handler: preHandlerHookHandler = async (request) => {
      const auth = await ensureAuth(request);
      const { user } = auth;
      assertScope(auth, permission);

      const params = request.params as Record<string, unknown> | undefined;
      const serverId = params?.['serverId'];
      // A malformed id is answered exactly like a missing server, so probing the route
      // with junk tells an attacker nothing.
      if (typeof serverId !== 'string' || serverId.length === 0) throw notFound('server');

      const server = await prisma.server.findUnique({ where: { id: serverId } });
      if (!server) throw notFound('server');

      const isAdmin = roleAtLeast(user.role, 'admin');
      if (!isAdmin && server.ownerId !== user.id) {
        const subuser = await prisma.serverSubuser.findUnique({
          where: { serverId_userId: { serverId: server.id, userId: user.id } },
          select: { permissions: true },
        });
        // No relationship at all: 404, not 403. A 403 would confirm the server exists.
        if (!subuser) throw notFound('server');
        if (!parsePermissions(subuser.permissions, server.id, app.log).includes(permission)) {
          throw forbidden('You do not have permission to do that on this server.');
        }
      }

      request.gameServer = server;
    };
    return handler;
  });

  // -------------------------------------------------------------------------
  // Tokens
  // -------------------------------------------------------------------------

  app.decorate('issueAccessToken', (user: AuthenticatedUser, familyId: string): string => {
    const payload: AccessTokenPayload = {
      fid: familyId,
      sub: user.id,
      role: user.role,
      typ: 'access',
    };
    return app.jwt.sign(payload);
  });

  async function createSession(
    user: AuthenticatedUser,
    familyId: string,
    meta: RefreshTokenMeta | undefined,
    tx: Prisma.TransactionClient = prisma,
  ): Promise<IssuedRefreshToken> {
    const token = randomToken();
    const sessionId = newId('ses');
    const expiresAt = new Date(Date.now() + config.refreshTokenTtlSeconds * 1000);

    await tx.session.create({
      data: {
        id: sessionId,
        userId: user.id,
        tokenHash: sha256Hex(token),
        familyId,
        userAgent: meta?.userAgent ?? null,
        ip: meta?.ip ?? null,
        expiresAt,
      },
    });

    return { token, sessionId, familyId, expiresAt };
  }

  app.decorate(
    'issueRefreshToken',
    async (
      user: AuthenticatedUser,
      meta?: RefreshTokenMeta,
      tx?: Prisma.TransactionClient,
    ): Promise<IssuedRefreshToken> => {
      // A fresh login starts a new family, so revoking one compromised chain does not sign
      // the user out of their other devices.
      return createSession(user, newId('ses'), meta, tx);
    },
  );

  app.decorate(
    'rotateRefreshToken',
    async (token: string, meta?: RefreshTokenMeta): Promise<RotatedRefreshToken> => {
      const tokenHash = sha256Hex(token);
      const result = await writeTransaction(async (tx) => {
        const session = await tx.session.findUnique({
          where: { tokenHash },
          select: {
            id: true,
            familyId: true,
            userId: true,
            revokedAt: true,
            expiresAt: true,
            user: { select: AUTH_USER_SELECT },
          },
        });
        if (!session || session.expiresAt.getTime() <= Date.now()) throw tokenExpired();
        const { familyId, userId } = session;
        if (session.revokedAt !== null) {
          // Commit revocation before reporting reuse. Throwing inside the
          // transaction would roll back the protection.
          await tx.session.updateMany({
            where: { familyId, userId, revokedAt: null },
            data: { revokedAt: new Date() },
          });
          return { reused: true, familyId, userId } as const;
        }
        const user = toAuthenticatedUser(session.user);
        if (user.suspended) throw forbidden('This account is suspended.');
        await tx.session.update({ where: { id: session.id }, data: { revokedAt: new Date() } });
        const issued = await createSession(user, familyId, meta, tx);
        return { reused: false, issued: { ...issued, user } } as const;
      });
      if (result.reused) {
        app.consoleGrants.changed(result.userId, undefined, result.familyId);
        app.log.warn({ familyId: result.familyId }, 'refresh token reuse detected; family revoked');
        throw tokenExpired();
      }
      return result.issued;
    },
  );

  app.decorate('revokeRefreshToken', async (token: string | undefined, session?: BrowserAuth) => {
    // The rotating cookie is the current browser login. Its predecessor
    // may still be in flight. Close that family, never an unrelated device.
    const target = await writeTransaction(async (tx) => {
      const fromCookie = token
        ? await tx.session.findUnique({
            where: { tokenHash: sha256Hex(token) },
            select: { familyId: true, userId: true },
          })
        : null;
      const current =
        fromCookie ?? (session ? { familyId: session.familyId, userId: session.user.id } : null);
      if (current)
        await tx.session.updateMany({
          where: { ...current, revokedAt: null },
          data: { revokedAt: new Date() },
        });
      return current;
    });
    if (target) app.consoleGrants.changed(target.userId, undefined, target.familyId);
    return target;
  });

  app.decorate('verifySocketToken', async (token: string): Promise<BrowserAuth> => {
    return resolveJwt(token);
  });
};

/**
 * The server `requireServerAccess` loaded, for handlers that ran behind it.
 *
 * It throws rather than returning null so a route that forgot the preHandler fails loudly
 * instead of quietly serving an unauthorised request.
 */
export function requireServer(request: FastifyRequest): ServerRecord {
  if (!request.gameServer) {
    throw internal('requireServerAccess did not run for this route');
  }
  return request.gameServer;
}

/**
 * Standalone form for callers that hold an instance but not a request — the console socket
 * verifies its `auth` frame outside any route's preHandler chain.
 */
export function verifySocketToken(app: FastifyInstance, token: string): Promise<BrowserAuth> {
  return app.verifySocketToken(token);
}

/** Cookie options for the refresh token, shared by login, refresh and logout. */
export function refreshCookieOptions(maxAgeSeconds: number = config.refreshTokenTtlSeconds): {
  httpOnly: true;
  sameSite: 'lax';
  secure: boolean;
  path: string;
  maxAge: number;
} {
  return {
    httpOnly: true,
    // Lax, not Strict: the SPA is same-origin, and Strict would drop the cookie on a
    // top-level navigation back into Platter from an external link.
    sameSite: 'lax',
    secure: isProduction,
    path: REFRESH_COOKIE_PATH,
    maxAge: maxAgeSeconds,
  };
}

export default Object.assign(authPlugin, {
  // Marks the plugin as non-encapsulated — the same thing `fastify-plugin` does, written
  // out because it is not a dependency of this package. Without it every decorator below
  // would be scoped to this plugin's own context and invisible to the routes.
  [Symbol.for('skip-override')]: true,
});
