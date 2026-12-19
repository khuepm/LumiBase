import { AlertTriangle, Check, Loader2, RotateCcw, Sparkles, X } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import type { FieldResource, SiteLanguageResource } from '@lumibase/sdk';
import { getApiClient } from '@/lib/api';
import { useLanguagesT } from '../settings/languages-i18n';
import { allTranslatableFields } from './translatable-fields';

/**
 * "Translate with AI" (#1164 LM11): translate the translatable fields of the
 * item being edited from one language into others. One request per target
 * language, so each can fail, be retried or be cancelled on its own. Results
 * go into the form's draft; nothing is saved until the editor saves the item.
 */

type Draft = Record<string, unknown>;
type RunState = { status: 'running' } | { status: 'done'; fields: number } | { status: 'failed'; message: string } | { status: 'cancelled' };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Whether `value[language]` holds something worth translating or keeping. */
export function hasLanguageValue(value: unknown, language: string): boolean {
  if (!isRecord(value)) return false;
  const entry = value[language];
  if (entry === null || entry === undefined) return false;
  return typeof entry === 'string' ? entry.trim().length > 0 : true;
}

/** Source values of the chosen fields; with `onlyEmpty`, fields the target already has are left out. */
export function sourceValuesFor(draft: Draft, fields: string[], from: string, to: string, onlyEmpty: boolean): Draft {
  const out: Draft = {};
  for (const name of fields) {
    const value = draft[name];
    if (!hasLanguageValue(value, from)) continue;
    if (onlyEmpty && hasLanguageValue(value, to)) continue;
    out[name] = (value as Record<string, unknown>)[from];
  }
  return out;
}

/** The draft with one language's translated values merged in. */
export function applyTranslatedValues(draft: Draft, to: string, values: Draft): Draft {
  const next: Draft = { ...draft };
  for (const [name, value] of Object.entries(values)) {
    next[name] = { ...(isRecord(draft[name]) ? (draft[name] as Record<string, unknown>) : {}), [to]: value };
  }
  return next;
}

function failureMessage(err: unknown, fallback: string): string {
  return (err as { body?: { errors?: Array<{ message?: string }> } })?.body?.errors?.[0]?.message ?? fallback;
}

export function TranslateWithAiButton(props: {
  collection: string;
  fields: FieldResource[];
  draft: Draft;
  onApply: (update: (draft: Draft) => Draft) => void;
  languages: SiteLanguageResource[];
  defaultLanguage: string | null;
  /** Languages this user may write; others are shown but cannot be picked. Absent or `null`: all. */
  writableLanguages?: readonly string[] | null;
  /** Called with the values a language received, so the editor can mark them as machine translated on save. */
  onTranslated?: (language: string, values: Draft) => void;
  disabled?: boolean;
}) {
  const t = useLanguagesT();
  const [open, setOpen] = useState(false);
  if (props.languages.length < 2 || allTranslatableFields(props.fields).length === 0) return null;
  return (
    <>
      <button
        type="button"
        disabled={props.disabled}
        onClick={() => setOpen(true)}
        className="flex items-center gap-1.5 rounded-md border bg-background px-2 py-1 text-xs font-medium hover:bg-accent disabled:opacity-50"
        data-translate-with-ai
      >
        <Sparkles aria-hidden className="h-3.5 w-3.5" />
        {t('ai.button')}
      </button>
      {open && <TranslateWithAiDialog {...props} onClose={() => setOpen(false)} />}
    </>
  );
}

