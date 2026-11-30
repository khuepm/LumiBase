import { useCallback } from 'react';
import type { i18n as I18n } from 'i18next';
import { useTranslation } from 'react-i18next';
import enConnect from '@/locales/en/connect.json';
import viConnect from '@/locales/vi/connect.json';

/**
 * Copy for Settings → Developer → Connect your app.
 *
 * Same approach as the draft review panel (`draft-review-i18n.ts`): the CMS's
 * `ui` namespace starts empty on a fresh instance, so this page ships its own
 * strings as the bundled `connect` namespace in `locales/{en,vi}/connect.json`,
 * registered by `initI18n`. Without a ready i18next instance (component tests)
 * the English bundle is used directly, so the page never renders raw keys.
 */

export const CONNECT_NS = 'connect';

const BUNDLES = { en: enConnect, vi: viConnect } as const;

/** Adds the bundled `connect` namespace for every shipped locale. Idempotent. */
export function registerConnectBundles(i18n: I18n): void {
  for (const [lang, bundle] of Object.entries(BUNDLES)) {
    if (!i18n.hasResourceBundle(lang, CONNECT_NS)) i18n.addResourceBundle(lang, CONNECT_NS, bundle, true, false);
  }
}

type Vars = Record<string, string | number>;
export type ConnectKey = keyof typeof enConnect.connectApp;
export type ConnectT = (key: ConnectKey, vars?: Vars) => string;

function interpolate(template: string, vars: Vars = {}): string {
  return template.replace(/\{\{\s*(\w+)\s*\}\}/g, (match, name: string) =>
    Object.hasOwn(vars, name) ? String(vars[name]) : match,
  );
}

/** `t('title')` → the `connect:connectApp.title` string in the active language. */
export function useConnectT(): ConnectT {
  const { t, i18n } = useTranslation(CONNECT_NS);
  return useCallback(
    (key: ConnectKey, vars?: Vars) => {
      const full = `connectApp.${key}`;
      if (i18n?.isInitialized && i18n.exists(full, { ns: CONNECT_NS })) {
        return t(full, { ...vars, ns: CONNECT_NS }) as string;
      }
      return interpolate(enConnect.connectApp[key], vars);
    },
    [t, i18n],
  );
}
