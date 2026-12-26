// The marker only invalidates in-memory state. It carries no account or credential.
// An explicit logout also prevents an offline browser from restoring a stale cookie.
const NAME = 'platter.session.v1';
let localOnly: string | undefined;

export function sessionMarker(): string | null {
  if (localOnly !== undefined) return localOnly;
  try {
    return localStorage.getItem(NAME);
  } catch {
    return null;
  }
}

export function markSession(state: 'in' | 'out' | 'expired'): string {
  const value = state + '.' + crypto.getRandomValues(new Uint32Array(4)).join('.');
  try {
    localStorage.setItem(NAME, value);
  } catch {
    localOnly = value;
  }
  return value;
}

export function observeSession(check: () => void): () => void {
  // Read the latest marker instead of trusting the order of queued storage
  // events. Pages restored from the back-forward cache may have missed one.
  window.addEventListener('storage', check);
  window.addEventListener('pageshow', check);
  document.addEventListener('visibilitychange', check);
  return () => {
    window.removeEventListener('storage', check);
    window.removeEventListener('pageshow', check);
    document.removeEventListener('visibilitychange', check);
  };
}

// Plain HTTP on the LAN lacks Web Locks. Use a short, atomic IndexedDB
// transaction for each claim. Never keep a database transaction open over
// the network. A tab that disappears can hold up other tabs for at most
// one lease, longer than the cookie request timeout.
const TIMEOUT = 12_000;
const LEASE = 20_000;

function openDatabase(signal: AbortSignal): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(NAME, 1);
    request.onupgradeneeded = () => request.result.createObjectStore('locks');
    const timeout = () => reject(signal.reason);
    signal.addEventListener('abort', timeout, { once: true });
    request.onsuccess = () => {
      signal.removeEventListener('abort', timeout);
      if (signal.aborted) request.result.close();
      else resolve(request.result);
    };
    request.onerror = () => {
      signal.removeEventListener('abort', timeout);
      reject(request.error);
    };
  });
}

function lease(db: IDBDatabase, owner: string, release: boolean): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction('locks', 'readwrite');
    const store = tx.objectStore('locks');
    const read = store.get('cookie');
    let acquired = false;
    read.onsuccess = () => {
      const current = read.result as { owner: string; until: number } | undefined;
      if (release) {
        if (current?.owner === owner) store.delete('cookie');
      } else if (!current || current.until <= Date.now()) {
        store.put({ owner, until: Date.now() + LEASE }, 'cookie');
        acquired = true;
      }
    };
    tx.oncomplete = () => resolve(acquired);
    tx.onabort = () => reject(tx.error);
  });
}

export async function withCookieLock<T>(work: (signal: AbortSignal) => Promise<T>): Promise<T> {
  let entered = false;
  const run = () => {
    entered = true;
    return work(AbortSignal.timeout(TIMEOUT));
  };
  try {
    return await lock(run, AbortSignal.timeout(LEASE + 2_000));
  } catch (error) {
    if (entered) throw error;
    throw new Error(
      'Cannot coordinate sign-in. Check browser storage or close other Platter tabs, then try again.',
    );
  }
}

async function lock<T>(run: () => Promise<T>, wait: AbortSignal): Promise<T> {
  if (navigator.locks) {
    return navigator.locks.request(NAME, { signal: wait }, run);
  }
  if (typeof indexedDB === 'undefined') return run();
  const db = await openDatabase(wait);
  const owner = crypto.getRandomValues(new Uint32Array(4)).join('.');
  try {
    while (!(await lease(db, owner, false))) {
      wait.throwIfAborted();
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    try {
      wait.throwIfAborted();
      return await run();
    } finally {
      await lease(db, owner, true).catch(() => undefined);
    }
  } finally {
    db.close();
  }
}
