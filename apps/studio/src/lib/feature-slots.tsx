import { useMemo, useSyncExternalStore, type ComponentType } from 'react';
import { queryOptions, useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import enFeatures from '@/locales/en/features.json';
import viFeatures from '@/locales/vi/features.json';
import { getActiveSite, getApiClient, getSessionGeneration, hasActiveToken, subscribeActiveSite } from './api';
import { cn } from './cn';

/**
 * Optional Studio slots for features a deployment adds on top of the CMS.
 *
 * The CMS reports which additional features exist for the current site
 * (`GET /api/v1/system/features`). A build that ships such a module registers
 * its UI for a named slot with `registerFeatureSlot()`, before the app renders;
 * the slot shows it only while the site lists the feature.
 *
 * Nothing built into Studio is rendered through a slot or reads the feature
 * list: built-in UI is never gated. The stock build registers no slot, so:
 *
 *  - no request is made — the list is only fetched once something is registered;
 *  - every outlet renders `null` — not a wrapper, not a heading, no spacing.
 *
 * A list that cannot be loaded is treated as empty: the optional UI stays
 * hidden and nothing else changes.
 */

/** Where an optional surface can appear. */
export type FeatureSlotName =
  /** Desktop sidebar, below the module list. */
  | 'nav.sidebar'
  /** Mobile "More" sheet, below the module grid. */
  | 'nav.more';

export interface FeatureSlotProps {
  slot: FeatureSlotName;
  /** Studio base path, for links (`''` when Studio is served at the root). */
  adminBase: string;
  /** Sidebar only: whether labels are shown next to icons. */
  expanded?: boolean;
  /** "More" sheet only: closes the sheet, for use after navigating. */
  close?: () => void;
}

export interface FeatureSlotContribution {
  /** Unique per contribution; registering the same id again replaces it. */
  id: string;
  /** Feature name as the discovery endpoint lists it. */
  feature: string;
  slot: FeatureSlotName;
  component: ComponentType<FeatureSlotProps>;
}

// ─── Registry ─────────────────────────────────────────────────────────────────

let contributions: readonly FeatureSlotContribution[] = [];
const listeners = new Set<() => void>();

function publish(next: readonly FeatureSlotContribution[]): void {
  contributions = next;
  for (const listener of listeners) listener();
}

/** Register optional UI for a slot. Returns a function that removes it again. */
export function registerFeatureSlot(contribution: FeatureSlotContribution): () => void {
  publish([...contributions.filter((existing) => existing.id !== contribution.id), contribution]);
  return () => publish(contributions.filter((existing) => existing.id !== contribution.id));
}

/** Test hook: forget every registration. */
export function resetFeatureSlotsForTests(): void {
  publish([]);
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

const getContributions = () => contributions;

// ─── Feature list ─────────────────────────────────────────────────────────────

/**
 * Prefix of the feature-list query key. The full key adds the site and the
 * session generation, so switching site without a reload, or signing in as
 * someone else in the same tab, never shows the previous list (#1107 review).
 */
export const FEATURES_QUERY_KEY = ['system-features'] as const;

const NONE: ReadonlySet<string> = new Set();

/** The additional features of `site`. Through the API client, so it carries the bearer. */
export function featuresQueryOptions(site: string = getActiveSite(), session: number = getSessionGeneration()) {
  return queryOptions({
    queryKey: [...FEATURES_QUERY_KEY, site, session] as const,
    queryFn: async (): Promise<string[]> => {
      const res = await getApiClient().rawRequest<{ features?: unknown }>('/api/v1/system/features');
      const features = res.data?.features;
      return Array.isArray(features) ? features.filter((name): name is string => typeof name === 'string') : [];
    },
    staleTime: 5 * 60_000,
  });
}

/**
 * Names of the additional features of the active site. Empty — and no request
 * is made — until something registered a slot; empty while loading and when
 * the list could not be loaded.
 */
export function useEnabledFeatures(): ReadonlySet<string> {
  const registered = useSyncExternalStore(subscribe, getContributions, getContributions);
  const site = useSyncExternalStore(subscribeActiveSite, getActiveSite, getActiveSite);
  const query = useQuery({
    ...featuresQueryOptions(site, getSessionGeneration()),
    enabled: registered.length > 0 && hasActiveToken(),
  });
  return useMemo(() => (query.data && query.data.length > 0 ? new Set(query.data) : NONE), [query.data]);
}

// ─── Slot chrome copy ─────────────────────────────────────────────────────────

const FEATURES_NS = 'features';
const BUNDLES = { en: enFeatures, vi: viFeatures } as const;

/** The slot's group label. Bundled (en + vi): the `ui` namespace comes from the CMS and may be empty. */
function useSlotLabel(slot: FeatureSlotName): string {
  const { t, i18n } = useTranslation();
  if (i18n?.isInitialized) {
    for (const [lang, bundle] of Object.entries(BUNDLES)) {
      if (!i18n.hasResourceBundle(lang, FEATURES_NS)) i18n.addResourceBundle(lang, FEATURES_NS, bundle, true, false);
    }
    // `.` is part of the slot name, not a path separator.
    const key = `slot.${slot}`;
    const translated = t(key, { ns: FEATURES_NS, keySeparator: false, nsSeparator: false, defaultValue: '' }) as string;
    if (translated) return translated;
    const language = (i18n.resolvedLanguage ?? i18n.language ?? 'en').split('-')[0] as keyof typeof BUNDLES;
    return (BUNDLES[language] ?? BUNDLES.en).slot[slot];
  }
  return BUNDLES.en.slot[slot];
}

// ─── Outlet ───────────────────────────────────────────────────────────────────

/**
 * Renders the registered UI of every listed feature for one slot, inside a
 * labelled group. Renders `null` when there is none.
 */
export function FeatureSlot({ name, adminBase, expanded, close }: Omit<FeatureSlotProps, 'slot'> & { name: FeatureSlotName }) {
  const registered = useSyncExternalStore(subscribe, getContributions, getContributions);
  const enabled = useEnabledFeatures();
  const shown = registered.filter((entry) => entry.slot === name && enabled.has(entry.feature));
  if (shown.length === 0) return null;
  return <FeatureSlotGroup name={name} shown={shown} adminBase={adminBase} expanded={expanded} close={close} />;
}

function FeatureSlotGroup({
  name,
  shown,
  adminBase,
  expanded,
  close,
}: Omit<FeatureSlotProps, 'slot'> & { name: FeatureSlotName; shown: readonly FeatureSlotContribution[] }) {
  const label = useSlotLabel(name);
  const sidebar = name === 'nav.sidebar';
  return (
    <div
      role="group"
      aria-label={label}
      data-feature-slot={name}
      className={cn('border-t', sidebar ? 'mt-2 flex flex-col gap-2 pt-2' : 'mt-3 pt-3', sidebar && !expanded && 'items-center')}
    >
      {(!sidebar || expanded) && (
        <p className="px-2 text-[11px] font-medium uppercase tracking-wide text-muted-foreground">{label}</p>
      )}
      <div className={sidebar ? 'contents' : 'mt-2 grid grid-cols-3 gap-2'}>
        {shown.map(({ id, component: Component }) => (
          <Component key={id} slot={name} adminBase={adminBase} expanded={expanded} close={close} />
        ))}
      </div>
    </div>
  );
}
