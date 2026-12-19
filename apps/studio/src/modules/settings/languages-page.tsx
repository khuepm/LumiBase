import { DndContext, KeyboardSensor, PointerSensor, closestCenter, useSensor, useSensors, type DragEndEvent } from '@dnd-kit/core';
import { SortableContext, arrayMove, sortableKeyboardCoordinates, useSortable, verticalListSortingStrategy } from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useRouterState } from '@tanstack/react-router';
import { ArrowDown, ArrowUp, GripVertical, Languages, Loader2, Plus, Trash2, X } from 'lucide-react';
import { useId, useMemo, useState } from 'react';
import type {
  LanguageCatalogEntryResource,
  LanguageCompletenessResource,
  LanguageRegistryResource,
  SiteLanguageResource,
} from '@lumibase/sdk';
import { getAdminBase } from '@/lib/admin-base';
import { getApiClient } from '@/lib/api';
import { cn } from '@/lib/cn';
import { SITE_LANGUAGES_QUERY_KEY, useSiteLanguages } from '@/modules/content/use-site-locales';
import { useLanguagesT, type LanguagesT } from './languages-i18n';

/**
 * Settings → Languages (epic #1164, LM3). Edits the site language registry
 * through `/api/v1/languages` (`client.languages`): add from a searchable
 * catalogue or by BCP-47 code, reorder by drag or by the arrow buttons,
 * enable/disable, pick the default, edit each fallback chain, remove.
 *
 * The server owns every rule (valid code, no fallback loop, default always
 * enabled, removal never deletes content); its refusal message is shown as is.
 * All calls go through `getApiClient()`, so the page works cross-origin and in
 * the desktop shell (native host contract C2).
 */

/** Structural check only, to decide whether to offer "add as custom". The server validates. */
const CODE_SHAPE = /^[a-z]{2,3}(-[a-z0-9]{2,8})*$/i;

const errorMessage = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** Catalogue entries matching `query` that are not registered yet. */
export function matchCatalog(
  catalog: readonly LanguageCatalogEntryResource[],
  registered: ReadonlySet<string>,
  query: string,
  limit = 8,
): LanguageCatalogEntryResource[] {
  const q = query.trim().toLowerCase();
  const free = catalog.filter((entry) => !registered.has(entry.code));
  if (!q) return free.slice(0, limit);
  const rank = (entry: LanguageCatalogEntryResource) => {
    const code = entry.code.toLowerCase();
    if (code === q) return 0;
    if (code.startsWith(q)) return 1;
    if (entry.name.toLowerCase().startsWith(q) || entry.nativeName.toLowerCase().startsWith(q)) return 2;
    if (entry.name.toLowerCase().includes(q) || entry.nativeName.toLowerCase().includes(q)) return 3;
    return -1;
  };
  return free
    .map((entry) => ({ entry, score: rank(entry) }))
    .filter((hit) => hit.score >= 0)
    .sort((a, b) => a.score - b.score)
    .slice(0, limit)
    .map((hit) => hit.entry);
}

interface RowProps {
  language: SiteLanguageResource;
  index: number;
  count: number;
  isDefault: boolean;
  defaultLanguage: string;
  /** Enabled languages this one may fall back to. */
  candidates: SiteLanguageResource[];
  completeness: LanguageCompletenessResource | undefined;
  canEdit: boolean;
  busy: boolean;
  t: LanguagesT;
  onPatch: (patch: Partial<Omit<SiteLanguageResource, 'code'>>) => void;
  onMove: (delta: -1 | 1) => void;
  onDefault: () => void;
  onRemove: () => void;
}

