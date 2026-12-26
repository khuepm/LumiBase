import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { Download, Plus, Save, Trash2, Upload, X } from 'lucide-react';
import { useState } from 'react';
import type { TranslationResource } from '@lumibase/sdk';
import { getApiClient } from '@/lib/api';
import { cn } from '@/lib/cn';
import { initI18n } from '@/lib/i18n';
import { useSiteLanguages } from '@/modules/content/use-site-locales';
import { useLanguagesT } from '@/modules/settings/languages-i18n';
import { ContentMatrix } from './content-matrix';

/**
 * Translations Module
 * Manages translation strings across UI, field, and content namespaces.
 */
export function TranslationsPage() {
  const { t } = useTranslation();
  const client = getApiClient();
  const qc = useQueryClient();

  const [activeTab, setActiveTab] = useState<'ui' | 'field' | 'content'>('ui');
  // Strings (the key/value table below) or the item × language matrix (#1164 LM8).
  const [view, setView] = useState<'strings' | 'matrix'>('strings');
  const languagesT = useLanguagesT();
  const { locales: supportedLangs, defaultLanguage, isLoaded: languagesLoaded } = useSiteLanguages();
  // No language is assumed: the list opens on the site's default language once
  // the registry is read, and the editor's own pick wins after that.
  const [pickedLang, setLang] = useState<string | null>(null);
  const lang = pickedLang ?? defaultLanguage ?? '';

  // "Missing only" lists the strings this language still lacks (#1164 LM10).
  const [missingOnly, setMissingOnly] = useState(false);
  const [translating, setTranslating] = useState<string | null>(null);
  const translationsQuery = useQuery({
    queryKey: ['translations', activeTab, lang, missingOnly ? 'missing' : 'all'],
    queryFn: async () =>
      (await client.translations.list(missingOnly ? { namespace: activeTab, missing: lang } : { namespace: activeTab, language: lang })).data,
    enabled: lang !== '',
  });

  const translations = translationsQuery.data ?? [];
  const [editing, setEditing] = useState<TranslationResource | null>(null);
  const [creating, setCreating] = useState(false);

  const deleteMutation = useMutation({
    mutationFn: (id: string) => client.translations.delete(id),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['translations', activeTab, lang] });
      // Re-init i18n to fetch fresh keys
      initI18n();
    },
  });

  return (
    <div className="mx-auto max-w-6xl space-y-6 p-6">
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-4">
          <h1 className="text-2xl font-semibold">{t('translations_title', 'Translations')}</h1>
          <div role="tablist" aria-label={t('translations_title', 'Translations')} className="flex items-center gap-1 rounded-md border p-0.5">
            {(['strings', 'matrix'] as const).map((key) => (
              <button
                key={key}
                type="button"
                role="tab"
                aria-selected={view === key}
                onClick={() => setView(key)}
                className={cn('rounded px-2.5 py-1 text-xs font-medium', view === key ? 'bg-primary/10 text-foreground' : 'text-muted-foreground hover:text-foreground')}
              >
                {languagesT(key === 'strings' ? 'matrix.tabStrings' : 'matrix.tabMatrix')}
              </button>
            ))}
          </div>
        </div>
        <div className={cn('flex items-center gap-3', view === 'matrix' && 'hidden')}>
          <select
            value={lang}
            onChange={(e) => setLang(e.target.value)}
            className="rounded-md border bg-background px-3 py-1.5 text-sm outline-none"
          >
            {supportedLangs.length === 0 && (
              <option value="" disabled>
                {languagesLoaded ? 'No languages' : 'Loading…'}
              </option>
            )}
            {supportedLangs.map((l) => (
              <option key={l} value={l}>{l.toUpperCase()}</option>
            ))}
          </select>
          <label className="flex items-center gap-1.5 text-sm text-muted-foreground">
            <input type="checkbox" checked={missingOnly} onChange={(e) => setMissingOnly(e.target.checked)} />
            {languagesT('strings.missingOnly')}
          </label>
          <TranslationFileActions language={lang} sourceLanguage={defaultLanguage ?? ''} onImported={() => { qc.invalidateQueries({ queryKey: ['translations'] }); initI18n(); }} />
          <button
            type="button"
            onClick={() => setCreating(true)}
            className="inline-flex items-center gap-1 rounded-md bg-primary px-3 py-1.5 text-sm font-medium text-primary-foreground"
          >
            <Plus className="h-4 w-4" /> Add
          </button>
        </div>
      </div>

      {view === 'matrix' && <ContentMatrix />}

      {/* Tabs */}
      <div className={cn('flex items-center gap-1 border-b', view === 'matrix' && 'hidden')}>
        {(['ui', 'field', 'content'] as const).map((tab) => (
          <button
            key={tab}
            type="button"
            onClick={() => setActiveTab(tab)}
            className={cn(
              'border-b-2 px-4 py-2 text-sm font-medium capitalize transition-colors',
              activeTab === tab
                ? 'border-primary text-primary'
                : 'border-transparent text-muted-foreground hover:border-muted-foreground/30 hover:text-foreground',
            )}
          >
            {tab}
          </button>
        ))}
      </div>

      {/* List */}
      <div className={cn('rounded-xl border bg-background shadow-sm', view === 'matrix' && 'hidden')}>
        <table className="w-full text-sm">
          <thead className="border-b bg-muted/20 text-start text-xs uppercase text-muted-foreground">
            <tr>
              <th className="px-4 py-3">Key</th>
              <th className="px-4 py-3">Value</th>
              <th className="px-4 py-3">Status</th>
              <th className="w-24 px-4 py-3 text-end">Actions</th>
            </tr>
          </thead>
          <tbody>
            {translationsQuery.isLoading && (
              <tr><td colSpan={4} className="px-4 py-8 text-center text-muted-foreground">Loading…</td></tr>
            )}
            {!translationsQuery.isLoading && translations.length === 0 && (
              <tr><td colSpan={4} className="px-4 py-8 text-center text-muted-foreground">{missingOnly ? languagesT('strings.nothingMissing', { language: lang.toUpperCase() }) : 'No translations found.'}</td></tr>
            )}
            {translations.map((row) => (
              <tr key={row.id} className="border-b hover:bg-muted/10">
                <td className="px-4 py-2 font-mono text-xs">{row.key}</td>
                <td className="px-4 py-2">
                  {row.value}
                  {missingOnly && (
                    <span className="ms-2 rounded border px-1 py-0.5 text-[10px] uppercase text-muted-foreground" title={languagesT('strings.referenceTitle')}>
                      {row.language}
                    </span>
                  )}
                </td>
                <td className="px-4 py-2">
                  <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] uppercase">
                    {missingOnly ? 'missing' : row.status}
                  </span>
                </td>
                {missingOnly ? (
                <td className="px-4 py-2 text-end">
                  <button type="button" onClick={() => setTranslating(row.key)} className="text-xs text-primary hover:underline">
                    {languagesT('strings.translate')}
                  </button>
                </td>
                ) : (
                <td className="px-4 py-2 text-end">
                  <button
                    type="button"
                    onClick={() => setEditing(row)}
                    className="text-primary hover:underline text-xs me-3"
                  >
                    Edit
                  </button>
                  <button
                    type="button"
                    onClick={() => deleteMutation.mutate(row.id)}
                    className="text-destructive hover:opacity-80"
                  >
                    <Trash2 className="h-3.5 w-3.5 inline" />
                  </button>
                </td>
                )}
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {(creating || editing || translating !== null) && (
        <TranslationEditor
          resource={editing}
          initialKey={translating ?? undefined}
          namespace={activeTab}
          language={lang}
          onClose={() => { setCreating(false); setEditing(null); setTranslating(null); }}
          onSaved={() => {
            setCreating(false);
            setEditing(null);
            setTranslating(null);
            qc.invalidateQueries({ queryKey: ['translations', activeTab, lang] });
            initI18n();
          }}
        />
      )}
    </div>
  );
}

function TranslationEditor({
  resource,
  initialKey,
  namespace,
  language,
  onClose,
  onSaved,
}: {
  resource: TranslationResource | null;
  /** Translate this key: a blank or `missing` string may already exist, so the save is an upsert. */
  initialKey?: string;
  namespace: string;
  language: string;
  onClose: () => void;
  onSaved: () => void;
}) {
  const client = getApiClient();
  const [key, setKey] = useState(resource?.key ?? initialKey ?? '');
  const [value, setValue] = useState(resource?.value ?? '');

  const mutation = useMutation({
    mutationFn: async (): Promise<unknown> => {
      if (resource) {
        return client.translations.update(resource.id, { key, value });
      }
      if (initialKey !== undefined) {
        return client.translations.bulkUpsert([{ language, namespace, key, value, status: 'approved' }]);
      }
      return client.translations.create({ language, namespace, key, value });
    },
    onSuccess: onSaved,
  });

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 backdrop-blur-sm">
      <div className="w-full max-w-md rounded-xl border bg-background p-6 shadow-lg">
        <div className="mb-4 flex items-center justify-between">
          <h2 className="text-lg font-semibold">{resource ? 'Edit' : 'New'} Translation</h2>
          <button type="button" onClick={onClose} className="text-muted-foreground hover:text-foreground">
            <X className="h-5 w-5" />
          </button>
        </div>
        <div className="space-y-4">
          <div>
            <label className="mb-1 block text-xs font-medium text-muted-foreground">Key</label>
            <input
              value={key}
              onChange={(e) => setKey(e.target.value)}
              className="w-full rounded-md border bg-muted/20 px-3 py-2 text-sm font-mono outline-none focus:ring-1 focus:ring-primary"
            />
          </div>
          <div>
            <label className="mb-1 block text-xs font-medium text-muted-foreground">Value</label>
            <textarea
              value={value}
              onChange={(e) => setValue(e.target.value)}
              rows={3}
              className="w-full rounded-md border bg-muted/20 px-3 py-2 text-sm outline-none focus:ring-1 focus:ring-primary"
            />
          </div>
          <button
            type="button"
            onClick={() => mutation.mutate()}
            disabled={!key || !value || mutation.isPending}
            className="w-full rounded-md bg-primary px-4 py-2 font-medium text-primary-foreground disabled:opacity-50"
          >
            <Save className="me-2 h-4 w-4 inline" />
            {mutation.isPending ? 'Saving…' : 'Save'}
          </button>
        </div>
      </div>
    </div>
  );
}

