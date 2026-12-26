import i18next, { type i18n as I18n } from 'i18next';
import { useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import enBundle from '@/locales/en/data-sync.json';
import viBundle from '@/locales/vi/data-sync.json';

/**
 * Strings of Settings → Data sync (#1254), bundled for every shipped
 * locale under the `dataSync` namespace (`locales/{en,vi}/data-sync.json`).
 * Without an initialised i18next instance (component tests) the English
 * bundle is used, so the page never renders raw keys.
 *
 * The bundles are registered when this module loads rather than at i18n
 * start-up, so they ship with the lazy settings chunk and stay out of the
 * initial Studio bundle (budget: `apps/studio/bundle-budget.json`). Not during
 * render: adding a bundle re-renders every translated component, which React
 * reports as an update inside another component's render.
 */

export const DATA_SYNC_NS = 'dataSync';

const BUNDLES = { en: enBundle, vi: viBundle } as const;

/** Adds the bundled namespace for every shipped locale. Idempotent. */
export function registerDataSyncBundles(i18n: I18n): void {
  for (const [lang, bundle] of Object.entries(BUNDLES)) {
    if (!i18n.hasResourceBundle(lang, DATA_SYNC_NS)) {
      i18n.addResourceBundle(lang, DATA_SYNC_NS, bundle, true, false);
    }
  }
}

if (i18next.isInitialized) registerDataSyncBundles(i18next);

type Vars = Record<string, string | number>;

function lookup(path: string): string | undefined {
  let node: unknown = enBundle;
  for (const part of path.split('.')) {
    if (!node || typeof node !== 'object') return undefined;
    node = (node as Record<string, unknown>)[part];
  }
  return typeof node === 'string' ? node : undefined;
}

function interpolate(template: string, vars: Vars = {}): string {
  return template.replace(/\{\{\s*(\w+)\s*\}\}/g, (match, name: string) =>
    Object.hasOwn(vars, name) ? String(vars[name]) : match,
  );
}

export type DataSyncT = (key: string, vars?: Vars) => string;

export function useDataSyncT(): DataSyncT {
  const { i18n: instance } = useTranslation();
  // A no-op in the Studio; covers an instance started after this module loaded.
  if (instance?.isInitialized) registerDataSyncBundles(instance);
  const { t, i18n } = useTranslation(DATA_SYNC_NS);
  return useCallback(
    (key: string, vars?: Vars) => {
      if (i18n?.isInitialized && i18n.exists(key, { ns: DATA_SYNC_NS })) {
        return t(key, { ...vars, ns: DATA_SYNC_NS }) as string;
      }
      return interpolate(lookup(key) ?? key, vars);
    },
    [t, i18n],
  );
}