function LanguageRow(props: RowProps) {
  const { language, isDefault, canEdit, busy, t } = props;
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({
    id: language.code,
    disabled: !canEdit,
  });
  const [name, setName] = useState(language.name);
  const [nameFor, setNameFor] = useState(language.name);
  // The stored name changed under us (another save, a refetch): follow it.
  if (nameFor !== language.name) {
    setNameFor(language.name);
    setName(language.name);
  }
  const locked = !canEdit || busy;
  const free = props.candidates.filter((other) => !language.fallback.includes(other.code));
  const vars = { name: language.name, code: language.code };

  return (
    <li
      ref={setNodeRef}
      style={{ transform: CSS.Transform.toString(transform), transition, zIndex: isDragging ? 10 : undefined }}
      className={cn('grid gap-3 border-b px-3 py-3 last:border-b-0 md:grid-cols-[auto_minmax(0,1.4fr)_auto_auto_minmax(0,1.4fr)_minmax(0,1fr)_auto] md:items-center', isDragging && 'bg-muted/40')}
      data-testid={`language-row-${language.code}`}
    >
      <div className="flex items-center gap-1">
        <button
          type="button"
          className="cursor-grab rounded p-1 text-muted-foreground hover:bg-muted disabled:cursor-not-allowed disabled:opacity-40"
          aria-label={t('dragHandle', vars)}
          disabled={locked}
          {...attributes}
          {...listeners}
        >
          <GripVertical className="h-4 w-4" />
        </button>
        <button type="button" className="rounded p-1 text-muted-foreground hover:bg-muted disabled:opacity-40" aria-label={t('moveUp', vars)} disabled={locked || props.index === 0} onClick={() => props.onMove(-1)}>
          <ArrowUp className="h-4 w-4" />
        </button>
        <button type="button" className="rounded p-1 text-muted-foreground hover:bg-muted disabled:opacity-40" aria-label={t('moveDown', vars)} disabled={locked || props.index === props.count - 1} onClick={() => props.onMove(1)}>
          <ArrowDown className="h-4 w-4" />
        </button>
      </div>

      <div className="flex min-w-0 items-center gap-2">
        <span className="shrink-0 rounded-md border bg-muted/40 px-2 py-1 font-mono text-xs">{language.code}</span>
        <input
          aria-label={t('nameOf', vars)}
          className="min-w-0 flex-1 rounded-md border bg-background px-2 py-1 text-sm outline-none focus:border-primary disabled:opacity-60"
          value={name}
          disabled={locked}
          dir={language.direction}
          onChange={(e) => setName(e.target.value)}
          onBlur={() => {
            const next = name.trim();
            if (!next) setName(language.name);
            else if (next !== language.name) props.onPatch({ name: next });
          }}
        />
        {isDefault ? (
          <span className="shrink-0 rounded-full bg-primary/10 px-2 py-0.5 text-xs font-medium text-primary">{t('default')}</span>
        ) : (
          <button type="button" className="shrink-0 rounded-md border px-2 py-1 text-xs hover:bg-muted disabled:opacity-40" disabled={locked} onClick={props.onDefault}>
            {t('makeDefault')}
          </button>
        )}
      </div>

      <select
        aria-label={t('directionOf', vars)}
        className="rounded-md border bg-background px-2 py-1 text-sm disabled:opacity-60"
        value={language.direction}
        disabled={locked}
        onChange={(e) => props.onPatch({ direction: e.target.value as 'ltr' | 'rtl' })}
      >
        <option value="ltr">{t('direction.ltr')}</option>
        <option value="rtl">{t('direction.rtl')}</option>
      </select>

      <label className="flex items-center gap-2 text-sm" title={isDefault ? t('defaultLocked') : t('enabledHint')}>
        <input
          type="checkbox"
          aria-label={t('enabledOf', vars)}
          checked={language.enabled}
          disabled={locked || isDefault}
          onChange={(e) => props.onPatch({ enabled: e.target.checked })}
        />
        <span className="md:hidden">{t('columns.enabled')}</span>
      </label>

      <div className="flex min-w-0 flex-wrap items-center gap-1 text-xs">
        {language.fallback.map((target) => (
          <span key={target} className="inline-flex items-center gap-1 rounded-full border bg-muted/40 px-2 py-0.5 font-mono">
            {target}
            <button type="button" aria-label={t('fallback.removeOne', { ...vars, target })} disabled={locked} className="rounded-full hover:bg-muted disabled:opacity-40" onClick={() => props.onPatch({ fallback: language.fallback.filter((code) => code !== target) })}>
              <X className="h-3 w-3" />
            </button>
          </span>
        ))}
        {!isDefault && !language.fallback.includes(props.defaultLanguage) && (
          <span className="text-muted-foreground">
            {language.fallback.length === 0 ? t('fallback.none') : t('fallback.implicit', { code: props.defaultLanguage })}
          </span>
        )}
        {!isDefault && (
          <select
            aria-label={t('fallback.addFor', vars)}
            className="rounded-md border bg-background px-1 py-0.5 disabled:opacity-60"
            value=""
            disabled={locked}
            onChange={(e) => e.target.value && props.onPatch({ fallback: [...language.fallback, e.target.value] })}
          >
            <option value="">{t('fallback.add')}</option>
            {free.length === 0 && (
              <option value="__none" disabled>
                {t('fallback.empty')}
              </option>
            )}
            {free.map((other) => (
              <option key={other.code} value={other.code}>
                {other.code} · {other.name}
              </option>
            ))}
          </select>
        )}
      </div>

      <div className="min-w-0 text-xs text-muted-foreground">
        {props.completeness &&
          (props.completeness.total === 0 ? (
            t('completeness.nothing')
          ) : (
            <div className="space-y-1">
              <div
                role="progressbar"
                aria-label={t('completeness.label', vars)}
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={props.completeness.percent}
                className="h-1.5 w-full overflow-hidden rounded-full bg-muted"
              >
                <div className="h-full rounded-full bg-primary" style={{ width: `${props.completeness.percent}%` }} />
              </div>
              <span>{t('completeness.value', { percent: props.completeness.percent, filled: props.completeness.filled, total: props.completeness.total })}</span>
            </div>
          ))}
      </div>

      <button
        type="button"
        aria-label={t('remove', vars)}
        title={isDefault ? t('defaultLocked') : undefined}
        className="justify-self-end rounded p-1 text-muted-foreground hover:bg-destructive/10 hover:text-destructive disabled:opacity-40"
        disabled={locked || isDefault}
        onClick={props.onRemove}
      >
        <Trash2 className="h-4 w-4" />
      </button>
    </li>
  );
}

