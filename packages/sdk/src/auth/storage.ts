/**
 * Where the auth client keeps the session between page loads.
 *
 * An adapter is three methods, sync or async, so it can sit on top of
 * `localStorage`, a cookie jar (see `@lumibase/sdk/next`), React Native's
 * AsyncStorage / SecureStore, or a per-request object on a server.
 */

export interface AuthStorage {
  getItem(key: string): string | null | undefined | Promise<string | null | undefined>;
  setItem(key: string, value: string): void | Promise<void>;
  removeItem(key: string): void | Promise<void>;
  /**
   * `true` when other tabs/windows of the same app read the same storage
   * (localStorage): the client then coordinates refreshes across them.
   * Leave unset for per-tab or per-request storage.
   */
  readonly shared?: boolean;
}

/**
 * In-memory storage. The default on servers and wherever `localStorage` is
 * missing. Pass one instance to several clients to let them share a session
 * (that is what the cross-tab tests do).
 */
export function memoryStorage(initial?: Record<string, string>): AuthStorage & { readonly data: Map<string, string> } {
  const data = new Map<string, string>(Object.entries(initial ?? {}));
  return {
    data,
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => {
      data.set(key, value);
    },
    removeItem: (key) => {
      data.delete(key);
    },
  };
}

interface WebStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

/**
 * `localStorage` (default) or any Web Storage object. Falls back to memory
 * when the storage is unavailable (SSR, Safari private mode, blocked cookies).
 *
 * The refresh token is readable by any script on the page that can read
 * `localStorage`; with a strict CSP and no third-party scripts that is the
 * usual SPA trade-off. A server-rendered app should prefer httpOnly cookies
 * (`@lumibase/sdk/next`).
 */
export function browserStorage(storage?: WebStorageLike): AuthStorage {
  let target: WebStorageLike | undefined = storage;
  if (!target) {
    try {
      target = (globalThis as { localStorage?: WebStorageLike }).localStorage;
      // Accessing can throw (blocked storage); a probe write catches quota-0 modes.
      if (target) {
        const probe = "__lumibase_probe__";
        target.setItem(probe, "1");
        target.removeItem(probe);
      }
    } catch {
      target = undefined;
    }
  }
  if (!target) return memoryStorage();
  const web = target;
  return {
    shared: true,
    getItem: (key) => web.getItem(key),
    setItem: (key, value) => web.setItem(key, value),
    removeItem: (key) => web.removeItem(key),
  };
}

/** The storage a client gets when none is passed. */
export function defaultStorage(): AuthStorage {
  return typeof (globalThis as { window?: unknown }).window !== "undefined" ? browserStorage() : memoryStorage();
}
