import { useQuery } from '@tanstack/react-query';
import { useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import { getApiClient, hasActiveToken } from '@/lib/api';
import { applyDocumentLanguage, setDirectionPreference, storeDirectionPreference } from '@/lib/text-direction';
import { mePreferencesQueryOptions } from '@/lib/me-queries';
import { resolveUiLanguage, storeUiLanguage } from '@/lib/ui-language';

/**
 * Switches the Studio's i18next language to the signed-in user's preference,
 * else the site's default language, else English (backlog B112), and sets
 * `<html lang dir>` from it (RTL, #761). Renders nothing. Mounted inside the admin layout, so it runs once a session exists.
 *
 * Both reads go through `getApiClient()` (API base + bearer from the token
 * store, shell contracts C1/C2) and reuse the query keys other Studio code
 * already shares (`['site-config']`, `['me-preferences']`). The language only
 * changes once both reads have settled, so a user whose preference differs
 * from the site default does not see the UI flip twice.
 */
export function SiteLanguageSync() {
  const { i18n } = useTranslation();
  const enabled = hasActiveToken();
  const siteQuery = useQuery({
    queryKey: ['site-config'],
    queryFn: async () => (await getApiClient().site.get()).data,
    enabled,
    staleTime: 60_000,
  });
  const prefsQuery = useQuery({ ...mePreferencesQueryOptions(), enabled });

  const settled = !siteQuery.isPending && !prefsQuery.isPending;
  const siteDefault = (siteQuery.data as { defaultLanguage?: string } | undefined)?.defaultLanguage;
  const preference = (prefsQuery.data as { language?: string | null } | undefined)?.language;
  const textDirection = (prefsQuery.data as { textDirection?: string | null } | undefined)?.textDirection;

  useEffect(() => {
    if (!enabled || !settled || !i18n?.changeLanguage) return;
    const lang = resolveUiLanguage({ preference, siteDefault });
    // The user's direction choice (#1164 LM14) applies before the language does.
    storeDirectionPreference(setDirectionPreference(textDirection));
    if (i18n.language !== lang) void i18n.changeLanguage(lang);
    // Screen readers pick the pronunciation from the document language, and
    // `dir` mirrors the layout for RTL languages (#761). Also remembered so the
    // next cold start (and the login page) opens in the same direction.
    applyDocumentLanguage(lang);
    storeUiLanguage(lang);
  }, [enabled, settled, preference, textDirection, siteDefault, i18n]);

  return null;
}

export default SiteLanguageSync;