function RemoveDialog(props: { language: SiteLanguageResource; t: LanguagesT; pending: boolean; onCancel: () => void; onConfirm: () => void }) {
  const { language, t } = props;
  const titleId = useId();
  const usage = useQuery({
    queryKey: ['languages', 'usage', language.code],
    queryFn: async () => (await getApiClient().languages.usage(language.code)).data,
    staleTime: 0,
    gcTime: 0,
  });
  const used = usage.data && (usage.data.items > 0 || usage.data.strings > 0);
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40" role="dialog" aria-modal="true" aria-labelledby={titleId}>
      <div className="w-full max-w-md space-y-3 rounded-lg border bg-background p-5 shadow-lg">
        <h2 id={titleId} className="text-base font-semibold">
          {t('removeDialog.title', { name: language.name })}
        </h2>
        {usage.isPending && <p className="text-sm text-muted-foreground">{t('removeDialog.counting')}</p>}
        {usage.isError && <p className="text-sm text-destructive" role="alert">{errorMessage(usage.error)}</p>}
        {usage.data && !used && <p className="text-sm">{t('removeDialog.unused')}</p>}
        {usage.data && used && (
          <>
            <p className="text-sm font-medium">{t('removeDialog.used', { items: usage.data.items, strings: usage.data.strings })}</p>
            <p className="text-sm text-muted-foreground">{t('removeDialog.kept')}</p>
          </>
        )}
        <div className="flex justify-end gap-2 pt-2">
          <button type="button" className="rounded-md border px-3 py-1.5 text-sm" onClick={props.onCancel}>
            {t('removeDialog.cancel')}
          </button>
          <button
            type="button"
            className="rounded-md bg-destructive px-3 py-1.5 text-sm font-medium text-destructive-foreground disabled:opacity-50"
            disabled={!usage.data || props.pending}
            onClick={props.onConfirm}
          >
            {t('removeDialog.confirm')}
          </button>
        </div>
      </div>
    </div>
  );
}

