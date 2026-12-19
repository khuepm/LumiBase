import { useId, useMemo, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, Languages, X } from 'lucide-react';
import type { FieldResource, TranslatableChangeInput, TranslatableChangeResource } from '@lumibase/sdk';
import { isTranslatableField, translatableRefusal } from '@lumibase/contracts/schemas';
import { getApiClient } from '@/lib/api';
import { useLanguagesT } from '../settings/languages-i18n';

interface TranslationsWizardProps {
  collectionName: string;
  /** Custom (non-system) fields of the collection. */
  fields: FieldResource[];
  onClose: () => void;
}

/** The change between what the fields are now and what is ticked. */
export function translatableChangeOf(fields: FieldResource[], picked: ReadonlySet<string>): Required<TranslatableChangeInput> {
  const enable: string[] = [];
  const disable: string[] = [];
  for (const field of fields) {
    const on = isTranslatableField(field);
    if (picked.has(field.name) && !on) enable.push(field.name);
    if (!picked.has(field.name) && on) disable.push(field.name);
  }
  return { enable, disable };
}

const errorMessage = (err: unknown) => (err instanceof Error ? err.message : String(err));

/**
 * "Enable translations" (#1164 LM4): tick the fields of a collection that hold
 * one value per language, review how many items are rewritten, then apply.
 * Nothing is written before the review step is confirmed.
 */
export function TranslationsWizard({ collectionName, fields, onClose }: TranslationsWizardProps) {
  const t = useLanguagesT();
  const client = getApiClient();
  const queryClient = useQueryClient();
  const titleId = useId();
  const [picked, setPicked] = useState<Set<string>>(
    () => new Set(fields.filter((f) => isTranslatableField(f)).map((f) => f.name)),
  );
  const [report, setReport] = useState<TranslatableChangeResource | null>(null);
  const change = useMemo(() => translatableChangeOf(fields, picked), [fields, picked]);
  const changed = change.enable.length + change.disable.length;

  const preview = useMutation({
    mutationFn: async () => (await client.schema.collections.previewTranslatable(collectionName, change)).data,
    onSuccess: setReport,
  });
  const apply = useMutation({
    mutationFn: async () => (await client.schema.collections.setTranslatable(collectionName, change)).data,
    onSuccess: async () => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['fields', collectionName] }),
        queryClient.invalidateQueries({ queryKey: ['compiled', collectionName] }),
        queryClient.invalidateQueries({ queryKey: ['languages'] }),
      ]);
      onClose();
    },
  });

  const toggle = (name: string) => {
    setReport(null);
    setPicked((current) => {
      const next = new Set(current);
      if (next.has(name)) next.delete(name);
      else next.add(name);
      return next;
    });
  };

  const error = preview.error ?? apply.error;
  const losing = report?.fields.reduce((sum, f) => sum + f.losingTranslations, 0) ?? 0;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40" role="dialog" aria-modal="true" aria-labelledby={titleId}>
      <div className="flex max-h-[85vh] w-full max-w-lg flex-col gap-3 rounded-lg border bg-background p-5 shadow-lg">
        <div className="flex items-start justify-between gap-3">
          <div>
            <h2 id={titleId} className="flex items-center gap-2 text-base font-semibold">
              <Languages aria-hidden className="h-4 w-4" />
              {t('wizard.title')}
            </h2>
            <p className="mt-1 text-xs text-muted-foreground">{t('wizard.intro')}</p>
          </div>
          <button type="button" onClick={onClose} aria-label={t('wizard.close')} className="rounded-md p-1 text-muted-foreground hover:bg-muted">
            <X className="h-4 w-4" />
          </button>
        </div>

        {fields.length === 0 ? (
          <p className="rounded-md border border-dashed p-4 text-sm text-muted-foreground">{t('wizard.noFields')}</p>
        ) : (
          <ul className="divide-y overflow-y-auto rounded-md border">
            {fields.map((field) => {
              const on = isTranslatableField(field);
              // A field that is already translatable can always be turned off.
              const refusal = on
                ? null
                : translatableRefusal({
                    name: field.name,
                    type: field.type,
                    interface: field.interface,
                    encrypted: field.encrypted,
                    classification: (field as { classification?: string }).classification,
                  });
              const inputId = `${titleId}-${field.name}`;
              return (
                <li key={field.name} className="flex items-start gap-3 px-3 py-2">
                  <input
                    id={inputId}
                    type="checkbox"
                    className="mt-1"
                    checked={picked.has(field.name)}
                    disabled={Boolean(refusal) || apply.isPending}
                    onChange={() => toggle(field.name)}
                  />
                  <label htmlFor={inputId} className="min-w-0 flex-1 text-sm">
                    <span className="font-medium">{field.label ?? field.name}</span>{' '}
                    <span className="font-mono text-xs text-muted-foreground">
                      {field.name} · {field.type}
                    </span>
                    {refusal && <span className="block text-xs text-muted-foreground">{t(`wizard.refusal.${refusal.code}`)}</span>}
                  </label>
                </li>
              );
            })}
          </ul>
        )}

        {report && (
          <div className="space-y-2 rounded-md border bg-muted/20 p-3 text-sm" data-testid="translatable-review">
            <p className="font-medium">{t('wizard.reviewTitle', { language: report.defaultLanguage })}</p>
            <ul className="space-y-1 text-xs">
              {report.fields.map((entry) => (
                <li key={entry.field}>
                  <span className="font-mono">{entry.field}</span>:{' '}
                  {entry.refusal
                    ? entry.refusal.message
                    : entry.action === 'enable'
                      ? t('wizard.enableCount', { count: entry.items, language: report.defaultLanguage })
                      : t('wizard.disableCount', { count: entry.items, language: report.defaultLanguage })}
                  {entry.losingTranslations > 0 && <> {t('wizard.losingCount', { count: entry.losingTranslations })}</>}
                </li>
              ))}
            </ul>
            {losing > 0 && (
              <p className="flex items-start gap-1.5 text-xs text-amber-700 dark:text-amber-400" role="alert">
                <AlertTriangle aria-hidden className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                {t('wizard.losingWarning', { language: report.defaultLanguage })}
              </p>
            )}
            <p className="text-xs text-muted-foreground">{t('wizard.revisionsNote')}</p>
          </div>
        )}

        {error && (
          <p className="text-sm text-destructive" role="alert">
            {errorMessage(error)}
          </p>
        )}

        <div className="flex justify-end gap-2">
          <button type="button" onClick={onClose} className="rounded-md border px-3 py-1.5 text-sm hover:bg-muted">
            {t('wizard.cancel')}
          </button>
          {report ? (
            <button
              type="button"
              onClick={() => apply.mutate()}
              disabled={apply.isPending || report.fields.some((f) => f.refusal)}
              className="rounded-md bg-primary px-3 py-1.5 text-sm font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
            >
              {apply.isPending ? t('wizard.applying') : t('wizard.apply')}
            </button>
          ) : (
            <button
              type="button"
              onClick={() => preview.mutate()}
              disabled={changed === 0 || preview.isPending}
              title={changed === 0 ? t('wizard.nothingToChange') : undefined}
              className="rounded-md bg-primary px-3 py-1.5 text-sm font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
            >
              {preview.isPending ? t('wizard.counting') : t('wizard.review')}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
