import {
  QueryClientProvider,
  useQuery,
  useQueryClient,
  type UseQueryResult,
} from '@tanstack/react-query';
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { roleAtLeast, type AuthResponse, type SessionUser, type UserRole } from '@platter/shared';
import { ApiError, NetworkError, api } from '@/lib/api-client.js';
import { createQueryClient, queryKeys } from '@/lib/query.js';
import { observeSession } from './browser-session.js';
import { backoffDelay } from '@/lib/utils.js';

/**
 * Session state for the whole client.
 *
 * The access token lives in memory only (see `api-client.ts`), which means a reload starts
 * with no credential at all. So the provider's first job is a silent refresh against the
 * httpOnly cookie: until that settles the app is in `loading`, and route guards must show a
 * splash rather than bouncing to the login screen — a redirect there would throw away the
 * user's deep link every single reload.
 */

export type AuthStatus = 'loading' | 'authenticated' | 'anonymous';

export interface LoginCredentials {
  email: string;
  password: string;
  /** Only sent once the API has asked for it. */
  totp?: string;
  /** One-use recovery credential instead of an authenticator code. */
  recoveryCode?: string;
  rememberMe?: boolean;
}

export interface RegisterInput {
  email: string;
  username: string;
  displayName: string;
  password: string;
}

export interface AuthContextValue {
  user: SessionUser | null;
  status: AuthStatus;
  isAdmin: boolean;
  isOwner: boolean;
  /** `true` once the silent refresh has settled, whichever way it went. */
  isSettled: boolean;
  hasRole: (minimum: UserRole) => boolean;
  login: (credentials: LoginCredentials) => Promise<SessionUser>;
  /** Creates an account. The very first account on an install is always the owner. */
  register: (input: RegisterInput) => Promise<SessionUser>;
  logout: () => Promise<void>;
  /** Replaces the cached session user after a profile edit, without a round trip. */
  setUser: (user: SessionUser) => void;
}

const AuthContext = createContext<AuthContextValue | null>(null);

/** How many times a *retryable* refresh failure is given another go before giving up. */
const RESTORE_ATTEMPTS = 3;

/**
 * Longest we will sit on the splash waiting out a rate limit.
 *
 * The auth limiter's window is a whole minute, so honouring a `Retry-After` in full would
 * mean a blank screen for up to sixty seconds. Past this the app gives up and shows the
 * sign-in screen, which at least offers a way forward.
 */
const RESTORE_MAX_WAIT_MS = 4_000;

/**
 * The silent refresh that turns an httpOnly cookie back into a session.
 *
 * The distinction that matters: a **rejected** refresh (401/403 — no cookie, expired,
 * or replayed) means the browser needs to sign in. A burst of tab restores
 * on one network can reach the per-address renewal limit. Keep the current
 * page through a brief 429, a dropped connection or a 502 while the API
 * restarts.
 *
 * Those get a short backoff and another go. Only a real rejection, or exhausting the
 * attempts, resolves to anonymous.
 */