function AddLanguage(props: { registered: ReadonlySet<string>; t: LanguagesT; disabled: boolean; onAdd: (code: string) => void }) {
  const { t } = props;
  const inputId = useId();
  const [query, setQuery] = useState('');
  const catalog = useQuery({
    queryKey: ['languages', 'catalog'],
    queryFn: async () => (await getApiClient().languages.catalog()).data,
    staleTime: Infinity,
  });
  const entries = catalog.data ?? [];
  const matches = useMemo(() => matchCatalog(entries, props.registered, query), [entries, props.registered, query]);
  const typed = query.trim();
  const isCustom =
    CODE_SHAPE.test(typed) &&
    !entries.some((entry) => entry.code.toLowerCase() === typed.toLowerCase()) &&
    ![...props.registered].some((code) => code.toLowerCase() === typed.toLowerCase());
  const add = (code: string) => {
    props.onAdd(code);
    setQuery('');
  };

  return (
    <section className="space-y-2 rounded-xl border bg-background p-4 shadow-sm">
      <h2 className="text-sm font-semibold">{t('add.title')}</h2>
      <label htmlFor={inputId} className="block text-xs text-muted-foreground">
        {t('add.search')}
      </label>
      <input
        id={inputId}
        className="w-full rounded-md border bg-background px-3 py-1.5 text-sm outline-none focus:border-primary disabled:opacity-60"
        placeholder={t('add.placeholder')}
        value={query}
        disabled={props.disabled}
        autoComplete="off"
        onChange={(e) => setQuery(e.target.value)}
        onKeyDown={(e) => {
          if (e.key !== 'Enter') return;
          e.preventDefault();
          const first = matches[0];
          if (first) add(first.code);
          else if (isCustom) add(typed);
        }}
      />
      <ul className="divide-y rounded-md border text-sm" aria-label={t('add.title')}>
        {matches.map((entry) => (
          <li key={entry.code}>
            <button type="button" className="flex w-full items-center gap-2 px-3 py-1.5 text-start hover:bg-muted disabled:opacity-50" aria-label={`${entry.nativeName} (${entry.code})`} disabled={props.disabled} onClick={() => add(entry.code)}>
              <Plus className="h-3.5 w-3.5 text-muted-foreground" />
              <span className="font-mono text-xs">{entry.code}</span>
              <span>{entry.nativeName}</span>
              {entry.nativeName !== entry.name && <span className="text-muted-foreground">{entry.name}</span>}
            </button>
          </li>
        ))}
        {isCustom && (
          <li>
            <button type="button" className="flex w-full items-center gap-2 px-3 py-1.5 text-start hover:bg-muted disabled:opacity-50" disabled={props.disabled} onClick={() => add(typed)}>
              <Plus className="h-3.5 w-3.5 text-muted-foreground" />
              {t('add.custom', { code: typed })}
            </button>
          </li>
        )}
        {matches.length === 0 && !isCustom && (
          <li className="px-3 py-1.5 text-muted-foreground" aria-disabled="true">
            {catalog.isPending ? t('loading') : typed ? t('add.noMatch') : t('add.allAdded')}
          </li>
        )}
      </ul>
    </section>
  );
}

