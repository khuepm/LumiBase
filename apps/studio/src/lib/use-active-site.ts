import { useSyncExternalStore } from 'react';
import { getActiveSite, subscribeActiveSite } from './api';

/**
 * The active site id, re-rendering when this or another tab changes it.
 * Requests always carry the site in localStorage, so a page that keeps
 * rendering the old one would show — or submit — one site's data under another.
 */
export function useActiveSite(): string {
  return useSyncExternalStore(subscribeActiveSite, getActiveSite, getActiveSite);
}
