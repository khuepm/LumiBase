import { useQuery } from '@tanstack/react-query';
import type { LanguageRegistryResource, SiteLanguageResource } from '@lumibase/sdk';
import { getApiClient } from '@/lib/api';

/** Query key of the site language registry. Invalidate it after any registry write. */
export const SITE_LANGUAGES_QUERY_KEY = ['languages'] as const;

export interface SiteLanguagesState {
  /** The registry as the server returned it; `null` until loaded or when the read failed. */
  registry: LanguageRegistryResource | null;
  /** Every registered language, in registry order (disabled ones included: editors can write them). */
  languages: SiteLanguageResource[];
  /** Codes of {@link languages}. Empty until the registry has been read. */
  locales: string[];
  /** The site's default language, or `null` until loaded. */
  defaultLanguage: string | null;
  isLoaded: boolean;
  isError: boolean;
}

/**
 * The site's language registry (`GET /api/v1/languages`, epic #1164).
 *
 * This is the only place Studio learns which languages a site has. There is no
 * built-in list to fall back to: until the registry is read `locales` is empty
 * and `isLoaded` is false, and a failed read stays empty with `isError` set, so
 * callers never act on languages the site does not have.
 */
export function useSiteLanguages(): SiteLanguagesState {
  const query = useQuery({
    queryKey: SITE_LANGUAGES_QUERY_KEY,
    queryFn: async () => (await getApiClient().languages.get()).data,
    staleTime: 60_000,
  });
  const registry = query.data ?? null;
  const languages = registry?.languages ?? [];
  return {
    registry,
    languages,
    locales: languages.map((language) => language.code),
    defaultLanguage: registry?.defaultLanguage ?? null,
    isLoaded: !query.isPending,
    isError: query.isError,
  };
}

/** Registered language codes plus whether the registry has been read yet. */
export function useSiteLocalesState(): {
  locales: string[];
  isLoaded: boolean;
  defaultLanguage: string | null;
  languages: SiteLanguageResource[];
} {
  const { locales, isLoaded, defaultLanguage, languages } = useSiteLanguages();
  return { locales, isLoaded, defaultLanguage, languages };
}

/** Registered language codes for the current site (see {@link useSiteLanguages}). */
export function useSiteLocales(): string[] {
  return useSiteLanguages().locales;
}