export function LanguagesSettingsPage() {
  const t = useLanguagesT();
  const qc = useQueryClient();
  const client = getApiClient();
  const { location } = useRouterState();
  const { registry, languages, defaultLanguage, isLoaded, isError } = useSiteLanguages();
  const [error, setError] = useState<string | null>(null);
  const [added, setAdded] = useState<string | null>(null);
  const [removing, setRemoving] = useState<SiteLanguageResource | null>(null);

  const me = useQuery({ queryKey: ['permissions', 'me'], queryFn: async () => (await client.permissions.me()).data });
  const canEdit = me.data?.admin === true;
  const completeness = useQuery({
    queryKey: ['languages', 'completeness'],
    queryFn: async () => (await client.languages.completeness()).data,
    enabled: canEdit,
  });
  const completenessByCode = new Map((completeness.data ?? []).map((row) => [row.code, row]));

  const write = useMutation({
    mutationFn: (run: () => Promise<{ data: LanguageRegistryResource }>) => run(),
    onMutate: () => setError(null),
    onSuccess: (res) => {
      qc.setQueryData(SITE_LANGUAGES_QUERY_KEY, res.data);
      void qc.invalidateQueries({ queryKey: ['languages', 'completeness'] });
    },
    onError: (err) => setError(t('saveError', { message: errorMessage(err) })),
  });

  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 5 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );
  const codes = languages.map((language) => language.code);
  const reorder = (next: string[]) => {
    // Show the new order at once; the server answer (or the refetch after a refusal) settles it.
    if (registry) {
      const byCode = new Map(languages.map((language) => [language.code, language]));
      qc.setQueryData(SITE_LANGUAGES_QUERY_KEY, { ...registry, languages: next.map((code) => byCode.get(code)!) });
    }
    write.mutate(() => client.languages.reorder(next), {
      onError: () => void qc.invalidateQueries({ queryKey: SITE_LANGUAGES_QUERY_KEY }),
    });
  };
  const onDragEnd = (event: DragEndEvent) => {
    const { active, over } = event;
    if (!over || active.id === over.id) return;
    reorder(arrayMove(codes, codes.indexOf(String(active.id)), codes.indexOf(String(over.id))));
  };

  if (!isLoaded) {
    return (
      <div className="flex items-center gap-2 p-6 text-sm text-muted-foreground">
        <Loader2 className="h-4 w-4 animate-spin" /> {t('loading')}
      </div>
    );
  }
  if (isError || !registry || !defaultLanguage) {
    return (
      <p className="p-6 text-sm text-destructive" role="alert">
        {t('loadError')}
      </p>
    );
  }

  const enabled = languages.filter((language) => language.enabled);
  const adminBase = getAdminBase(location.pathname);

  return (
    <div className="mx-auto max-w-5xl space-y-6 p-6">
      <header className="space-y-1">
        <h1 className="flex items-center gap-2 text-2xl font-semibold">
          <Languages className="h-6 w-6" /> {t('title')}
        </h1>
        <p className="text-sm text-muted-foreground">{t('intro')}</p>
        {me.isSuccess && !canEdit && <p className="text-sm text-muted-foreground">{t('readOnly')}</p>}
      </header>

      {error && (
        <p className="rounded-md border border-destructive/40 bg-destructive/5 px-3 py-2 text-sm text-destructive" role="alert">
          {error}
        </p>
      )}
      {added && (
        <p className="rounded-md border bg-muted/30 px-3 py-2 text-sm" role="status" data-testid="language-added">
          {t('added', { name: added })}{' '}
          <a className="text-primary hover:underline" href={`${adminBase}/settings/locale-generator`}>
            {t('addedGenerate')}
          </a>
        </p>
      )}

      <section className="rounded-xl border bg-background shadow-sm">
        <div className="hidden border-b px-3 py-2 text-xs font-medium uppercase text-muted-foreground md:grid md:grid-cols-[auto_minmax(0,1.4fr)_auto_auto_minmax(0,1.4fr)_minmax(0,1fr)_auto] md:gap-3" aria-hidden="true">
          <span className="w-[5.5rem]" />
          <span>{t('columns.language')}</span>
          <span>{t('columns.direction')}</span>
          <span>{t('columns.enabled')}</span>
          <span>{t('columns.fallback')}</span>
          <span>{t('columns.completeness')}</span>
          <span className="w-6" />
        </div>
        <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={onDragEnd}>
          <SortableContext items={codes} strategy={verticalListSortingStrategy}>
            <ul aria-label={t('title')}>
              {languages.map((language, index) => (
                <LanguageRow
                  key={language.code}
                  language={language}
                  index={index}
                  count={languages.length}
                  isDefault={language.code === defaultLanguage}
                  defaultLanguage={defaultLanguage}
                  candidates={enabled.filter((other) => other.code !== language.code)}
                  completeness={completenessByCode.get(language.code)}
                  canEdit={canEdit}
                  busy={write.isPending}
                  t={t}
                  onPatch={(patch) => write.mutate(() => client.languages.update(language.code, patch))}
                  onMove={(delta) => reorder(arrayMove(codes, index, index + delta))}
                  onDefault={() => write.mutate(() => client.languages.setDefault(language.code))}
                  onRemove={() => setRemoving(language)}
                />
              ))}
            </ul>
          </SortableContext>
        </DndContext>
      </section>

      {canEdit && (
        <AddLanguage
          registered={new Set(codes)}
          t={t}
          disabled={write.isPending}
          onAdd={(code) => {
            setAdded(null);
            write.mutate(() => client.languages.add({ code }), {
              onSuccess: (res) => {
                const before = new Set(codes);
                const created = res.data.languages.find((language) => !before.has(language.code));
                if (created) setAdded(created.name);
              },
            });
          }}
        />
      )}

      {removing && (
        <RemoveDialog
          language={removing}
          t={t}
          pending={write.isPending}
          onCancel={() => setRemoving(null)}
          onConfirm={() => {
            const code = removing.code;
            setRemoving(null);
            write.mutate(() => client.languages.remove(code, { confirm: true }));
          }}
        />
      )}
    </div>
  );
}
