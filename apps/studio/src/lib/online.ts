import { useLayoutEffect, useSyncExternalStore } from 'react';

/**
 * The device's network state, as the webview reports it (`navigator.onLine`
 * plus the `online` / `offline` events). `true` means "has a network", not
 * "the CMS is up" — a down server still needs its own error handling.
 */

function subscribe(listener: () => void): () => void {
  if (typeof window === 'undefined') return () => undefined;
  window.addEventListener('online', listener);
  window.addEventListener('offline', listener);
  return () => {
    window.removeEventListener('online', listener);
    window.removeEventListener('offline', listener);
  };
}

export function isOnline(): boolean {
  return typeof navigator === 'undefined' || navigator.onLine !== false;
}

export function useOnline(): boolean {
  return useSyncExternalStore(subscribe, isOnline, () => true);
}

/**
 * Calls `callback` each time the device comes back online while `enabled`.
 *
 * A layout effect, so the listener is in place in the same commit that shows
 * the "offline" message: with a passive effect an `online` event arriving
 * right after that paint was missed and the screen never recovered.
 */
export function useOnReconnect(callback: () => void, enabled = true): void {
  useLayoutEffect(() => {
    if (!enabled || typeof window === 'undefined') return;
    window.addEventListener('online', callback);
    return () => window.removeEventListener('online', callback);
  }, [callback, enabled]);
}
