import {
  API_PREFIX,
  ERROR_MESSAGES,
  defaultHttpRetryable,
  isApiErrorBody,
  type ErrorCode,
  type AuthResponse,
  type SessionUser,
} from '@platter/shared';
import { markSession, sessionMarker, withCookieLock } from './browser-session.js';

/**
 * The single HTTP path to the API.
 *
 * Three things live here that are easy to get subtly wrong if every call site does its
 * own fetch: the access token never touching storage, refresh being single-flight, and
 * every failure arriving as a typed `ApiError` rather than a raw Response.
 */

export class ApiError extends Error {
  readonly code: ErrorCode;
  readonly status: number;
  readonly details?: Record<string, string[]>;
  readonly requestId?: string;
  readonly retryableOverride?: boolean;

  constructor(init: {
    code: ErrorCode;
    message: string;
    status: number;
    details?: Record<string, string[]>;
    requestId?: string;
    retryable?: boolean;
  }) {
    super(init.message);
    this.name = 'ApiError';
    this.code = init.code;
    this.status = init.status;
    if (typeof init.retryable === 'boolean') this.retryableOverride = init.retryable;
    if (init.details) this.details = init.details;
    if (init.requestId) this.requestId = init.requestId;
  }

  /** Field errors keyed by form field name, ready to hand to a form. */
  get fieldErrors(): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [path, messages] of Object.entries(this.details ?? {})) {
      const first = messages[0];
      if (first) out[path] = first;
    }
    return out;
  }

  /** Whether retrying the same request could plausibly succeed. */
  get retryable(): boolean {
    return this.retryableOverride ?? defaultHttpRetryable(this.code, this.status);
  }

  /** A positive hint lets the user retry. Never expand automatic replays. */
  get autoRetryable(): boolean {
    return this.retryableOverride !== false && defaultHttpRetryable(this.code, this.status);
  }
}

/** A failure before we ever reached the API — offline, DNS, connection reset. */
export class NetworkError extends Error {
  constructor(cause?: unknown) {
    super('Cannot reach the server. Check your connection.');
    this.name = 'NetworkError';
    this.cause = cause;
  }
}

type Listener = (token: string | null, user?: SessionUser) => void;

export interface RequestOptions extends Omit<RequestInit, 'body' | 'method'> {
  body?: unknown;
  query?: Record<string, string | number | boolean | undefined | null>;
  /** Skip the refresh-and-retry dance — used by the refresh call itself. */
  skipAuthRetry?: boolean;
  /**
   * Non-2xx statuses that are *outcomes*, not failures — their body is parsed and returned
   * like a 200 instead of being thrown away as an error.
   *
   * Two routes need this today and both designed it deliberately.
   * `POST /servers/:id/proposals/:id/approve` answers 409 with the full `ApprovalOutcome`
   * — the diff, the new digest, the reason it was blocked. That body *is* the feature: it
   * is what the reviewer reads before approving again. `GET /system/ready` answers 503
   * carrying the per-check breakdown that says which dependency is down.
   *
   * Throwing those away leaves the UI unable to say anything more useful than "conflict",
   * and in the proposal case leaves a drifted proposal permanently unapprovable.
   *
   * The caller's `T` must cover every listed status; switch on a discriminant in the body,
   * not on the HTTP code, which is not returned here.
   */
  expect?: readonly number[];
}

class ApiClient {
  /**
   * Held in memory only. A token in localStorage is readable by any script that gets
   * injected into the page; the refresh token lives in an httpOnly cookie the JS cannot
   * touch, and a page reload re-mints the access token from it.
   */
  #accessToken: string | null = null;
  #refreshInFlight: Promise<AuthResponse> | null = null;
  #listeners = new Set<Listener>();
  #marker = sessionMarker();
  #identity: string | null = null;
  #lifetime = new AbortController();

  get accessToken(): string | null {
    this.checkSession();
    return this.#accessToken;
  }

  get sessionSignal(): AbortSignal {
    return this.#lifetime.signal;
  }

  checkSession(): void {
    const marker = sessionMarker();
    if (marker !== this.#marker) {
      this.#marker = marker;
      this.setAccessToken(null);
    }
  }

