import { useId, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { BookKey, X } from 'lucide-react';
import { TRANSLATION_REF_PREFIX, setMetadataTranslation, translationRefKey } from '@lumibase/contracts/field';
import { getApiClient } from '@/lib/api';
import { SCHEMA_STRING_NAMESPACE } from '@/lib/schema-labels';
import { UI_LANGUAGES } from '@/lib/ui-language';
import { useSiteLanguages } from '@/modules/content/use-site-locales';
import { useLanguagesT } from '@/modules/settings/languages-i18n';

/**
 * Per-language form for schema metadata (#1164 LM9), in place of a raw JSON
 * editor: what a field (label, note, placeholder, choice labels) or a
 * collection (singular and plural name, note) is called in each interface
 * language. Every text input also takes a `$t:key` reference to a translation
 * string, picked from a list.
 */

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** A text input that also offers the site's translation strings as `$t:key` references. */
export function TranslationRefInput({
  value,
  onChange,
  label,
  placeholder,
  disabled,
}: {
  value: string;
  onChange: (next: string) => void;
  label: string;
  placeholder?: string;
  disabled?: boolean;
}) {
  const t = useLanguagesT();
  const { i18n } = useTranslation();
  const [open, setOpen] = useState(false);
  const listId = useId();
  const language = i18n?.language ?? 'en';
  const stringsQuery = useQuery({
    queryKey: ['translations', SCHEMA_STRING_NAMESPACE, language],
    queryFn: async () => (await getApiClient().translations.list({ namespace: SCHEMA_STRING_NAMESPACE, language })).data,
    enabled: open,
    staleTime: 60_000,
  });
  const strings = stringsQuery.data ?? [];
  const refKey = translationRefKey(value);
  return (
    <div className="space-y-1">
      <div className="flex items-center gap-1">
        <input
          aria-label={label}
          value={value}
          disabled={disabled}
          onChange={(e) => onChange(e.target.value)}
          placeholder={placeholder}
          className="w-full rounded-md border bg-background px-3 py-1.5 text-sm disabled:opacity-60"
        />
        <button
          type="button"
          disabled={disabled}
          aria-expanded={open}
          aria-controls={listId}
          title={t('metadata.pickString')}
          onClick={() => setOpen((v) => !v)}
          className="rounded-md border p-1.5 text-muted-foreground hover:text-foreground disabled:opacity-60"
        >
          <BookKey aria-hidden className="h-4 w-4" />
          <span className="sr-only">{t('metadata.pickStringFor', { label })}</span>
        </button>
      </div>
      {refKey && <p className="text-xs text-muted-foreground">{t('metadata.refHint', { key: refKey })}</p>}
      {open && (
        <div id={listId} className="rounded-md border bg-background p-1 text-sm shadow-sm">
          <div className="flex items-center justify-between px-2 py-1 text-xs text-muted-foreground">
            <span>{t('metadata.stringsTitle', { namespace: SCHEMA_STRING_NAMESPACE, language: language.toUpperCase() })}</span>
            <button type="button" onClick={() => setOpen(false)} className="rounded p-0.5 hover:text-foreground">
              <X aria-hidden className="h-3.5 w-3.5" />
              <span className="sr-only">{t('metadata.close')}</span>
            </button>
          </div>
          {stringsQuery.isPending ? (
            <p className="px-2 py-2 text-xs text-muted-foreground">{t('metadata.stringsLoading')}</p>
          ) : stringsQuery.isError ? (
            <p role="alert" className="px-2 py-2 text-xs text-destructive">{t('metadata.stringsError')}</p>
          ) : strings.length === 0 ? (
            <p className="px-2 py-2 text-xs text-muted-foreground">{t('metadata.stringsEmpty', { namespace: SCHEMA_STRING_NAMESPACE })}</p>
          ) : (
            <ul role="listbox" aria-label={t('metadata.pickStringFor', { label })} className="max-h-48 overflow-auto">
              {strings.map((row) => (
                <li key={row.id} role="option" aria-selected={refKey === row.key}>
                  <button
                    type="button"
                    onClick={() => {
                      onChange(`${TRANSLATION_REF_PREFIX}${row.key}`);
                      setOpen(false);
                    }}
                    className="flex w-full items-baseline gap-2 rounded px-2 py-1 text-start hover:bg-muted"
                  >
                    <code className="text-xs">{row.key}</code>
                    <span className="truncate text-xs text-muted-foreground">{row.value}</span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}

export interface MetadataChoice {
  value: string;
  text?: string;
}

/** Interface languages to offer: Studio's own, the site's, and any already stored. */
export function metadataFormLanguages(siteLanguages: readonly string[], stored: unknown): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const code of [...UI_LANGUAGES, ...siteLanguages, ...(isRecord(stored) ? Object.keys(stored) : [])]) {
    const key = code.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(code);
  }
  return out;
}

export function MetadataTranslationsForm({
  kind,
  value,
  onChange,
  choices = [],
  disabled,
}: {
  kind: 'field' | 'collection';
  value: Record<string, unknown>;
  onChange: (next: Record<string, unknown>) => void;
  choices?: MetadataChoice[];
  disabled?: boolean;
}) {
  const t = useLanguagesT();
  const { locales } = useSiteLanguages();
  const languages = metadataFormLanguages(locales, value);
  const [picked, setPicked] = useState<string | null>(null);
  const active = picked && languages.includes(picked) ? picked : languages[0]!;
  const entry = isRecord(value[active]) ? (value[active] as Record<string, unknown>) : {};
  const text = (key: string) => (typeof entry[key] === 'string' ? (entry[key] as string) : '');
  const set = (key: string, next: string) => onChange(setMetadataTranslation(value, active, { [key]: next }));
  const choiceLabels = isRecord(entry.choices) ? (entry.choices as Record<string, unknown>) : {};
  const keys = kind === 'field' ? (['label', 'note', 'placeholder'] as const) : (['label', 'pluralLabel', 'note'] as const);

  return (
    <fieldset className="space-y-3 rounded-lg border p-3" data-metadata-translations={kind}>
      <legend className="px-1 text-sm font-medium">{t('metadata.title')}</legend>
      <p className="text-xs text-muted-foreground">{t(kind === 'field' ? 'metadata.introField' : 'metadata.introCollection')}</p>
      <div role="tablist" aria-label={t('metadata.languageTabs')} className="flex flex-wrap gap-1">
        {languages.map((code) => {
          const filled = isRecord(value[code]) && Object.keys(value[code] as object).length > 0;
          return (
            <button
              key={code}
              type="button"
              role="tab"
              aria-selected={code === active}
              onClick={() => setPicked(code)}
              className={
                code === active
                  ? 'rounded-md border border-primary bg-primary/10 px-2 py-0.5 text-xs font-medium uppercase'
                  : 'rounded-md border bg-background px-2 py-0.5 text-xs font-medium uppercase text-muted-foreground hover:text-foreground'
              }
            >
              {code}
              <span className="sr-only">{filled ? t('metadata.hasText') : t('metadata.noText')}</span>
              {filled && <span aria-hidden className="ms-1 inline-block h-1.5 w-1.5 rounded-full bg-emerald-500" />}
            </button>
          );
        })}
      </div>
      <div className="space-y-2">
        {keys.map((key) => (
          <label key={key} className="block space-y-1 text-xs font-medium">
            <span>{t(`metadata.keys.${kind}.${key}`)}</span>
            <TranslationRefInput
              label={`${t(`metadata.keys.${kind}.${key}`)} (${active.toUpperCase()})`}
              value={text(key)}
              disabled={disabled}
              onChange={(next) => set(key, next)}
            />
          </label>
        ))}
        {kind === 'field' && choices.length > 0 && (
          <div className="space-y-1">
            <p className="text-xs font-medium">{t('metadata.choices')}</p>
            {choices.map((choice) => (
              <div key={choice.value} className="grid grid-cols-[8rem_1fr] items-start gap-2">
                <code className="truncate pt-2 text-xs text-muted-foreground" title={choice.text ?? choice.value}>
                  {choice.value}
                </code>
                <TranslationRefInput
                  label={`${t('metadata.choiceLabel', { value: choice.value })} (${active.toUpperCase()})`}
                  value={typeof choiceLabels[choice.value] === 'string' ? (choiceLabels[choice.value] as string) : ''}
                  placeholder={choice.text ?? choice.value}
                  disabled={disabled}
                  onChange={(next) =>
                    onChange(
                      setMetadataTranslation(value, active, {
                        choices: { ...(choiceLabels as Record<string, string>), [choice.value]: next },
                      }),
                    )
                  }
                />
              </div>
            ))}
          </div>
        )}
      </div>
    </fieldset>
  );
}
