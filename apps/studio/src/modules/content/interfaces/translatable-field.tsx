import { createContext, useContext, useEffect, useState } from 'react';
import { Languages } from 'lucide-react';
import type { FieldResource } from '@lumibase/sdk';
import { isEmptyTranslation, isLocaleMap } from '@lumibase/contracts/field';
import { cn } from '@/lib/cn';
import { useSiteLanguages } from '../use-site-locales';
import { canWriteLanguage, useItemLanguage } from '../item-language';
import type { InterfaceComponent, InterfaceProps } from './types';

/**
 * Field name → languages the last refused save complained about. The item form
 * provides it; a translatable editor marks those language tabs (#1164 LM5).
 */
export const TranslatableErrorsContext = createContext<Readonly<Record<string, readonly string[]>>>({});

/** Languages with a server-side error for this field. */
export function useErrorLocales(fieldName: string): readonly string[] {
  return useContext(TranslatableErrorsContext)[fieldName] ?? NO_LOCALES;
}
const NO_LOCALES: readonly string[] = [];

/**
 * Editor for a translatable field that is not a `translatable-text` field
 * (#1164 LM4): any interface, one value per language.
 *
 * The stored value is `{ [languageCode]: value }`. This renders the field's
 * own interface for one language at a time and writes that language back into
 * the map. `resolveInterface` returns it for every flagged field, so a field
 * inside a block or a repeater row gets it without any setup.
 */
export function createTranslatableField(
  resolveInner: (field: FieldResource) => InterfaceComponent<unknown>,
): InterfaceComponent<unknown> {
  return function TranslatableField({ field, value, onChange, disabled }: InterfaceProps<unknown>) {
    const { languages, defaultLanguage, isLoaded, isError } = useSiteLanguages();
    const [ownLanguage, setOwnLanguage] = useState<string | null>(null);
    // In an item form the language belongs to the form (#1164 LM8): every
    // translatable field shows it, and picking one here changes them all.
    const item = useItemLanguage();
    const picked = item ? item.language : ownLanguage;
    const setItemLanguage = item?.setLanguage;
    const setPicked = setItemLanguage ?? setOwnLanguage;
    const errorLocales = useErrorLocales(field.name);
    const firstError = errorLocales[0] ?? null;
    // A refused save opens the language that has the problem.
    useEffect(() => {
      if (firstError) (setItemLanguage ?? setOwnLanguage)(firstError);
    }, [firstError, setItemLanguage]);
    const active = picked && languages.some((l) => l.code === picked) ? picked : (defaultLanguage ?? languages[0]?.code ?? null);
    // The registry says how the language is written; the editor follows it.
    const direction = languages.find((l) => l.code === active)?.direction ?? 'ltr';

    // A value saved before the field was translatable is the default-language value.
    const map: Record<string, unknown> = isLocaleMap(value)
      ? value
      : value === null || value === undefined || !defaultLanguage
        ? {}
        : { [defaultLanguage]: value };

    if (isLoaded && languages.length === 0) {
      return (
        <p className="rounded-lg border bg-muted/10 p-3 text-xs text-muted-foreground" role={isError ? 'alert' : undefined}>
          {isError
            ? 'Could not load the site languages. Reload to edit this field.'
            : 'This site has no languages yet. Add one in Settings → Languages.'}
        </p>
      );
    }
    if (!active) return null;

    const Inner = resolveInner({ ...field, translatable: false });
    return (
      <div className="space-y-2 rounded-lg border bg-muted/10 p-3" data-translatable-field={field.name}>
        <div role="tablist" aria-label={`Language of ${field.label ?? field.name}`} className="flex flex-wrap items-center gap-1">
          <Languages aria-hidden className="me-1 h-3.5 w-3.5 text-muted-foreground" />
          {languages.map((language) => {
            const filled = !isEmptyTranslation(map[language.code]);
            const selected = language.code === active;
            const invalid = errorLocales.includes(language.code);
            return (
              <button
                key={language.code}
                type="button"
                role="tab"
                aria-selected={selected}
                data-invalid={invalid || undefined}
                title={`${language.name}${invalid ? ' (has an error)' : filled ? '' : ' (empty)'}`}
                onClick={() => setPicked(language.code)}
                className={cn(
                  'flex items-center gap-1 rounded-md border px-2 py-0.5 text-xs font-medium uppercase',
                  selected ? 'border-primary bg-primary/10 text-foreground' : 'bg-background text-muted-foreground hover:text-foreground',
                  invalid && 'border-destructive text-destructive',
                )}
              >
                {language.code}
                <span
                  aria-hidden
                  className={cn('h-1.5 w-1.5 rounded-full', filled ? 'bg-emerald-500' : 'bg-muted-foreground/30')}
                />
                <span className="sr-only">{filled ? 'has a value' : 'empty'}{invalid ? ', has an error' : ''}</span>
              </button>
            );
          })}
        </div>
        {/* Remount per language so an editor with internal state (rich text) does not carry it across. */}
        <div dir={direction} lang={active} data-translatable-language={active}>
        <Inner
          key={active}
          field={{ ...field, translatable: false }}
          value={map[active] ?? null}
          disabled={disabled || !canWriteLanguage(item?.writableLanguages, active)}
          locale={active}
          onChange={(next) => onChange({ ...map, [active]: next })}
        />
        </div>
      </div>
    );
  };
}
