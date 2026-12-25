import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { getApiClient } from '@/lib/api';
import { mePreferencesQueryOptions } from '@/lib/me-queries';
import { DIRECTION_PREFERENCES, parseDirectionPreference, type DirectionPreference } from '@/lib/text-direction';
import { supportedUiLanguage } from '@/lib/ui-language';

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

export default TextDirectionPicker;
