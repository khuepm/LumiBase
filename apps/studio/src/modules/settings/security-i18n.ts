import type { i18n as I18n } from 'i18next';
import { useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import enBundle from '@/locales/en/security.json';
import viBundle from '@/locales/vi/security.json';

/**
 * Strings of the two-factor setup on Settings → Security (#1191), bundled for
 * every shipped locale (`locales/{en,vi}/security.json`). Registered on first
 * use, like `release-flags-i18n.ts`, so they stay in the page's lazy chunk.
 * Without an initialised i18next instance (component tests) the English
 * bundle is used, so the page never renders raw keys.
 */

export const SECURITY_NS = 'security';

const BUNDLES = { en: enBundle, vi: viBundle } as const;

/** Adds the bundled namespace for every shipped locale. Idempotent. */
export function registerSecurityBundles(i18n: I18n): void {
  for (const [lang, bundle] of Object.entries(BUNDLES)) {
    if (!i18n.hasResourceBundle(lang, SECURITY_NS)) {
      i18n.addResourceBundle(lang, SECURITY_NS, bundle, true, false);
    }
  }
}

function english(path: string): string | undefined {
  let node: unknown = enBundle;
  for (const part of path.split('.')) {
    if (!node || typeof node !== 'object') return undefined;
    node = (node as Record<string, unknown>)[part];
  }
  return typeof node === 'string' ? node : undefined;
}

export type SecurityT = (key: string) => string;

export function useSecurityT(): SecurityT {
  const { i18n: instance } = useTranslation();
  if (instance?.isInitialized) registerSecurityBundles(instance);
  const { t, i18n } = useTranslation(SECURITY_NS);
  return useCallback(
    (key: string) =>
      i18n?.isInitialized && i18n.exists(key, { ns: SECURITY_NS })
        ? (t(key, { ns: SECURITY_NS }) as string)
        : english(key) ?? key,
    [t, i18n],
  );
}
