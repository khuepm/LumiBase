import { useCallback } from 'react';
import type { i18n as I18n } from 'i18next';
import { useTranslation } from 'react-i18next';
import enShell from '@/locales/en/shell.json';
import viShell from '@/locales/vi/shell.json';

/**
 * Copy for the desktop/mobile shell onboarding and server switcher.
 *
 * It renders before any server is chosen, so the CMS-fetched `ui` namespace
 * can never be there; the strings ship with the bundle as the `shell`
 * namespace (`locales/{en,vi}/shell.json`). Only shell screens import this
 * module, and they are lazy chunks, so the bundles register on first use
 * instead of weighing on every browser's boot chunk. Without
 * an initialised i18next instance (component tests) the English bundle is
 * used directly, so raw keys never reach the screen.
 */
export const SHELL_NS = 'shell';

const BUNDLES = { en: enShell, vi: viShell } as const;

export function registerShellBundles(i18n: I18n): void {
  for (const [lang, bundle] of Object.entries(BUNDLES)) {
    if (!i18n.hasResourceBundle(lang, SHELL_NS)) i18n.addResourceBundle(lang, SHELL_NS, bundle, true, false);
  }
}

type Vars = Record<string, string | number>;

function lookup(path: string): string | undefined {
  let node: unknown = enShell;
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

export type ShellT = (key: string, vars?: Vars) => string;

/** `t('onboarding.server.title')` → the `shell:` string in the active language. */
export function useShellT(): ShellT {
  const { t, i18n } = useTranslation(SHELL_NS);
  if (i18n?.isInitialized && typeof i18n.hasResourceBundle === 'function') registerShellBundles(i18n);
  return useCallback(
    (key: string, vars?: Vars) => {
      if (i18n?.isInitialized && i18n.exists(key, { ns: SHELL_NS })) {
        return t(key, { ...vars, ns: SHELL_NS }) as string;
      }
      return interpolate(lookup(key) ?? key, vars);
    },
    [t, i18n],
  );
}
