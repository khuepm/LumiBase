import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Lock } from 'lucide-react';
import type { ItemTranslationStatusResource, TranslationStatus } from '@lumibase/sdk';
import { getApiClient } from '@/lib/api';
import { cn } from '@/lib/cn';
import { useLanguagesT } from '../settings/languages-i18n';
import { canWriteLanguage } from './item-language';

/** Query key of an item's translation status (#1164 LM12). */
export const translationStatusKey = (collection: string, id: string) => ['items', collection, id, 'translation-status'] as const;

const TONE: Record<TranslationStatus, string> = {
  missing: 'border-border text-muted-foreground',
  machine: 'border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-300',
  draft: 'border-border bg-muted text-foreground',
  review: 'border-blue-500/40 bg-blue-500/10 text-blue-700 dark:text-blue-300',
  approved: 'border-green-600/40 bg-green-600/10 text-green-700 dark:text-green-300',
};

const SETTABLE = ['draft', 'review', 'approved'] as const;

/**
 * Workflow status of the language being edited: what the saved item has, and,
 * for someone who may write the language, a control to move it to review or
 * approved. Says so when the language is read-only for this user.
 */
export function TranslationStatusBar({
  collection,
  id,
  language,
  status,
  dirty,
}: {
  collection: string;
  id: string;
  language: string | null;
  status: ItemTranslationStatusResource | undefined;
  /** Unsaved changes: the status shown is the saved item's, and changing it waits for a save. */
  dirty: boolean;
}) {
  const t = useLanguagesT();
  const queryClient = useQueryClient();
  const mutation = useMutation({
    mutationFn: async (next: (typeof SETTABLE)[number]) => {
      if (!language) return null;
      return (await getApiClient().items(collection).setTranslationStatus(id, { language, status: next })).data;
    },
    onSuccess: (data) => {
      if (data) queryClient.setQueryData(translationStatusKey(collection, id), data);
    },
  });
  if (!status || !language) return null;
  const current = status.languages[language] ?? 'missing';
  const writable = canWriteLanguage(status.writableLanguages, language);
  return (
    <div className="mb-4 flex flex-wrap items-center gap-2 text-xs" data-translation-status={current}>
      <span className="text-muted-foreground">{t('status.label', { code: language.toUpperCase() })}</span>
      <span className={cn('rounded-md border px-1.5 py-0.5 font-medium', TONE[current])}>{t(`status.${current}`)}</span>
      {!writable ? (
        <span className="flex items-center gap-1 text-muted-foreground">
          <Lock aria-hidden className="h-3 w-3" />
          {t('status.readOnly')}
        </span>
      ) : current === 'missing' ? null : (
        <label className="flex items-center gap-1.5">
          <span className="text-muted-foreground">{t('status.setTo')}</span>
          <select
            value={current === 'machine' ? '' : current}
            disabled={dirty || mutation.isPending}
            title={dirty ? t('status.saveFirst') : undefined}
            onChange={(e) => {
              if (e.target.value) mutation.mutate(e.target.value as (typeof SETTABLE)[number]);
            }}
            className="rounded-md border bg-background px-1.5 py-0.5"
            aria-label={t('status.setTo')}
          >
            {current === 'machine' && <option value="">{t('status.machine')}</option>}
            {SETTABLE.map((value) => (
              <option key={value} value={value}>
                {t(`status.${value}`)}
              </option>
            ))}
          </select>
        </label>
      )}
      {mutation.isError && (
        <span role="alert" className="text-destructive">
          {t('status.failed')}
        </span>
      )}
    </div>
  );
}
