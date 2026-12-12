import type { i18n as I18n } from 'i18next';
import { useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import enBundle from '@/locales/en/mission-control.json';
import viBundle from '@/locales/vi/mission-control.json';

/**
 * Mission Control strings bundled for every shipped locale under the
 * `missionControl` namespace (`locales/{en,vi}/mission-control.json`).
 * Registered on first use, like `releaseFlags`, so they stay in the lazy chunk;
 * without an initialised i18next instance (component tests) the English bundle
 * is used, so raw keys never reach the screen.
 */
export const MISSION_CONTROL_NS = 'missionControl';

const BUNDLES = { en: enBundle, vi: viBundle } as const;

/** Adds the bundled namespace for every shipped locale. Idempotent. */
export function registerMissionControlBundles(i18n: I18n): void {
  for (const [lang, bundle] of Object.entries(BUNDLES)) {
    if (!i18n.hasResourceBundle(lang, MISSION_CONTROL_NS)) {
      i18n.addResourceBundle(lang, MISSION_CONTROL_NS, bundle, true, false);
    }
  }
}

function lookup(path: string): string | undefined {
  let node: unknown = enBundle;
  for (const part of path.split('.')) {
    if (!node || typeof node !== 'object') return undefined;
    node = (node as Record<string, unknown>)[part];
  }
  return typeof node === 'string' ? node : undefined;
}

export type MissionControlT = (key: string) => string;

export function useMissionControlT(): MissionControlT {
  const { i18n: instance } = useTranslation();
  if (instance?.isInitialized) registerMissionControlBundles(instance);
  const { t, i18n } = useTranslation(MISSION_CONTROL_NS);
  return useCallback(
    (key: string) =>
      i18n?.isInitialized && i18n.exists(key, { ns: MISSION_CONTROL_NS })
        ? (t(key, { ns: MISSION_CONTROL_NS }) as string)
        : (lookup(key) ?? key),
    [t, i18n],
  );
}
