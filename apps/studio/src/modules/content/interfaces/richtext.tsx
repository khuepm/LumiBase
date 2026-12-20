import { Suspense, lazy, useMemo, useState } from 'react';
import {
  isRichTextDocument,
  readRichTextFieldOptions,
  richTextToHtml,
  type RichTextDocument,
} from '@lumibase/contracts/richtext';
import { contentDirProps } from '@/lib/text-direction';
import { JsonRawInterface } from './json-raw';
import { CoEditBlockedNotice, CoEditStatusLine, CoEditUnavailableNote, useCoEdit, useCoEditField, useCoEditSnapshot } from '../coedit';
import type { CoEditProvider } from '@/lib/coedit/provider';
import { readOptions, type InterfaceComponent } from './types';

/**
 * `richtext` — block-based rich-text editor (epic #669) for `richtext`
 * fields, and for `json` fields holding portable rich text (content migrated
 * with `lumibase migrate`, #728).
 *
 * The TipTap editor is a lazy chunk (`@/components/richtext/rich-text-editor`)
 * so it stays out of the Studio's initial bundle; until it loads, and for
 * read-only fields, the sanitised HTML preview is shown. A localized value
 * (`{ locale: document }`) gets a locale switcher; "Edit JSON" opens the raw
 * editor.
 *
 * The preview HTML comes from `richTextToHtml`, which escapes every text node,
 * drops unsafe URL schemes and ends with the allowlist sanitiser, so
 * injecting it is safe for any stored document.
 */

const RichTextEditor = lazy(() => import('@/components/richtext/rich-text-editor'));

// A language set to `null` is a cleared translation (a PATCH merges language maps).
type Value = RichTextDocument | Record<string, RichTextDocument | null>;
type Mode = 'edit' | 'preview' | 'json';

/** Split a value into `[locale, document]` pairs (`''` for a single document). */
export function richTextEntries(value: unknown): Array<[string, RichTextDocument]> {
  if (isRichTextDocument(value)) return [['', value]];
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return Object.entries(value as Record<string, unknown>).filter((e): e is [string, RichTextDocument] => isRichTextDocument(e[1]));
  }
  return [];
}

function isLocaleMap(value: unknown): value is Record<string, RichTextDocument> {
  return !!value && typeof value === 'object' && !Array.isArray(value) && !isRichTextDocument(value) && richTextEntries(value).length > 0;
}

/**
 * A co-edited field (#854): the editor is bound to the shared document; the
 * form value follows it through `onChange`. When the field was replaced
 * outside the session while this editor had unsaved text, that text is kept
 * for an explicit decision instead of being merged into a value it never saw.
 */
function CoEditedEditor({
  provider,
  onChange,
  options,
  label,
  locale,
  dir,
}: {
  provider: CoEditProvider;
  onChange: (next: RichTextDocument | null) => void;
  options: ReturnType<typeof readRichTextFieldOptions>;
  label: string;
  locale?: string;
  dir?: 'ltr' | 'rtl' | 'auto';
}) {
  const { status, epoch, stale } = useCoEditSnapshot(provider);
  const collaboration = useMemo(
    () => ({ ydoc: provider.ydoc, awareness: provider.awareness, user: provider.awareness.getLocalState()?.user ?? { name: 'Editor', color: '#2563eb' } }),
    // A new generation replaces the document: rebuild the binding.
    [provider, epoch], // eslint-disable-line react-hooks/exhaustive-deps
  );
  return (
    <div className="space-y-1">
      {stale && (
        <div role="alert" className="space-y-2 rounded-md border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900">
          <p>
            {provider.refusedReason
              ? `Your latest change was not saved: ${provider.refusedReason} Your version:`
              : 'This field was replaced outside the editing session, so your latest changes were not applied. Your version:'}
            {provider.staleTexts.length > 1 ? ` (1 of ${provider.staleTexts.length} unsaved versions; the others follow.)` : ''}
          </p>
          <Preview doc={stale} />
          <div className="flex gap-2">
            <button type="button" className="rounded border px-2 py-1" onClick={() => provider.applyStale()}>
              Apply my version
            </button>
            <button type="button" className="rounded border px-2 py-1" onClick={() => provider.discardStale()}>
              Keep the new value
            </button>
          </div>
        </div>
      )}
      {status === 'blocked' && <CoEditBlockedNotice provider={provider} />}
      <RichTextEditor
        key={epoch}
        disabled={status === 'locked'}
        value={null}
        onChange={onChange}
        options={options}
        label={label}
        locale={locale}
        dir={dir}
        collaboration={collaboration}
      />
      <CoEditStatusLine status={status} />
    </div>
  );
}