/** The import format a file name stands for. XLIFF 1.2 and 2.0 are told apart by the server. */
export function importFormatOf(name: string): 'json' | 'csv' | 'xliff' {
  const lower = name.toLowerCase();
  if (lower.endsWith('.csv')) return 'csv';
  if (lower.endsWith('.xlf') || lower.endsWith('.xliff')) return 'xliff';
  return 'json';
}

const MIME: Record<string, string> = { csv: 'text/csv', json: 'application/json', xliff12: 'application/xliff+xml', xliff20: 'application/xliff+xml' };

/**
 * Export the site's strings as JSON or CSV, or the selected language as XLIFF
 * against the default language, and import a file of any of these (#1164 LM10, #1362).
 */
function TranslationFileActions({ language, sourceLanguage, onImported }: { language: string; sourceLanguage: string; onImported: () => void }) {
  const t = useLanguagesT();
  const client = getApiClient();
  const [message, setMessage] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);

  const exportMutation = useMutation({
    mutationFn: async (format: 'json' | 'csv' | 'xliff12' | 'xliff20') =>
      (await client.translations.export(format === 'json' || format === 'csv' ? { format } : { format, language })).data,
    onSuccess: (file) => {
      const url = URL.createObjectURL(new Blob([file.content], { type: MIME[file.format] ?? 'application/octet-stream' }));
      const link = document.createElement('a');
      link.href = url;
      link.download = file.filename;
      link.click();
      URL.revokeObjectURL(url);
      setMessage({ kind: 'ok', text: t('strings.exported', { count: file.count }) });
    },
    onError: () => setMessage({ kind: 'error', text: t('strings.exportError') }),
  });
  const importMutation = useMutation({
    mutationFn: async (file: File) =>
      (await client.translations.import({ format: importFormatOf(file.name), content: await file.text() })).data,
    onSuccess: (result) => {
      setMessage({ kind: 'ok', text: t('strings.imported', { created: result.created, updated: result.updated }) });
      onImported();
    },
    onError: (error) => setMessage({ kind: 'error', text: error instanceof Error && error.message ? error.message : t('strings.importError') }),
  });

  return (
    <div className="flex items-center gap-2">
      <button type="button" onClick={() => exportMutation.mutate('json')} disabled={exportMutation.isPending} className="inline-flex items-center gap-1 rounded-md border px-2.5 py-1.5 text-sm disabled:opacity-50">
        <Download aria-hidden className="h-4 w-4" /> {t('strings.exportJson')}
      </button>
      <button type="button" onClick={() => exportMutation.mutate('csv')} disabled={exportMutation.isPending} className="inline-flex items-center gap-1 rounded-md border px-2.5 py-1.5 text-sm disabled:opacity-50">
        <Download aria-hidden className="h-4 w-4" /> {t('strings.exportCsv')}
      </button>
      {(['xliff12', 'xliff20'] as const).map((format) => {
        // XLIFF pairs the selected language with the default one, so it needs another language.
        const unavailable = language === '' || language === sourceLanguage;
        return (
          <button
            key={format}
            type="button"
            onClick={() => exportMutation.mutate(format)}
            disabled={exportMutation.isPending || unavailable}
            title={unavailable ? t('strings.xliffNeedsLanguage') : t('strings.xliffTitle', { source: sourceLanguage, target: language })}
            className="inline-flex items-center gap-1 rounded-md border px-2.5 py-1.5 text-sm disabled:opacity-50"
          >
            <Download aria-hidden className="h-4 w-4" /> {t(format === 'xliff12' ? 'strings.exportXliff12' : 'strings.exportXliff20')}
          </button>
        );
      })}
      <label className={cn('inline-flex cursor-pointer items-center gap-1 rounded-md border px-2.5 py-1.5 text-sm', importMutation.isPending && 'opacity-50')}>
        <Upload aria-hidden className="h-4 w-4" /> {t('strings.import')}
        <input
          type="file"
          accept=".json,.csv,.xlf,.xliff,application/json,text/csv,application/xliff+xml"
          className="sr-only"
          disabled={importMutation.isPending}
          onChange={(e) => {
            const file = e.target.files?.[0];
            e.target.value = '';
            if (file) importMutation.mutate(file);
          }}
        />
      </label>
      {message && (
        <span role={message.kind === 'error' ? 'alert' : 'status'} className={cn('max-w-xs text-xs', message.kind === 'error' ? 'text-destructive' : 'text-muted-foreground')}>
          {message.text}
        </span>
      )}
    </div>
  );
}
