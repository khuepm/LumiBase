import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { GitMerge, Undo2 } from 'lucide-react';
import { useEffect, useState } from 'react';
import { getApiClient } from '@/lib/api';
import { cn } from '@/lib/cn';
import type { ApplyResult, FieldChangeView, MergePlan, MergePlanItem, MergeResolutions, MergeRunView, Resolution } from './environments-api';

/**
 * Three-way merge of an environment into its origin, and undo (#853 Phase E,
 * task 10). Fields only one side changed merge on their own; each field both
 * sides changed is shown as Base / Origin / Environment and needs a choice
 * before anything is written — the server refuses the whole run (422) while
 * one is left open. A merge run can be undone item by item as long as nobody
 * edited the item since; a schema promote never can.
 */

const QUIET = new Set(['unchanged', 'origin-only']);
const itemKey = (i: { collection: string; itemId: string }) => `${i.collection}/${i.itemId}`;

export function errorMessage(err: unknown): string {
  const body = (err as { body?: { errors?: Array<{ code?: string; message?: string }> } })?.body;
  const first = body?.errors?.[0];
  if (first) return `${first.code ?? 'ERROR'}: ${first.message ?? ''}`;
  return err instanceof Error ? err.message : 'Request failed.';
}

const countsText = (counts: Record<string, number>) =>
  Object.entries(counts)
    .map(([k, v]) => `${v} ${k}`)
    .join(' · ');

/**
 * What an applying promote or merge answered. A small run finished in the
 * request (counts); a large one answered 202 and continues in the background,
 * so its run is polled until it ends (#853 B1).
 */
