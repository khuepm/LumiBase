import type { FieldResource } from '@lumibase/sdk';
import { useSiteLanguages } from '../use-site-locales';
import { cn } from '@/lib/cn';
import { contentDirProps } from '@/lib/text-direction';
import { useErrorLocales } from './translatable-field';

export function TranslatableText({
  field,
  value,
  onChange,
}: {
  field: FieldResource;
  value: unknown;
  onChange: (next: unknown) => void;
}) {
  const { locales: supportedLangs, isLoaded, isError } = useSiteLanguages();
  const errorLocales = useErrorLocales(field.name);

  // The value is expected to be a Record<string, string> (e.g. { en: "Hello", vi: "Xin chào" })
  const map = (typeof value === 'object' && value !== null ? value : {}) as Record<string, string>;

  const updateLocale = (lang: string, val: string) => {
    onChange({ ...map, [lang]: val });
  };

  return (
    <div className="space-y-2 rounded-lg border bg-muted/10 p-3">
      {isLoaded && supportedLangs.length === 0 && (
        <p className="text-xs text-muted-foreground" role={isError ? 'alert' : undefined}>
          {isError
            ? 'Could not load the site languages. Reload to edit this field.'
            : 'This site has no languages yet. Add one in Settings → Languages.'}
        </p>
      )}
      {supportedLangs.map((lang) => (
        <div key={lang} className="flex gap-2">
          <div className="flex h-9 w-10 shrink-0 items-center justify-center rounded-md border bg-muted/40 text-xs font-medium uppercase text-muted-foreground">
            {lang}
          </div>
          <input
            type="text"
            // Each locale's value is typed in that locale's direction, whatever
            // the UI language is (an Arabic value in an English UI is RTL, #761).
            {...contentDirProps(lang)}
            value={map[lang] ?? ''}
            aria-invalid={errorLocales.includes(lang) || undefined}
            onChange={(e) => updateLocale(lang, e.target.value)}
            className={cn(
              'flex-1 rounded-md border bg-background px-3 py-1.5 text-sm outline-none focus:border-primary',
              errorLocales.includes(lang) && 'border-destructive',
            )}
            placeholder={`Translation for ${lang.toUpperCase()}...`}
          />
        </div>
      ))}
    </div>
  );
}