  #assertCurrent(signal: AbortSignal): void {
    this.checkSession();
    signal.throwIfAborted();
  }

  setAccessToken(token: string | null, user?: SessionUser): void {
    this.#accessToken = token;
    if (token === null) {
      const previous = this.#lifetime;
      this.#lifetime = new AbortController();
      this.#refreshInFlight = null;
      this.#identity = null;
      previous.abort();
    }
    if (user) this.#identity = user.id;
    for (const listener of this.#listeners) listener(token, user);
  }

  onTokenChange(listener: Listener): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  /** Only an explicit sign-in may switch accounts. Other tabs must discard
   * their UI and credentials instead of adopting the new cookie on a retry. */
  async signIn(
    path: '/auth/login' | '/auth/register' | '/auth/totp/recover',
    body: unknown,
  ): Promise<SessionUser> {
    const lifetime = this.sessionSignal;
    return withCookieLock(async (signal) => {
      this.#assertCurrent(lifetime);
      const session = await this.post<AuthResponse>(path, body, { signal, skipAuthRetry: true });
      this.#assertCurrent(lifetime);
      this.#marker = markSession('in');
      this.setAccessToken(null);
      this.setAccessToken(session.accessToken, session.user);
      return session.user;
    });
  }

  async signOut(): Promise<void> {
    const token = this.accessToken;
    if (!token && !this.#refreshInFlight) return;
    this.#marker = markSession('out');
    this.setAccessToken(null);
    const lifetime = this.sessionSignal;
    // Sign out locally even when the server is offline. A later login
    // supersedes a logout still waiting its turn for the cookie.
    await withCookieLock(async (signal) => {
      this.#assertCurrent(lifetime);
      await this.post('/auth/logout', undefined, {
        signal,
        skipAuthRetry: true,
        headers: token ? { authorization: `Bearer ${token}` } : undefined,
      });
    }).catch(() => undefined);
  }

  async request<T>(method: string, path: string, options: RequestOptions = {}): Promise<T> {
    const lifetime = this.sessionSignal;
    const token = this.#accessToken;
    const accountMutation = method !== 'GET' && buildUrl(path).startsWith(API_PREFIX + '/auth/');
    try {
      // A password change clears the cookie. Release its lock before
      // attempting any renewal, including after a rejection.
      if (method === 'POST' && buildUrl(path) === API_PREFIX + '/auth/password') {
        return await withCookieLock((signal) =>
          this.#request<T>(
            method,
            path,
            {
              ...options,
              signal: options.signal ? AbortSignal.any([options.signal, signal]) : signal,
            },
            lifetime,
          ),
        );
      }
      return await this.#request<T>(method, path, options, lifetime);
    } catch (error) {
      if (!(error instanceof ApiError) || error.status !== 401 || !token || options.skipAuthRetry)
        throw error;
      this.#assertCurrent(lifetime);
      if (error.code !== 'token_expired') {
        if (error.code === 'unauthenticated' && !accountMutation && token === this.#accessToken)
          this.setAccessToken(null);
        throw error;
      }
      // A late rejection may belong to an older, already renewed token.
      if (token === this.#accessToken) await this.refreshSession();
      this.#assertCurrent(lifetime);
      options.signal?.throwIfAborted();
      if (accountMutation) {
        throw new ApiError({
          code: 'token_expired',
          status: 401,
          message: 'Session renewed. Review your changes and submit again.',
        });
      }
      // Only a typed expiry from authentication allows one protected retry.
      return this.#request<T>(method, path, options, lifetime);
    }
  }

  async #request<T>(
    method: string,
    path: string,
    options: RequestOptions,
    lifetime: AbortSignal,
  ): Promise<T> {
    this.#assertCurrent(lifetime);
    const { body, query, skipAuthRetry: _skip, expect, headers, ...rest } = options;
    const url = buildUrl(path, query);

    const requestHeaders = new Headers(headers);
    requestHeaders.set('accept', 'application/json');
    if (this.#accessToken) requestHeaders.set('authorization', `Bearer ${this.#accessToken}`);

    let payload: BodyInit | undefined;
    if (body instanceof FormData) {
      // Let the browser set the multipart boundary — setting it by hand corrupts the body.
      payload = body;
    } else if (body !== undefined) {
      requestHeaders.set('content-type', 'application/json');
      payload = JSON.stringify(body);
    }

    let response: Response;
    try {
      response = await fetch(url, {
        ...rest,
        signal: rest.signal ? AbortSignal.any([lifetime, rest.signal]) : lifetime,
        method,
        headers: requestHeaders,
        body: payload,
        // Sends the refresh cookie; also required for the login/refresh Set-Cookie to stick.
        credentials: 'include',
      });
    } catch (cause) {
      this.#assertCurrent(lifetime);
      if (cause instanceof DOMException && cause.name === 'AbortError') throw cause;
      throw new NetworkError(cause);
    }

    this.#assertCurrent(lifetime);
    const expected = response.status !== 401 && (expect?.includes(response.status) ?? false);
    if (!response.ok && !expected) {
      const error = await toApiError(response);
      this.#assertCurrent(lifetime);
      throw error;
    }
    if (response.status === 204) return undefined as T;
    const contentType = response.headers.get('content-type') ?? '';
    const result = contentType.includes('application/json')
      ? await response.json()
      : await response.text();
    this.#assertCurrent(lifetime);
    return result as T;
  }

  /** Restore, REST retries and console reauthentication share one rotation.
   * Other tabs serialize use of the cookie and mint their own in-memory tokens. */
  refreshSession(): Promise<AuthResponse> {
    if (this.#refreshInFlight) return this.#refreshInFlight;
    const lifetime = this.sessionSignal;
    const pending = withCookieLock(async (signal) => {
      this.#assertCurrent(lifetime);
      if (this.#marker?.startsWith('out.')) throw new DOMException('Signed out', 'AbortError');
      let result: AuthResponse;
      try {
        result = await this.post<AuthResponse>('/auth/refresh', undefined, {
          signal,
          skipAuthRetry: true,
        });
      } catch (error) {
        this.#assertCurrent(lifetime);
        if (error instanceof ApiError && (error.status === 401 || error.status === 403)) {
          // A rejected family is shared. An anonymous cold start has no
          // identity to revoke. Do not invalidate a newer login or log out
          // another account on a successful but mismatched refresh below.
          if (this.#identity || this.#marker?.startsWith('in.'))
            this.#marker = markSession('expired');
          this.setAccessToken(null);
        }
        throw error;
      }
      this.#assertCurrent(lifetime);
      if (
        !result.user?.id ||
        !result.accessToken ||
        (this.#identity && result.user.id !== this.#identity)
      ) {
        this.setAccessToken(null);
        throw new ApiError({
          status: 401,
          code: 'unauthenticated',
          message: 'Your account changed. Sign in again.',
        });
      }
      this.setAccessToken(result.accessToken, result.user);
      return result;
    }).finally(() => {
      if (this.#refreshInFlight === pending) this.#refreshInFlight = null;
    });
    this.#refreshInFlight = pending;
    return pending;
  }

  async ensureFreshToken(previous = this.accessToken): Promise<string | null> {
    if (!this.accessToken || this.accessToken !== previous) return this.accessToken;
    try {
      const lifetime = this.sessionSignal;
      await this.refreshSession();
      this.#assertCurrent(lifetime);
      return this.accessToken;
    } catch {
      return null;
    }
  }

  get<T>(path: string, options?: RequestOptions) {
    return this.request<T>('GET', path, options);
  }
  post<T>(path: string, body?: unknown, options?: RequestOptions) {
    return this.request<T>('POST', path, { ...options, body });
  }
  patch<T>(path: string, body?: unknown, options?: RequestOptions) {
    return this.request<T>('PATCH', path, { ...options, body });
  }
  put<T>(path: string, body?: unknown, options?: RequestOptions) {
    return this.request<T>('PUT', path, { ...options, body });
  }
  delete<T>(path: string, options?: RequestOptions) {
    return this.request<T>('DELETE', path, options);
  }

  /** Absolute URL for links the browser fetches directly (downloads, exports). */
  url(path: string, query?: RequestOptions['query']): string {
    return buildUrl(path, query);
  }

  /**
   * Server-sent events, used for streaming AI replies. `EventSource` cannot send an
   * Authorization header, so this reads the fetch body stream directly instead.
   */
  async *stream(
    path: string,
    body: unknown,
    options: { signal?: AbortSignal } = {},
  ): AsyncGenerator<string> {
    const lifetime = this.sessionSignal;
    this.#assertCurrent(lifetime);
    const headers = new Headers({
      'content-type': 'application/json',
      accept: 'text/event-stream',
    });
    if (this.#accessToken) headers.set('authorization', `Bearer ${this.#accessToken}`);

    let response: Response;
    try {
      response = await fetch(buildUrl(path), {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        credentials: 'include',
        signal: options.signal ? AbortSignal.any([lifetime, options.signal]) : lifetime,
      });
    } catch (cause) {
      if (cause instanceof DOMException && cause.name === 'AbortError') return;
      throw new NetworkError(cause);
    }

    if (!response.ok) throw await toApiError(response);
    if (!response.body) return;

    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    let buffer = '';
    try {
      for (;;) {
        const { done, value } = await reader.read();
        this.#assertCurrent(lifetime);
        if (done) break;
        buffer += value;

        // SSE events are separated by a blank line; a chunk can split one in half.
        let boundary = buffer.indexOf('\n\n');
        while (boundary !== -1) {
          const rawEvent = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          const data = rawEvent
            .split('\n')
            .filter((line) => line.startsWith('data:'))
            .map((line) => line.slice(5).trimStart())
            .join('\n');
          if (data && data !== '[DONE]') yield data;
          boundary = buffer.indexOf('\n\n');
        }
      }
    } finally {
      await reader.cancel().catch(() => undefined);
    }
  }
}

function buildUrl(path: string, query?: RequestOptions['query']): string {
  const base = path.startsWith('/api') ? path : `${API_PREFIX}${path}`;
  if (!query) return base;

  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined && value !== null && value !== '') params.set(key, String(value));
  }
  const serialised = params.toString();
  return serialised ? `${base}?${serialised}` : base;
}

async function toApiError(response: Response): Promise<ApiError> {
  const requestId = response.headers.get('x-request-id') ?? undefined;

  let parsed: unknown;
  try {
    parsed = await response.json();
  } catch {
    parsed = null;
  }

  if (isApiErrorBody(parsed)) {
    return new ApiError({
      code: parsed.error.code,
      message: parsed.error.message,
      retryable: parsed.error.retryable,
      status: response.status,
      ...(parsed.error.details ? { details: parsed.error.details } : {}),
      ...((parsed.error.requestId ?? requestId)
        ? { requestId: parsed.error.requestId ?? requestId }
        : {}),
    });
  }

  // A non-envelope error means something in front of the API answered — a proxy, a
  // gateway, a 502 HTML page. Fall back to a code inferred from the status.
  const code = statusToCode(response.status);
  return new ApiError({
    code,
    message: ERROR_MESSAGES[code],
    status: response.status,
    ...(requestId ? { requestId } : {}),
  });
}

function statusToCode(status: number): ErrorCode {
  switch (status) {
    case 400:
      return 'bad_request';
    case 401:
      return 'unauthenticated';
    case 403:
      return 'forbidden';
    case 404:
      return 'not_found';
    case 409:
      return 'conflict';
    case 413:
      return 'payload_too_large';
    case 422:
      return 'validation_failed';
    case 429:
      return 'rate_limited';
    case 503:
      return 'service_unavailable';
    default:
      return status >= 500 ? 'internal_error' : 'bad_request';
  }
}

/** Human-facing copy for any thrown value, so no screen has to hand-roll this. */
export function errorMessage(error: unknown): string {
  if (error instanceof ApiError) return error.message || ERROR_MESSAGES[error.code];
  if (error instanceof NetworkError) return error.message;
  if (error instanceof Error && error.message) return error.message;
  return ERROR_MESSAGES.internal_error;
}

export const api = new ApiClient();
