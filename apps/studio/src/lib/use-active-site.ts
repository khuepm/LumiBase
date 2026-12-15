import { useSyncExternalStore } from 'react';
import { ACTIVE_SITE_EVENT, getActiveSite } from './api';

function subscribe(onChange: () => void): () => void {
  // This tab switching site, and another tab doing it: requests always carry
  // the site in localStorage, so a page that keeps rendering the old one would
  // show — or submit — one site's data under another.
  window.addEventListener(ACTIVE_SITE_EVENT, onChange);
  window.addEventListener('storage', onChange);
  return () => {
    window.removeEventListener(ACTIVE_SITE_EVENT, onChange);
    window.removeEventListener('storage', onChange);
  };
}

/** The active site id, re-rendering when this or another tab changes it. */
export function useActiveSite(): string {
  return useSyncExternalStore(subscribe, getActiveSite, getActiveSite);
}
