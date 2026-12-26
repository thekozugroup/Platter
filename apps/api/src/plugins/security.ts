import fastifyCors from '@fastify/cors';
import fastifyHelmet from '@fastify/helmet';
import fastifyRateLimit, { type RateLimitOptions } from '@fastify/rate-limit';
import type { FastifyInstance, FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import { PlatterError } from '@platter/shared';
import { config, isProduction } from '../config.js';

/**
 * 2 MiB for JSON bodies. File uploads do not come through here — they stream via
 * multipart on the files routes, which set their own, much larger, limit.
 */
export const BODY_LIMIT_BYTES = 2 * 1024 * 1024;

/**
 * Credential-guessing budget for the auth routes.
 *
 * The global limit is sized for a UI that polls; it is far too generous for a login form.
 * Ten attempts a minute per client is invisible to a human and useless to a password
 * sprayer. Applied per route, so burning the login bucket does not lock a user out of
 * refreshing an existing session.
 */
export const AUTH_RATE_LIMIT: RateLimitOptions = { max: 10, timeWindow: '1 minute' };

/** A cold browser load checks for a cookie. Tabs and devices on one LAN
 * share the same source address. Bound that total separately from the
 * smaller number of credentials we are willing to reject per minute. */
export const REFRESH_RATE_LIMIT: RateLimitOptions = { max: 30, timeWindow: '1 minute' };

export function protectRefresh(app: FastifyInstance) {
  const failures = app.createRateLimit({
    max: 10,
    timeWindow: '1 minute',
    keyGenerator: rateLimitKey,
  });
  // Reserve attempts until verification finishes, so concurrent requests
  // cannot all spend the last attempt. Only active sources live in this map.
  const pending = new Map<string, number>();
  return async function verify<T>(
    request: FastifyRequest,
    reply: FastifyReply,
    rotate: () => Promise<T>,
  ): Promise<T> {
    const limit = await failures(request, { increment: false });
    const key = limit.key;
    const active = pending.get(key) ?? 0;
    if (!limit.isAllowed && active >= limit.remaining) {
      const retry = limit.remaining > 0 ? 1 : Math.max(1, limit.ttlInSeconds);
      reply.header('Retry-After', retry);
      throw new PlatterError('rate_limited', 'Too many session checks. Try again shortly.');
    }
    pending.set(key, active + 1);
    try {
      return await rotate();
    } catch (error) {
      if (error instanceof PlatterError && (error.status === 401 || error.status === 403))
        await failures(request);
      throw error;
    } finally {
      const remaining = (pending.get(key) ?? 1) - 1;
      if (remaining) pending.set(key, remaining);
      else pending.delete(key);
    }
  };
}

/** Even stricter for the endpoints that mint long-lived credentials. */
export const SENSITIVE_RATE_LIMIT: RateLimitOptions = { max: 5, timeWindow: '1 minute' };

/**
 * Buckets are keyed by source address, and by nothing a client can choose.
 *
 * This hook runs in `onRequest`, long before `authenticate` has verified anything, so every
 * credential visible here is unverified. Keying on one — an API key prefix, a bearer token —
 * hands the caller control of their own bucket: send a different junk `X-API-Key` per
 * request and every request lands in a fresh, empty bucket, which defeats the login
 * brute-force budget, the key-minting budget and the flood ceiling all at once. Verifying
 * the prefix here instead would mean a database lookup per request on the unauthenticated
 * path, which is its own denial of service.
 *
 * `request.ip` is Fastify's, so it only reflects `X-Forwarded-For` when `TRUST_PROXY` is
 * set — i.e. when an operator has said a proxy in front of us rewrites it. It is off by
 * default, so the address cannot be spoofed either.
 */
export function rateLimitKey(request: FastifyRequest): string {
  return `ip:${request.ip}`;
}

const securityPlugin: FastifyPluginAsync = async (app) => {
  await app.register(fastifyHelmet, {
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        baseUri: ["'self'"],
        frameAncestors: ["'none'"],
        objectSrc: ["'none'"],
        // The SPA bundle and the Swagger UI bundle are both same-origin. Swagger UI
        // injects its initialiser inline, which is why 'unsafe-inline' is present for
        // scripts; it is scoped by the same-origin default above.
        scriptSrc: ["'self'", "'unsafe-inline'"],
        // Styled-in-JS and the docs UI both emit inline style attributes.
        styleSrc: ["'self'", "'unsafe-inline'"],
        // Stays `'self'` on purpose, and mod artwork is the reason it is worth stating.
        //
        // Mod icons and gallery screenshots live on cdn.modrinth.com and media.forgecdn.net,
        // so the obvious fix for a grid of blank tiles is to name those CDNs here. Platter
        // proxies them through `GET /servers/:serverId/mods/icon` instead (see
        // `mods/icon-proxy.ts`), because for a self-hosted panel that is the better trade:
        // the operator's browser never beacons to a third party revealing which mods they are
        // reading about, it works on a host whose only egress is `HTTPS_PROXY` — where the
        // server can reach the CDN and the browser cannot — and this directive stays a real
        // boundary instead of a list that grows by one entry per registry.
        imgSrc: ["'self'", 'data:', 'blob:'],
        fontSrc: ["'self'", 'data:'],
        // The console reads over a websocket on the same origin, under either scheme.
        connectSrc: ["'self'", 'ws:', 'wss:'],
        workerSrc: ["'self'", 'blob:'],
        formAction: ["'self'"],
        /*
         * Removed, not omitted — helmet includes it in its defaults, and here it is not
         * merely useless but fatal.
         *
         * Platter speaks plain HTTP and expects TLS, if any, to be terminated in front of
         * it. `upgrade-insecure-requests` tells the browser to re-fetch every subresource
         * over https, so on `http://<host>:8080` the whole bundle is requested from a port
         * with no TLS listener: 34 assets fail with ERR_SSL_PROTOCOL_ERROR and the app
         * renders as a blank white page with an empty `#root`.
         *
         * It hides from every obvious check. curl does not enforce CSP, and browsers exempt
         * localhost as a trusted origin — so `docker run -p 8080:8080` on the machine you
         * are testing from looks perfect. It breaks for exactly one audience: everybody who
         * opens the panel by its address, which is the entire point of the product.
         *
         * A deployment that does terminate TLS gets this from its proxy, along with HSTS,
         * which is turned off just below for the same reason.
         */
        upgradeInsecureRequests: null,
      },
    },
    // Platter is a single-origin app; COEP would break the docs UI's own assets for no gain.
    crossOriginEmbedderPolicy: false,
    // HSTS is only meaningful once TLS is terminated in front of us.
    hsts: isProduction ? { maxAge: 15_552_000, includeSubDomains: true } : false,
  });

  await app.register(fastifyCors, {
    // An empty allowlist means same-origin only, which is the default deployment: the SPA
    // is served by this process. Reflecting arbitrary origins with credentials on would be
    // a session-theft hole, so there is no wildcard path here.
    origin: config.corsOrigins.length > 0 ? config.corsOrigins : false,
    credentials: true,
    methods: ['GET', 'POST', 'PATCH', 'PUT', 'DELETE', 'OPTIONS'],
    allowedHeaders: [
      'Content-Type',
      'Authorization',
      'X-API-Key',
      'X-Request-Id',
      'X-Platter-Schedule-Revision',
    ],
    exposedHeaders: ['X-Request-Id', 'Retry-After'],
    maxAge: 600,
  });

  await app.register(fastifyRateLimit, {
    global: true,
    max: config.rateLimitMax,
    timeWindow: '1 minute',
    keyGenerator: rateLimitKey,
    // The plugin *throws* whatever this returns, so it has to be an Error — returning a
    // plain body object lands in the catch-all 500 branch of the error handler instead.
    // A PlatterError carries its own status and renders the standard envelope, so a
    // throttled client parses the same shape as every other failure.
    errorResponseBuilder: (_request, context) =>
      context.statusCode === 403
        ? new PlatterError('forbidden', 'Blocked for repeatedly exceeding the rate limit.')
        : new PlatterError('rate_limited', `Too many requests. Try again in ${context.after}.`),
  });
};

export default Object.assign(securityPlugin, {
  // Same marker `fastify-plugin` sets (it is not a dependency here), so helmet's headers,
  // CORS and the rate limiter apply to every route rather than to this empty context.
  [Symbol.for('skip-override')]: true,
});