export function ApplyOutcome({ base, result, onDone }: { base: string; result: ApplyResult; onDone?: () => void }) {
  const client = getApiClient();
  const runId = result.async ? result.mergeRunId : undefined;
  const run = useQuery({
    queryKey: ['environment-merge-run', base, runId],
    enabled: !!runId,
    queryFn: async () => (await client.rawRequest<MergeRunView>(`${base}/merge-runs/${encodeURIComponent(runId!)}`)).data,
    refetchInterval: (q) => (q.state.data && q.state.data.status !== 'running' ? false : 2000),
  });
  const finished = !!run.data && run.data.status !== 'running';
  useEffect(() => {
    if (finished) onDone?.();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [finished]);

  if (!result.async) return result.counts ? <p className="text-xs text-muted-foreground">{countsText(result.counts)}</p> : null;
  const progress = run.data?.progress ?? result.progress;
  if (!finished) {
    return (
      <p role="status" className="text-xs text-muted-foreground">
        Applying in the background{progress ? `: ${progress.done} / ${progress.total} items` : '…'} You can leave this page; the run continues.
      </p>
    );
  }
  if (run.data!.status === 'failed') {
    return <p role="alert" className="text-xs text-destructive">The run stopped: {run.data!.error ?? 'failed'}. Items written before it stopped are listed in the run history.</p>;
  }
  return <p className="text-xs text-muted-foreground">{countsText(run.data!.counts)}</p>;
}

function show(value: unknown): string {
  if (value === undefined || value === null) return '—';
  if (typeof value === 'string') return value;
  return JSON.stringify(value, null, 1);
}

function ValueCell({ change, side }: { change: FieldChangeView; side: 'base' | 'origin' | 'env' }) {
  if (change.redacted) {
    return <span className="italic text-muted-foreground">{change.redacted === 'encrypted' ? '[encrypted]' : '[hidden]'}</span>;
  }
  return <span className="whitespace-pre-wrap break-words font-mono">{show(change[side])}</span>;
}

function ConflictRow({
  change,
  value,
  onChange,
}: {
  change: FieldChangeView;
  value: Resolution | undefined;
  onChange: (r: Resolution | undefined) => void;
}) {
  const custom = value && typeof value === 'object' ? value : null;
  const [draft, setDraft] = useState(custom ? JSON.stringify(custom.custom) : '');
  const [draftError, setDraftError] = useState<string | null>(null);
  const name = `${change.key}-resolution`;
  return (
    <tr className="border-t align-top">
      <td className="py-1 pe-2 font-mono">
        {change.key}
        {change.reason && change.reason !== 'BOTH_CHANGED' && <div className="font-sans text-amber-700 dark:text-amber-300">{change.reason}</div>}
      </td>
      <td className="py-1 pe-2 text-muted-foreground">
        <ValueCell change={change} side="base" />
      </td>
      <td className={cn('py-1 pe-2', value === 'origin' && 'bg-emerald-500/10')}>
        <label className="flex items-start gap-1">
          <input type="radio" name={name} checked={value === 'origin'} onChange={() => onChange('origin')} aria-label={`Keep origin for ${change.key}`} />
          <ValueCell change={change} side="origin" />
        </label>
      </td>
      <td className={cn('py-1 pe-2', value === 'environment' && 'bg-emerald-500/10')}>
        <label className="flex items-start gap-1">
          <input type="radio" name={name} checked={value === 'environment'} onChange={() => onChange('environment')} aria-label={`Take environment for ${change.key}`} />
          <ValueCell change={change} side="env" />
        </label>
      </td>
      <td className="py-1">
        {change.redacted ? (
          <span className="text-muted-foreground">—</span>
        ) : (
          <div className="space-y-1">
            <label className="flex items-center gap-1">
              <input
                type="radio"
                name={name}
                checked={!!custom}
                onChange={() => {
                  try {
                    onChange({ custom: draft.trim() ? JSON.parse(draft) : null });
                    setDraftError(null);
                  } catch {
                    setDraftError('Not valid JSON.');
                  }
                }}
                aria-label={`Custom value for ${change.key}`}
              />
              custom
            </label>
            <textarea
              value={draft}
              onChange={(e) => {
                setDraft(e.target.value);
                if (custom) {
                  try {
                    onChange({ custom: e.target.value.trim() ? JSON.parse(e.target.value) : null });
                    setDraftError(null);
                  } catch {
                    setDraftError('Not valid JSON.');
                  }
                }
              }}
              placeholder='"JSON value"'
              aria-label={`Custom JSON for ${change.key}`}
              className="h-12 w-full min-w-28 rounded border bg-background p-1 font-mono"
            />
            {draftError && <span className="text-destructive">{draftError}</span>}
          </div>
        )}
      </td>
    </tr>
  );
}

function ItemConflict({
  item,
  resolutions,
  setResolution,
}: {
  item: MergePlanItem;
  resolutions: Record<string, Resolution>;
  setResolution: (key: string, r: Resolution | undefined) => void;
}) {
  if (item.itemConflict) {
    const choice = resolutions.$item;
    return (
      <div className="space-y-1 text-xs">
        <p>
          {item.itemConflict === 'ENV_DELETED_ORIGIN_CHANGED'
            ? 'Deleted in the environment, but changed in the origin since the fork.'
            : 'Deleted in the origin, but changed in the environment. Deleted items cannot be brought back by a merge.'}
        </p>
        <label className="me-3 inline-flex items-center gap-1">
          <input type="radio" checked={choice === 'origin'} onChange={() => setResolution('$item', 'origin')} /> Keep the origin as it is
        </label>
        {item.itemConflict === 'ENV_DELETED_ORIGIN_CHANGED' && (
          <label className="inline-flex items-center gap-1">
            <input type="radio" checked={choice === 'environment'} onChange={() => setResolution('$item', 'environment')} /> Delete it in the origin
          </label>
        )}
      </div>
    );
  }
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-start text-xs">
        <thead className="text-muted-foreground">
          <tr>
            <th className="py-1 pe-2">Field</th>
            <th className="py-1 pe-2">Base</th>
            <th className="py-1 pe-2">Origin</th>
            <th className="py-1 pe-2">Environment</th>
            <th className="py-1">Custom</th>
          </tr>
        </thead>
        <tbody>
          {(item.conflicts ?? []).map((c) => (
            <ConflictRow key={c.key} change={c} value={resolutions[c.key]} onChange={(r) => setResolution(c.key, r)} />
          ))}
        </tbody>
      </table>
      {item.auto && item.auto.length > 0 && (
        <p className="mt-1 text-xs text-muted-foreground">Merged without asking: {item.auto.map((a) => a.key).join(', ')}</p>
      )}
    </div>
  );
}