async function restoreSession(): Promise<AuthResponse | null> {
  const lifetime = api.sessionSignal;
  for (let attempt = 0; attempt < RESTORE_ATTEMPTS; attempt += 1) {
    try {
      if (lifetime.aborted) return null;
      return await api.refreshSession();
    } catch (error) {
      const worthRetrying =
        error instanceof NetworkError || (error instanceof ApiError && error.autoRetryable);
      if (!worthRetrying || attempt === RESTORE_ATTEMPTS - 1) return null;

      const wait = Math.min(backoffDelay(attempt), RESTORE_MAX_WAIT_MS);
      await new Promise((resolve) => setTimeout(resolve, wait));
    }
  }
  return null;
}

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const queryClient = useQueryClient();
  const [user, setUserState] = useState<SessionUser | null>(null);
  const [status, setStatus] = useState<AuthStatus>('loading');

  /*
   * Refresh tokens rotate, so firing two refreshes concurrently spends the cookie twice and
   * logs the user straight back out. StrictMode runs mount/cleanup/mount, so the request is
   * memoised in a ref and *subscribed to* on each run rather than started again — a plain
   * "already ran" guard would leave the second mount with nothing to resolve against, and
   * the app would sit on the splash forever.
   */
  const bootstrap = useRef<Promise<AuthResponse | null> | null>(null);

  useEffect(() => {
    let active = true;
    const stop = api.onTokenChange((token, current) => {
      if (!token) {
        queryClient.clear();
        setUserState(null);
        setStatus('anonymous');
      } else if (current) {
        setUserState(current);
        setStatus('authenticated');
      }
    });
    const unobserve = observeSession(() => api.checkSession());
    bootstrap.current ??= restoreSession();
    void bootstrap.current.then((session) => {
      // A completed refresh already notified subscribers. Never apply a
      // delayed bootstrap response on top of a logout or a later sign-in.
      if (active && !session && !api.accessToken) setStatus('anonymous');
    });
    return () => {
      active = false;
      stop();
      unobserve();
    };
  }, [queryClient]);

  const login = useCallback(
    ({ email, password, recoveryCode, totp, rememberMe = false }: LoginCredentials) =>
      recoveryCode !== undefined
        ? api.signIn('/auth/totp/recover', { email, password, recoveryCode })
        : api.signIn('/auth/login', { email, password, rememberMe, ...(totp ? { totp } : {}) }),
    [],
  );
  const register = useCallback((input: RegisterInput) => api.signIn('/auth/register', input), []);
  const logout = useCallback(() => api.signOut(), []);
  const setUser = useCallback(
    (next: SessionUser) => setUserState((previous) => (previous?.id === next.id ? next : previous)),
    [],
  );

  const value = useMemo<AuthContextValue>(
    () => ({
      user,
      status,
      isAdmin: user ? roleAtLeast(user.role, 'admin') : false,
      isOwner: user ? user.role === 'owner' : false,
      isSettled: status !== 'loading',
      hasRole: (minimum: UserRole) => (user ? roleAtLeast(user.role, minimum) : false),
      login,
      register,
      logout,
      setUser,
    }),
    [user, status, login, register, logout, setUser],
  );

  return (
    <AuthContext.Provider value={value}>
      {user ? <AccountCache key={user.id + '/' + user.role}>{children}</AccountCache> : children}
    </AuthContext.Provider>
  );
}

// Clearing a cache alone cannot prevent a late mutation callback from
// restoring optimistic data into the next account's query client.
function AccountCache({ children }: { children: React.ReactNode }) {
  const [client] = useState(createQueryClient);
  useEffect(() => () => client.clear(), [client]);
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

export function useAuth(): AuthContextValue {
  const context = useContext(AuthContext);
  if (!context) throw new Error('useAuth must be used inside <AuthProvider>');
  return context;
}

/**
 * `GET /system/info`. Unauthenticated on purpose: the login screen needs `needsSetup`
 * before anyone has signed in. Shape mirrors the API route — it is not in `@platter/shared`
 * because nothing but this client consumes it.
 */
export interface SystemInfo {
  version: string;
  uptimeSeconds: number;
  needsSetup: boolean;
  counts: { users: number; servers: number; nodes: number };
  features: { metrics: boolean; registrationEnabled: boolean };
  /** Mod registries this installation can search now. Modrinth needs no key. */
  modSources: Array<'modrinth' | 'curseforge'>;
}

export function useSystemInfo(): UseQueryResult<SystemInfo> {
  return useQuery({
    // A self-hosted panel may be reachable on the LAN without Internet access.
    networkMode: 'always',
    queryKey: queryKeys.system.info(),
    queryFn: () => api.get<SystemInfo>('/system/info'),
    // Whether an install needs setup changes exactly once, ever.
    staleTime: 5 * 60_000,
  });
}
