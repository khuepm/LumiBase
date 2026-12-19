import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Languages } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { getApiClient } from '@/lib/api';
import { mePreferencesQueryOptions } from '@/lib/me-queries';
import { DIRECTION_PREFERENCES, directionOf, parseDirectionPreference, type DirectionPreference } from '@/lib/text-direction';
import { supportedUiLanguage, UI_LANGUAGES, type UiLanguage } from '@/lib/ui-language';

/** Endonyms, so a user can find their language whatever the UI is showing. */
export const UI_LANGUAGE_LABELS: Record<UiLanguage, string> = {
  en: 'English',
  vi: 'Tiếng Việt',
  ar: 'العربية',
  he: 'עברית',
  fa: 'فارسی',
};

/**
 * Per-user interface language (#761). Writes `preferences.language` through
 * `PATCH /api/v1/me/preferences`; `SiteLanguageSync` then switches i18next and
 * sets `<html lang dir>`, so choosing Arabic, Hebrew or Farsi mirrors the
 * Studio. Uses `getApiClient()` like every other Studio call (shell C1/C2).
 */
export function UiLanguagePicker() {
  const { i18n } = useTranslation();
  const queryClient = useQueryClient();
  const current = supportedUiLanguage(i18n?.language) ?? 'en';

  const save = useMutation({
    mutationFn: (language: UiLanguage) => getApiClient().me.updatePreferences({ language }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['me-preferences'] });
      void queryClient.invalidateQueries({ queryKey: ['me', 'preferences'] });
    },
  });

  return (
    <label className="relative hidden h-9 items-center sm:inline-flex">
      <Languages className="pointer-events-none absolute start-2 h-4 w-4 text-muted-foreground" aria-hidden="true" />
      <select
        aria-label="Interface language"
        value={current}
        disabled={save.isPending}
        onChange={(e) => {
          const next = supportedUiLanguage(e.target.value);
          if (next) save.mutate(next);
        }}
        className="h-9 appearance-none rounded-md border border-border bg-background ps-8 pe-2 text-sm text-muted-foreground shadow-sm transition hover:bg-muted hover:text-foreground disabled:opacity-50"
      >
        {UI_LANGUAGES.map((lang) => (
          <option key={lang} value={lang} lang={lang} dir={directionOf(lang)}>
            {UI_LANGUAGE_LABELS[lang]}
          </option>
        ))}
      </select>
    </label>
  );
}

const DIRECTION_LABELS: Record<DirectionPreference, { en: string; vi: string }> = {
  auto: { en: 'Direction: automatic', vi: 'Hướng chữ: tự động' },
  ltr: { en: 'Left to right', vi: 'Trái sang phải' },
  rtl: { en: 'Right to left', vi: 'Phải sang trái' },
};

/**
 * Per-user text direction (#1164 LM14): follow the interface language, or
 * force left-to-right or right-to-left. Writes `preferences.textDirection`;
 * `SiteLanguageSync` applies it to `<html dir>`.
 */
export function TextDirectionPicker() {
  const { i18n } = useTranslation();
  const queryClient = useQueryClient();
  const prefs = useQuery(mePreferencesQueryOptions());
  const current = parseDirectionPreference((prefs.data as { textDirection?: string } | undefined)?.textDirection);
  const copy = supportedUiLanguage(i18n?.language) === 'vi' ? 'vi' : 'en';

  const save = useMutation({
    mutationFn: (textDirection: DirectionPreference) => getApiClient().me.updatePreferences({ textDirection }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['me-preferences'] });
      void queryClient.invalidateQueries({ queryKey: ['me', 'preferences'] });
    },
  });

  return (
    <label className="relative hidden h-9 items-center md:inline-flex">
      <select
        aria-label={copy === 'vi' ? 'Hướng chữ' : 'Text direction'}
        value={current}
        disabled={save.isPending}
        onChange={(e) => save.mutate(parseDirectionPreference(e.target.value))}
        className="h-9 appearance-none rounded-md border border-border bg-background px-2 text-sm text-muted-foreground shadow-sm transition hover:text-foreground"
        data-text-direction-picker
      >
        {DIRECTION_PREFERENCES.map((value) => (
          <option key={value} value={value}>
            {DIRECTION_LABELS[value][copy]}
          </option>
        ))}
      </select>
    </label>
  );
}

export default UiLanguagePicker;