export function MergePanel({ base }: { base: string }) {
  const client = getApiClient();
  const qc = useQueryClient();
  const [resolutions, setResolutions] = useState<MergeResolutions>({});

  const plan = useMutation({
    mutationFn: async () =>
      (await client.rawRequest<{ plan: MergePlan }>(`${base}/merge`, { method: 'POST', body: JSON.stringify({ dryRun: true }) })).data.plan,
  });
  const apply = useMutation({
    mutationFn: async () =>
      (
        await client.rawRequest<ApplyResult>(`${base}/merge`, {
          method: 'POST',
          body: JSON.stringify({ dryRun: false, resolutions }),
        })
      ).data,
    onSuccess: () => {
      setResolutions({});
      plan.mutate();
      void qc.invalidateQueries({ queryKey: ['environments'] });
      void qc.invalidateQueries({ queryKey: ['environment-merge-runs', base] });
    },
  });

  const items = (plan.data?.items ?? []).filter((i) => !QUIET.has(i.action));
  const conflicts = items.filter((i) => i.action === 'conflict' && (i.itemConflict || i.conflicts?.length));
  const resolvedFor = (i: MergePlanItem) => {
    const r = resolutions[itemKey(i)] ?? {};
    return i.itemConflict ? r.$item !== undefined : (i.conflicts ?? []).every((c) => r[c.key] !== undefined);
  };
  const open = conflicts.filter((i) => !resolvedFor(i)).length;
  const writable = items.some((i) => ['promote', 'create', 'delete', 'merge'].includes(i.action)) || conflicts.length > 0;

  const setResolution = (item: MergePlanItem) => (key: string, r: Resolution | undefined) =>
    setResolutions((prev) => {
      const k = itemKey(item);
      const next = { ...(prev[k] ?? {}) };
      if (r === undefined) delete next[key];
      else next[key] = r;
      return { ...prev, [k]: next };
    });

  return (
    <section className="space-y-2">
      <div className="flex items-center justify-between">
        <h3 className="text-sm font-semibold">Merge (three-way)</h3>
        <button type="button" onClick={() => plan.mutate()} className="rounded-md border px-2 py-1 text-xs hover:bg-muted">
          {plan.isPending ? 'Checking…' : 'Preview merge'}
        </button>
      </div>
      <p className="text-xs text-muted-foreground">
        Fields changed on one side only are merged automatically. Fields changed on both sides wait for your choice; nothing is written while one is open.
      </p>
      {plan.error && <p role="alert" className="text-xs text-destructive">{errorMessage(plan.error)}</p>}
      {plan.data && items.length === 0 && <p className="text-xs text-muted-foreground">Nothing to merge.</p>}
      {plan.data?.truncated && <p className="text-xs text-amber-700 dark:text-amber-300">More items changed than one run handles; run again after this one.</p>}
      {plan.data && items.length > 0 && (
        <ul className="space-y-3">
          {items.map((i) => (
            <li key={itemKey(i)} className={cn('rounded border p-2', i.action === 'conflict' && !resolvedFor(i) && 'border-destructive/40')}>
              <div className="flex flex-wrap items-center gap-2 text-xs">
                <span className="font-mono">{itemKey(i)}</span>
                <span className={cn('rounded px-1.5 py-0.5', i.action === 'conflict' || i.action === 'blocked' ? 'bg-destructive/10 text-destructive' : 'bg-muted')}>{i.action}</span>
                {i.reason && <span className="text-muted-foreground">{i.reason}</span>}
                {i.action === 'merge' && i.auto?.length ? <span className="text-muted-foreground">fields: {i.auto.map((a) => a.key).join(', ')}</span> : null}
              </div>
              {i.action === 'conflict' && (i.itemConflict || i.conflicts?.length) ? (
                <div className="mt-2">
                  <ItemConflict item={i} resolutions={resolutions[itemKey(i)] ?? {}} setResolution={setResolution(i)} />
                </div>
              ) : null}
            </li>
          ))}
        </ul>
      )}
      {plan.data && writable && (
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={apply.isPending || open > 0}
            onClick={() => {
              if (window.confirm('Merge into the origin? You can undo this run later, item by item, while nobody edits those items.')) apply.mutate();
            }}
            className="inline-flex items-center gap-1 rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground disabled:opacity-50"
          >
            <GitMerge className="h-3.5 w-3.5" /> {apply.isPending ? 'Merging…' : 'Merge'}
          </button>
          {open > 0 && <span className="text-xs text-destructive">{open} conflict(s) need a choice</span>}
        </div>
      )}
      {apply.data && (
        <ApplyOutcome
          base={base}
          result={apply.data}
          onDone={() => {
            void qc.invalidateQueries({ queryKey: ['environments'] });
            void qc.invalidateQueries({ queryKey: ['environment-merge-runs', base] });
          }}
        />
      )}
      {apply.error && <p role="alert" className="text-xs text-destructive">{errorMessage(apply.error)}</p>}
    </section>
  );
}