export function TranslateWithAiDialog({
  collection,
  fields,
  draft,
  onApply,
  languages,
  defaultLanguage,
  writableLanguages,
  onTranslated,
  onClose,
}: Omit<Parameters<typeof TranslateWithAiButton>[0], 'disabled'> & { onClose: () => void }) {
  const t = useLanguagesT();
  const client = getApiClient();
  const translatable = useMemo(() => allTranslatableFields(fields), [fields]);
  const codes = languages.map((l) => l.code);
  const [from, setFrom] = useState(() => (defaultLanguage && codes.includes(defaultLanguage) ? defaultLanguage : codes[0]!));
  const canWrite = (code: string) => !writableLanguages || writableLanguages.includes(code);
  const sourceFields = translatable.filter((f) => hasLanguageValue(draft[f.name], from));
  const [targets, setTargets] = useState<string[]>(() => codes.filter((c) => c !== from && canWrite(c)));
  const [picked, setPicked] = useState<string[] | null>(null);
  const [onlyEmpty, setOnlyEmpty] = useState(true);
  const [runs, setRuns] = useState<Record<string, RunState>>({});
  const controllers = useRef(new Map<string, AbortController>());
  const draftRef = useRef(draft);
  draftRef.current = draft;

  const chosenFields = (picked ?? sourceFields.map((f) => f.name)).filter((name) => sourceFields.some((f) => f.name === name));
  const chosenTargets = targets.filter((c) => c !== from && canWrite(c));
  const running = Object.values(runs).some((r) => r.status === 'running');

  // Leaving the dialog stops what is still in flight.
  useEffect(() => {
    const live = controllers.current;
    return () => {
      for (const controller of live.values()) controller.abort();
    };
  }, []);

  const translateInto = async (to: string) => {
    const values = sourceValuesFor(draftRef.current, chosenFields, from, to, onlyEmpty);
    if (Object.keys(values).length === 0) {
      setRuns((prev) => ({ ...prev, [to]: { status: 'done', fields: 0 } }));
      return;
    }
    const controller = new AbortController();
    controllers.current.set(to, controller);
    setRuns((prev) => ({ ...prev, [to]: { status: 'running' } }));
    try {
      const res = await client.tm.translateItem({ collection, from, to, values }, { signal: controller.signal });
      const translated = res.data.values;
      onApply((current) => applyTranslatedValues(current, to, translated));
      onTranslated?.(to, translated);
      setRuns((prev) => ({ ...prev, [to]: { status: 'done', fields: Object.keys(translated).length } }));
    } catch (err) {
      setRuns((prev) => ({
        ...prev,
        [to]: controller.signal.aborted ? { status: 'cancelled' } : { status: 'failed', message: failureMessage(err, t('ai.failed')) },
      }));
    } finally {
      controllers.current.delete(to);
    }
  };

  const start = () => {
    setRuns({});
    for (const to of chosenTargets) void translateInto(to);
  };
  const cancel = () => {
    for (const controller of controllers.current.values()) controller.abort();
  };

  const toggle = (list: string[], value: string) => (list.includes(value) ? list.filter((v) => v !== value) : [...list, value]);
  const nameOf = (code: string) => languages.find((l) => l.code === code)?.name ?? code;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4">
      <div role="dialog" aria-modal="true" aria-label={t('ai.title')} className="w-full max-w-lg rounded-lg border border-border bg-background p-5 shadow-xl">
        <div className="mb-3 flex items-start justify-between">
          <div className="flex items-center gap-2 text-sm font-semibold">
            <Sparkles aria-hidden className="h-4 w-4" />
            {t('ai.title')}
          </div>
          <button type="button" onClick={onClose} aria-label={t('ai.close')} className="text-muted-foreground hover:text-foreground">
            <X className="h-4 w-4" />
          </button>
        </div>
        <p className="mb-4 text-xs text-muted-foreground">{t('ai.intro')}</p>

        <label className="mb-3 block text-xs font-medium">
          {t('ai.from')}
          <select
            value={from}
            disabled={running}
            onChange={(e) => {
              setFrom(e.target.value);
              setPicked(null);
              setRuns({});
            }}
            className="mt-1 block w-full rounded-md border bg-background px-2 py-1.5 text-sm"
          >
            {languages.map((l) => (
              <option key={l.code} value={l.code}>
                {l.name} ({l.code})
              </option>
            ))}
          </select>
        </label>

        <fieldset className="mb-3">
          <legend className="mb-1 text-xs font-medium">{t('ai.to')}</legend>
          <ul className="space-y-1">
            {languages
              .filter((l) => l.code !== from)
              .map((l) => {
                const run = runs[l.code];
                const writable = canWrite(l.code);
                return (
                  <li key={l.code} className="flex items-center gap-2 text-xs" data-ai-target={l.code}>
                    <label className="flex flex-1 items-center gap-1.5">
                      <input
                        type="checkbox"
                        checked={writable && targets.includes(l.code)}
                        disabled={!writable || running}
                        onChange={() => setTargets((prev) => toggle(prev, l.code))}
                      />
                      {l.name} <span className="uppercase text-muted-foreground">{l.code}</span>
                      {!writable && <span className="text-muted-foreground">{t('ai.notWritable')}</span>}
                    </label>
                    {run?.status === 'running' && (
                      <span className="flex items-center gap-1 text-muted-foreground">
                        <Loader2 aria-hidden className="h-3.5 w-3.5 animate-spin" />
                        {t('ai.running')}
                      </span>
                    )}
                    {run?.status === 'done' && (
                      <span className="flex items-center gap-1 text-green-600">
                        <Check aria-hidden className="h-3.5 w-3.5" />
                        {run.fields === 0 ? t('ai.nothingToDo') : t('ai.done', { count: run.fields })}
                      </span>
                    )}
                    {run?.status === 'cancelled' && <span className="text-muted-foreground">{t('ai.cancelled')}</span>}
                    {run?.status === 'failed' && (
                      <span className="flex items-center gap-1 text-destructive" role="alert">
                        <AlertTriangle aria-hidden className="h-3.5 w-3.5" />
                        {run.message}
                      </span>
                    )}
                    {(run?.status === 'failed' || run?.status === 'cancelled') && (
                      <button
                        type="button"
                        onClick={() => void translateInto(l.code)}
                        className="flex items-center gap-1 rounded border px-1.5 py-0.5 hover:bg-accent"
                      >
                        <RotateCcw aria-hidden className="h-3 w-3" />
                        {t('ai.retry', { name: nameOf(l.code) })}
                      </button>
                    )}
                  </li>
                );
              })}
          </ul>
        </fieldset>

        <fieldset className="mb-3">
          <legend className="mb-1 text-xs font-medium">{t('ai.fields')}</legend>
          {sourceFields.length === 0 ? (
            <p className="text-xs text-muted-foreground">{t('ai.noSource', { name: nameOf(from) })}</p>
          ) : (
            <ul className="flex flex-wrap gap-x-4 gap-y-1">
              {sourceFields.map((f) => (
                <li key={f.name}>
                  <label className="flex items-center gap-1.5 text-xs">
                    <input
                      type="checkbox"
                      checked={chosenFields.includes(f.name)}
                      disabled={running}
                      onChange={() => setPicked(toggle(chosenFields, f.name))}
                    />
                    {f.label ?? f.name}
                  </label>
                </li>
              ))}
            </ul>
          )}
        </fieldset>

        <label className="mb-4 flex items-center gap-1.5 text-xs">
          <input type="checkbox" checked={onlyEmpty} disabled={running} onChange={(e) => setOnlyEmpty(e.target.checked)} />
          {t('ai.onlyEmpty')}
        </label>

        <div className="flex items-center justify-between gap-2">
          <p className="text-xs text-muted-foreground">{t('ai.notSaved')}</p>
          <div className="flex gap-2">
            {running ? (
              <button type="button" onClick={cancel} className="rounded-md border px-3 py-1.5 text-xs font-medium hover:bg-accent">
                {t('ai.cancel')}
              </button>
            ) : (
              <button
                type="button"
                onClick={start}
                disabled={chosenTargets.length === 0 || chosenFields.length === 0}
                className="rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground disabled:opacity-50"
              >
                {t('ai.translate')}
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
