import { createContext, useContext } from 'react';
import { Languages } from 'lucide-react';
import type { FieldResource, SiteLanguageResource } from '@lumibase/sdk';
import { isEmptyTranslation } from '@lumibase/contracts/field';
import { cn } from '@/lib/cn';
import { useLanguagesT } from '../settings/languages-i18n';
import { allTranslatableFields } from './translatable-fields';

/**
 * The language an item is being edited in (#1164 LM8). One value for the whole
 * form: every translatable field shows this language, and picking a language
 * on one field changes all of them.
 */
export interface ItemLanguage {
  language: string | null;
  setLanguage: (code: string) => void;
  /** Languages this user may write (#1164 LM12); `null` or absent = every language. */
  writableLanguages?: readonly string[] | null;
}

/**
 * The first candidate that is an enabled language of the site (#1164 LM13).
 * The preview service refuses any other language, so the preview is never
 * opened in one. `null` when no candidate qualifies (the site's registry is
 * not loaded yet, or the item has no language).
 */
export function pickEnabledLanguage(
  candidates: ReadonlyArray<string | null | undefined>,
  languages: ReadonlyArray<{ code: string; enabled: boolean }>,
): string | null {
  const enabled = new Set(languages.filter((l) => l.enabled).map((l) => l.code));
  return candidates.find((code): code is string => !!code && enabled.has(code)) ?? null;
}

/** Whether `language` is writable under `writable` (`null` = no limit). */
export function canWriteLanguage(writable: readonly string[] | null | undefined, language: string | null): boolean {
  return !writable || language === null || writable.includes(language);
}

export const ItemLanguageContext = createContext<ItemLanguage | null>(null);

/** The form's language, or `null` outside an item form (a field then keeps its own). */
export function useItemLanguage(): ItemLanguage | null {
  return useContext(ItemLanguageContext);
}

/** Which language an item opens in: the editor's own, or the site's default. */
export type OpeningLanguagePreference = 'mine' | 'default';

const OPENING_KEY = 'lumibase.editor.opening-language';
const SPLIT_KEY = 'lumibase.editor.translation-view';

function storage(): Storage | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

export function readOpeningPreference(): OpeningLanguagePreference {
  return storage()?.getItem(OPENING_KEY) === 'mine' ? 'mine' : 'default';
}

export function writeOpeningPreference(value: OpeningLanguagePreference): void {
  try {
    storage()?.setItem(OPENING_KEY, value);
  } catch {
    // A full or blocked storage only loses the preference.
  }
}

/** Whether the editor of `collection` opens on the side-by-side Translation view. */
export function readSplitViewDefault(collection: string): boolean {
  try {
    const raw = storage()?.getItem(SPLIT_KEY);
    const map = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
    return map[collection] === true;
  } catch {
    return false;
  }
}

export function writeSplitViewDefault(collection: string, open: boolean): void {
  try {
    const store = storage();
    if (!store) return;
    const raw = store.getItem(SPLIT_KEY);
    const map = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
    if (open) map[collection] = true;
    else delete map[collection];
    store.setItem(SPLIT_KEY, JSON.stringify(map));
  } catch {
    // See writeOpeningPreference.
  }
}

/** The site language that matches a UI language tag (`vi-VN` → `vi`), if any. */
export function matchSiteLanguage(tag: string | null | undefined, codes: readonly string[]): string | null {
  if (!tag) return null;
  const wanted = tag.replace(/_/g, '-').toLowerCase();
  return (
    codes.find((code) => code.toLowerCase() === wanted) ??
    codes.find((code) => code.toLowerCase() === wanted.split('-')[0]) ??
    null
  );
}

/**
 * The language an item form opens in: a language the link asked for, else the
 * editor's own language when they chose that, else the site's default.
 */