export function MergeRunHistory({ base }: { base: string }) {
  const client = getApiClient();
  const qc = useQueryClient();
  // Paged on the server (summary rows, `meta.nextCursor`).
  const pages = useInfiniteQuery({
    queryKey: ['environment-merge-runs', base],
    queryFn: async ({ pageParam }) => {
      const res = await client.rawRequest<MergeRunView[]>(`${base}/merge-runs${pageParam ? `?before=${encodeURIComponent(pageParam)}` : ''}`);
      const next = (res.meta as { nextCursor?: string | null } | undefined)?.nextCursor ?? null;
      return { runs: res.data, next };
    },
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.next,
  });
  const runs = { data: pages.data?.pages.flatMap((p) => p.runs) };
  const revert = useMutation({
    mutationFn: async (id: string) =>
      (await client.rawRequest<{ counts: Record<string, number> }>(`${base}/merge-runs/${encodeURIComponent(id)}/revert`, { method: 'POST', body: '{}' })).data,
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['environment-merge-runs', base] });
      void qc.invalidateQueries({ queryKey: ['environments'] });
    },
  });

  if (!runs.data?.length) return null;
  return (
    <section className="space-y-2">
      <h3 className="text-sm font-semibold">History</h3>
      <ul className="space-y-1 text-xs">
        {runs.data.map((r) => (
          <li key={r.id} className="flex flex-wrap items-center gap-2 border-t pt-1">
            <span className="font-medium">{r.kind}</span>
            <span className={cn('rounded px-1.5', r.status === 'failed' && 'bg-destructive/10 text-destructive', r.status === 'reverted' && 'bg-muted')}>{r.status}</span>
            <span className="text-muted-foreground">{new Date(r.startedAt).toLocaleString()}</span>
            <span className="text-muted-foreground">
              {Object.entries(r.counts ?? {})
                .map(([k, v]) => `${v} ${k}`)
                .join(' · ')}
            </span>
            {r.kind === 'schema' && <span className="text-muted-foreground">cannot be undone</span>}
            {r.kind === 'merge' && (r.status === 'succeeded' || r.status === 'failed') && r.plan?.undoExpired && <span className="text-muted-foreground">undo expired</span>}
            {/* A failed run is undoable too: it records what it wrote before it stopped. */}
            {r.kind === 'merge' && (r.status === 'succeeded' || r.status === 'failed') && !r.plan?.undoExpired && r.revertible !== false && (
              <button
                type="button"
                disabled={revert.isPending}
                onClick={() => {
                  if (window.confirm('Undo this merge? Items edited in the origin since then are left alone and reported as conflicts.')) revert.mutate(r.id);
                }}
                className="ms-auto inline-flex items-center gap-1 rounded-md border px-2 py-0.5 hover:bg-muted disabled:opacity-50"
              >
                <Undo2 className="h-3.5 w-3.5" /> Undo
              </button>
            )}
          </li>
        ))}
      </ul>
      {pages.hasNextPage && (
        <button
          type="button"
          disabled={pages.isFetchingNextPage}
          onClick={() => void pages.fetchNextPage()}
          className="rounded-md border px-2 py-0.5 text-xs hover:bg-muted disabled:opacity-50"
        >
          Load more
        </button>
      )}
      {revert.data && (
        <p className="text-xs text-muted-foreground">
          Undo:{' '}
          {Object.entries(revert.data.counts)
            .map(([k, v]) => `${v} ${k}`)
            .join(' · ')}
        </p>
      )}
      {revert.error && <p role="alert" className="text-xs text-destructive">{errorMessage(revert.error)}</p>}
    </section>
  );
}