function Preview({ doc }: { doc: RichTextDocument }) {
  const html = useMemo(() => richTextToHtml(doc), [doc]);
  return (
    <div
      data-testid="richtext-preview"
      className="prose prose-sm max-w-none rounded-md border bg-background p-3"
      // Safe: richTextToHtml escapes text, filters URL schemes and sanitises the result.
      dangerouslySetInnerHTML={{ __html: html }}
    />
  );
}

export const RichTextInterface: InterfaceComponent<Value> = (props) => {
  const { value, field, disabled, onChange, locale: contentLocale } = props;
  const options = useMemo(() => readRichTextFieldOptions(readOptions<unknown>(field)), [field]);
  const [mode, setMode] = useState<Mode>(disabled ? 'preview' : 'edit');
  const entries = useMemo(() => richTextEntries(value), [value]);
  const [locale, setLocale] = useState<string | null>(null);
  const current = entries.find(([l]) => l === locale) ?? entries[0];
  const localized = isLocaleMap(value);
  const invalid = value !== null && value !== undefined && entries.length === 0;
  const dirProps = contentDirProps(localized ? current?.[0] : contentLocale);
  const label = (field as { label?: string | null }).label ?? field.name;
  const coEdit = useCoEditField(field.name);
  const realtimeUnavailable = useCoEdit()?.realtimeUnavailable === true;

  const write = (next: RichTextDocument | null) => {
    if (localized && current) {
      // A cleared language is sent as `null`: a PATCH merges language maps,
      // so a missing key would keep the stored translation.
      const map: Record<string, RichTextDocument | null> = { ...(value as Record<string, RichTextDocument | null>) };
      map[current[0]] = next;
      onChange(richTextEntries(map).length ? map : null);
    } else {
      onChange(next);
    }
  };

  const modes: Array<[Mode, string]> = disabled
    ? [['preview', 'Preview'], ['json', 'JSON']]
    : [['edit', 'Edit'], ['preview', 'Preview'], ['json', 'Edit JSON']];

  return (
    <div className="space-y-2">
      <div className="flex items-center gap-2 text-xs">
        {entries.length > 1 &&
          entries.map(([l]) => (
            <button
              key={l}
              type="button"
              onClick={() => setLocale(l)}
              aria-pressed={current?.[0] === l}
              className={`rounded border px-2 py-0.5 ${current?.[0] === l ? 'bg-accent' : ''}`}
            >
              {l}
            </button>
          ))}
        <div className="ms-auto flex gap-2" role="group" aria-label="View">
          {modes.map(([m, text]) => (
            <button
              key={m}
              type="button"
              aria-pressed={mode === m}
              onClick={() => setMode(m)}
              className={mode === m ? 'font-medium text-foreground' : 'text-primary hover:underline'}
            >
              {text}
            </button>
          ))}
        </div>
      </div>
      {mode === 'json' || invalid ? (
        <>
          {invalid && <p className="text-xs text-amber-700">Not a rich-text document; showing raw JSON.</p>}
          <JsonRawInterface {...(props as Parameters<typeof JsonRawInterface>[0])} />
        </>
      ) : mode === 'preview' || disabled ? (
        current ? <Preview doc={current[1]} /> : <p className="text-sm text-muted-foreground">Empty.</p>
      ) : (
        <Suspense fallback={current ? <Preview doc={current[1]} /> : <p className="text-sm text-muted-foreground">Loading editor…</p>}>
          {coEdit && !localized ? (
            <CoEditedEditor provider={coEdit} onChange={write} options={options} label={label} locale={contentLocale} dir={dirProps.dir} />
          ) : (
          <>
          <RichTextEditor
            key={current?.[0] ?? ''}
            value={current?.[1] ?? null}
            onChange={write}
            options={options}
            label={label}
            locale={localized ? current?.[0] : contentLocale}
            dir={dirProps.dir}
          />
          {realtimeUnavailable && !localized && <CoEditUnavailableNote />}
          </>
          )}
        </Suspense>
      )}
    </div>
  );
};
