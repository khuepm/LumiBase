import type { i18n as I18n } from 'i18next';
import { useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import enBundle from '@/locales/en/captcha.json';
import viBundle from '@/locales/vi/captcha.json';

/**
 * Strings of Settings → Bot protection (#1261), bundled for every shipped
 * locale under the `captcha` namespace (`locales/{en,vi}/captcha.json`).
 * Without an initialised i18next instance (component tests) the English
 * bundle is used, so the page never renders raw keys.
 *
 * The bundles are registered by `useCaptchaT` on first use rather than at
 * i18n start-up, so they ship in the page's lazy chunk and stay out of the
 * initial Studio bundle (budget: `apps/studio/bundle-budget.json`).
 */

export const CAPTCHA_NS = 'captcha';

const BUNDLES = { en: enBundle, vi: viBundle } as const;

/** Adds the bundled namespace for every shipped locale. Idempotent. */
export function registerCaptchaBundles(i18n: I18n): void {
  for (const [lang, bundle] of Object.entries(BUNDLES)) {
    if (!i18n.hasResourceBundle(lang, CAPTCHA_NS)) {
      i18n.addResourceBundle(lang, CAPTCHA_NS, bundle, true, false);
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

export type CaptchaT = (key: string, vars?: Vars) => string;

export function useCaptchaT(): CaptchaT {
  const { i18n: instance } = useTranslation();
  if (instance?.isInitialized) registerCaptchaBundles(instance);
  const { t, i18n } = useTranslation(CAPTCHA_NS);
  return useCallback(
    (key: string, vars?: Vars) => {
      if (i18n?.isInitialized && i18n.exists(key, { ns: CAPTCHA_NS })) {
        return t(key, { ...vars, ns: CAPTCHA_NS }) as string;
      }
      return interpolate(lookup(key) ?? key, vars);
    },
    [t, i18n],
  );
}
