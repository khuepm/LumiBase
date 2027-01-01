import type { i18n as I18n } from 'i18next';
import { useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import enBundle from '@/locales/en/feature-catalog.json';
import viBundle from '@/locales/vi/feature-catalog.json';

/**
 * Strings of Settings → Features (feature-lifecycle), bundled for every shipped
 * locale under the `featureCatalog` namespace (`locales/{en,vi}/feature-catalog.json`).
 * Without an initialised i18next instance (component tests) the English
 * bundle is used, so the page never renders raw keys.
 *
 * The bundles are registered by `useFeaturesT` on first use rather than at
 * i18n start-up, so they ship in the page's lazy chunk and stay out of the
 * initial Studio bundle (budget: `apps/studio/bundle-budget.json`).
 */

export const FEATURES_NS = 'featureCatalog';

const BUNDLES = { en: enBundle, vi: viBundle } as const;

/** Adds the bundled namespace for every shipped locale. Idempotent. */
export function registerFeaturesBundles(i18n: I18n): void {
  for (const [lang, bundle] of Object.entries(BUNDLES)) {
    if (!i18n.hasResourceBundle(lang, FEATURES_NS)) {
      i18n.addResourceBundle(lang, FEATURES_NS, bundle, true, false);
    }
  }
}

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

export type FeaturesT = (key: string, vars?: Vars) => string;

export function useFeaturesT(): FeaturesT {
  const { i18n: instance } = useTranslation();
  if (instance?.isInitialized) registerFeaturesBundles(instance);
  const { t, i18n } = useTranslation(FEATURES_NS);
  return useCallback(
    (key: string, vars?: Vars) => {
      if (i18n?.isInitialized && i18n.exists(key, { ns: FEATURES_NS })) {
        return t(key, { ...vars, ns: FEATURES_NS }) as string;
      }
      return interpolate(lookup(key) ?? key, vars);
    },
    [t, i18n],
  );
}
