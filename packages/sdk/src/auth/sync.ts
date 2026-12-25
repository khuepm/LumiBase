/**
 * Cross-tab plumbing: a message bus (BroadcastChannel, with a `storage`-event
 * fallback) and an exclusive lock (Web Locks, with an in-process fallback).
 */

export type SyncMessage =
  | { type: "session"; from: string; event: "SIGNED_IN" | "TOKEN_REFRESHED" | "USER_UPDATED"; value: string }
  | { type: "signed_out"; from: string };

export interface SyncChannel {
  post(message: SyncMessage): void;
  close(): void;
}

export interface BroadcastChannelLike {
  postMessage(message: unknown): void;
  close(): void;
  addEventListener(type: "message", listener: (event: { data: unknown }) => void): void;
}

export type BroadcastChannelCtor = new (name: string) => BroadcastChannelLike;

function isSyncMessage(value: unknown): value is SyncMessage {
  if (!value || typeof value !== "object") return false;
  const msg = value as { type?: unknown; from?: unknown };
  return (msg.type === "session" || msg.type === "signed_out") && typeof msg.from === "string";
}

/**
 * Open the channel `name`. Messages a client posts are not delivered back to
 * it. Returns `null` when neither BroadcastChannel nor `storage` events exist
 * (servers): there is nobody to sync with.
 *
 * Fallback: without BroadcastChannel, other tabs learn about changes from the
 * `storage` event that `localStorage` fires on every write — `onStorage`
 * receives the new raw value of `storageKey` (`null` = removed).
 */
export function openSyncChannel(
  name: string,
  handlers: {
    onMessage: (message: SyncMessage) => void;
    storageKey: string;
    onStorage: (value: string | null) => void;
  },
  options: { broadcastChannel?: BroadcastChannelCtor | false } = {},
): SyncChannel | null {
  const Ctor =
    options.broadcastChannel === false
      ? undefined
      : (options.broadcastChannel ?? (globalThis as { BroadcastChannel?: BroadcastChannelCtor }).BroadcastChannel);
  if (Ctor) {
    try {
      const channel = new Ctor(name);
      channel.addEventListener("message", (event) => {
        if (isSyncMessage(event.data)) handlers.onMessage(event.data);
      });
      return {
        post: (message) => {
          try {
            channel.postMessage(message);
          } catch {
            /* closed channel */
          }
        },
        close: () => channel.close(),
      };
    } catch {
      /* fall through to storage events */
    }
  }

  const target = globalThis as {
    addEventListener?: (type: string, listener: (event: { key?: string | null; newValue?: string | null }) => void) => void;
    removeEventListener?: (type: string, listener: (event: { key?: string | null; newValue?: string | null }) => void) => void;
  };
  if (typeof target.addEventListener !== "function" || typeof (globalThis as { window?: unknown }).window === "undefined") return null;
  const listener = (event: { key?: string | null; newValue?: string | null }) => {
    if (event.key === handlers.storageKey) handlers.onStorage(event.newValue ?? null);
  };
  target.addEventListener("storage", listener);
  return {
    // The write to localStorage itself is the message.
    post: () => {},
    close: () => target.removeEventListener?.("storage", listener),
  };
}

export type LockFn = <T>(name: string, fn: () => Promise<T>) => Promise<T>;

const localLocks = new Map<string, Promise<unknown>>();

/** In-process exclusive lock, FIFO per name. */
export const inProcessLock: LockFn = async (name, fn) => {
  const previous = localLocks.get(name) ?? Promise.resolve();
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = previous.then(() => held);
  localLocks.set(name, tail);
  try {
    await previous;
    return await fn();
  } finally {
    release();
    if (localLocks.get(name) === tail) localLocks.delete(name);
  }
};

interface LockManagerLike {
  request<T>(name: string, options: { mode: "exclusive" }, fn: () => Promise<T>): Promise<T>;
}

/**
 * Web Locks (`navigator.locks`) when present — exclusive across every tab of
 * the origin — else {@link inProcessLock}.
 */
export const defaultLock: LockFn = (name, fn) => {
  const locks = (globalThis as { navigator?: { locks?: LockManagerLike } }).navigator?.locks;
  if (locks && typeof locks.request === "function") return locks.request(name, { mode: "exclusive" }, fn);
  return inProcessLock(name, fn);
};