export function openingLanguage(input: {
  requested?: string | null;
  preference: OpeningLanguagePreference;
  uiLanguage?: string | null;
  codes: readonly string[];
  defaultLanguage: string | null;
}): string | null {
  const { codes, defaultLanguage } = input;
  const fallback = defaultLanguage && codes.includes(defaultLanguage) ? defaultLanguage : (codes[0] ?? null);
  const requested = matchSiteLanguage(input.requested, codes);
  if (requested) return requested;
  if (input.preference === 'mine') return matchSiteLanguage(input.uiLanguage, codes) ?? fallback;
  return fallback;
}

/**
 * Share of an item's translatable fields that have a value in `language`,
 * 0–100. Counts every translatable field (text, rich text, JSON, file);
 * `null` when the collection has none.
 */
export function languageCompleteness(
  fields: FieldResource[],
  data: Record<string, unknown> | null | undefined,
  language: string,
): number | null {
  const translatable = allTranslatableFields(fields);
  if (translatable.length === 0) return null;
  const done = translatable.filter((f) => {
    const value = data?.[f.name];
    return value && typeof value === 'object' && !Array.isArray(value)
      ? !isEmptyTranslation((value as Record<string, unknown>)[language])
      : false;
  }).length;
  return Math.round((done / translatable.length) * 100);
}

/** Colour of a completeness figure; the number is always shown, colour is not the only signal. */
export function completenessTone(pct: number): string {
  if (pct >= 100) return 'text-emerald-600';
  if (pct > 0) return 'text-amber-600';
  return 'text-muted-foreground';
}

/**
 * Item-level language switcher: one button per site language with the share of
 * translatable fields filled in it, and the choice of opening language.
 */
export function ItemLanguageSwitcher({
  fields,
  data,
  languages,
  defaultLanguage,
  language,
  onLanguageChange,
  uiLanguage,
  preference,
  onPreferenceChange,
}: {
  fields: FieldResource[];
  data: Record<string, unknown> | null | undefined;
  languages: SiteLanguageResource[];
  defaultLanguage: string | null;
  language: string | null;
  onLanguageChange: (code: string) => void;
  uiLanguage?: string | null;
  preference: OpeningLanguagePreference;
  onPreferenceChange: (value: OpeningLanguagePreference) => void;
}) {
  const t = useLanguagesT();
  if (languages.length === 0 || allTranslatableFields(fields).length === 0) return null;
  const mine = matchSiteLanguage(uiLanguage, languages.map((l) => l.code));
  return (
    <div className="mb-4 flex flex-wrap items-center gap-2 rounded-lg border bg-muted/10 p-2" data-item-language-switcher>
      <Languages aria-hidden className="ms-1 h-4 w-4 text-muted-foreground" />
      <div role="radiogroup" aria-label={t('editor.switcherLabel')} className="flex flex-wrap items-center gap-1">
        {languages.map((entry) => {
          const pct = languageCompleteness(fields, data, entry.code) ?? 0;
          const selected = entry.code === language;
          return (
            <button
              key={entry.code}
              type="button"
              role="radio"
              aria-checked={selected}
              title={t('editor.languageTitle', { name: entry.name, pct })}
              onClick={() => onLanguageChange(entry.code)}
              className={cn(
                'flex items-center gap-1.5 rounded-md border px-2 py-1 text-xs font-medium',
                selected ? 'border-primary bg-primary/10 text-foreground' : 'bg-background text-muted-foreground hover:text-foreground',
              )}
            >
              <span className="uppercase">{entry.code}</span>
              {entry.code === defaultLanguage && <span className="text-[10px] font-normal">{t('editor.default')}</span>}
              {!entry.enabled && <span className="text-[10px] font-normal">{t('editor.disabled')}</span>}
              <span className={cn('tabular-nums', completenessTone(pct))}>{pct}%</span>
            </button>
          );
        })}
      </div>
      <label className="ms-auto flex items-center gap-1.5 text-xs text-muted-foreground">
        <input
          type="checkbox"
          checked={preference === 'mine'}
          disabled={!mine}
          onChange={(e) => onPreferenceChange(e.target.checked ? 'mine' : 'default')}
        />
        {mine ? t('editor.openInMine', { code: mine.toUpperCase() }) : t('editor.openInMineUnavailable')}
      </label>
    </div>
  );
}
