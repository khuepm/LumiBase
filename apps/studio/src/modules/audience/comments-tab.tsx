import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { LumiError } from '@lumibase/sdk';
import { useState } from 'react';
import { getApiClient } from '@/lib/api';
import { cn } from '@/lib/cn';

/**
 * Audience → Comments (#725): the moderation queue and the site's comment
 * settings. Calls go through `getApiClient()` (shell contract, DoD §2d).
 */

const C = '/api/v1/comments';
type Status = 'pending' | 'approved' | 'rejected' | 'spam';

export interface CommentRow {
  id: string;
  itemId: string;
  parentId: string | null;
  authorName: string;
  memberEmail: string | null;
  body: string;
  status: Status;
  flags: string[];
  createdAt: string;
}

export interface CommentSettingsView {
  enabled: boolean;
  access: 'members' | 'paid' | 'open';
  moderation: 'none' | 'flagged' | 'all';
  collections: string[];
  blockedTerms: string[];
  maxLinks: number;
  editWindowMinutes: number;
  /** Anonymous comments (access `open`): held past this per item per hour, refused past the site cap; 0 = no cap. */
  anonymousPerItemHourly: number;
  anonymousPerSiteHourly: number;
  anonymousPendingCap: number;
}

const ANON_LIMITS = [
  ['anonymousPerItemHourly', 'Per item per hour (then held)'],
  ['anonymousPerSiteHourly', 'Per site per hour (then refused)'],
  ['anonymousPendingCap', 'Waiting for review (then refused)'],
] as const;
type AnonLimitKey = (typeof ANON_LIMITS)[number][0];

const FLAG_TEXT: Record<string, string> = {
  blocked_term: 'blocked term',
  too_many_links: 'too many links',
  duplicate: 'duplicate',
  honeypot: 'bot trap',
};

const input = 'rounded border bg-background px-2 py-1 text-sm';
const button = 'rounded bg-primary px-3 py-1 text-sm text-primary-foreground disabled:opacity-50';

function messageOf(err: unknown): string {
  if (err instanceof LumiError) {
    const first = (err.body as { errors?: Array<{ message?: string }> })?.errors?.[0]?.message;
    if (first) return first;
  }
  return err instanceof Error ? err.message : 'Request failed.';
}

export function CommentsTab() {
  const client = getApiClient();
  const qc = useQueryClient();
  const [status, setStatus] = useState<Status>('pending');
  const queue = useQuery({
    queryKey: ['comments', status],
    queryFn: async () => {
      const res = await client.rawRequest<CommentRow[]>(`${C}?status=${status}`);
      return { rows: res.data, counts: (res as { meta?: { counts?: Record<Status, number> } }).meta?.counts };
    },
  });
  const settings = useQuery({ queryKey: ['comment-settings'], queryFn: async () => (await client.rawRequest<CommentSettingsView>(`${C}/settings`)).data });
  const [draft, setDraft] = useState<{ collections: string; terms: string; limits: Record<AnonLimitKey, string> } | null>(null);
  const current = draft ?? {
    collections: (settings.data?.collections ?? []).join(', '),
    terms: (settings.data?.blockedTerms ?? []).join('\n'),
    limits: Object.fromEntries(ANON_LIMITS.map(([k]) => [k, String(settings.data?.[k] ?? '')])) as Record<AnonLimitKey, string>,
  };

  const moderate = useMutation({
    mutationFn: (vars: { ids: string[]; status: Status }) => client.rawRequest(`${C}/moderate`, { method: 'POST', body: JSON.stringify(vars) }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['comments'] }),
  });
  const remove = useMutation({
    mutationFn: (id: string) => client.rawRequest(`${C}/${encodeURIComponent(id)}`, { method: 'DELETE' }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['comments'] }),
  });
  const save = useMutation({
    mutationFn: (patch: Partial<CommentSettingsView>) => client.rawRequest(`${C}/settings`, { method: 'PUT', body: JSON.stringify(patch) }),
    onSuccess: () => {
      setDraft(null);
      void qc.invalidateQueries({ queryKey: ['comment-settings'] });
    },
  });
  const s = settings.data;
  const error = queue.error ?? moderate.error ?? remove.error ?? save.error;

  return (
    <section className="space-y-6 text-sm">
      <div className="space-y-2">
        <h2 className="font-medium">Settings</h2>
        <label className="flex items-center gap-2">
          <input type="checkbox" checked={!!s?.enabled} onChange={(e) => save.mutate({ enabled: e.target.checked })} /> Allow comments
        </label>
        <div className="flex flex-wrap gap-4">
          <label className="flex items-center gap-2">
            Who can comment
            <select aria-label="Who can comment" className={input} value={s?.access ?? 'members'} onChange={(e) => save.mutate({ access: e.target.value as CommentSettingsView['access'] })}>
              <option value="members">Members</option>
              <option value="paid">Paid members</option>
              <option value="open">Anyone (with a name)</option>
            </select>
          </label>
          <label className="flex items-center gap-2">
            Review
            <select aria-label="Review" className={input} value={s?.moderation ?? 'flagged'} onChange={(e) => save.mutate({ moderation: e.target.value as CommentSettingsView['moderation'] })}>
              <option value="flagged">Flagged comments only</option>
              <option value="all">Every comment</option>
            </select>
          </label>
        </div>
        <label className="block">
          Collections with comments (comma-separated)
          <input aria-label="Collections with comments" className={cn(input, 'block w-full')} value={current.collections} onChange={(e) => setDraft({ ...current, collections: e.target.value })} />
        </label>
        <label className="block">
          Terms that hold a comment for review (one per line)
          <textarea aria-label="Blocked terms" className={cn(input, 'block h-20 w-full')} value={current.terms} onChange={(e) => setDraft({ ...current, terms: e.target.value })} />
        </label>
        {s?.access === 'open' ? (
          <fieldset className="flex flex-wrap gap-4">
            <legend className="text-muted-foreground">Anonymous comments (0 = no limit)</legend>
            {ANON_LIMITS.map(([key, label]) => (
              <label key={key} className="flex items-center gap-2">
                {label}
                <input
                  aria-label={label}
                  type="number"
                  min={0}
                  className={cn(input, 'w-24')}
                  value={current.limits[key]}
                  onChange={(e) => setDraft({ ...current, limits: { ...current.limits, [key]: e.target.value } })}
                />
              </label>
            ))}
          </fieldset>
        ) : null}
        <button
          type="button"
          className={button}
          disabled={save.isPending || !draft}
          onClick={() => {
            const limits: Partial<Record<AnonLimitKey, number>> = {};
            for (const [key] of ANON_LIMITS) {
              const n = Number.parseInt(current.limits[key], 10);
              if (Number.isFinite(n) && n >= 0 && n !== s?.[key]) limits[key] = n;
            }
            save.mutate({
              collections: current.collections.split(',').map((x) => x.trim()).filter(Boolean),
              blockedTerms: current.terms.split('\n').map((x) => x.trim()).filter(Boolean),
              ...limits,
            });
          }}
        >
          Save settings
        </button>
      </div>

      <div className="space-y-2">
        <div role="tablist" aria-label="Comment status" className="flex gap-2">
          {(['pending', 'approved', 'rejected', 'spam'] as const).map((st) => (
            <button key={st} role="tab" type="button" aria-selected={status === st} className={cn('rounded border px-2 py-0.5 capitalize', status === st && 'bg-muted font-medium')} onClick={() => setStatus(st)}>
              {st} {queue.data?.counts ? `(${queue.data.counts[st]})` : ''}
            </button>
          ))}
        </div>
        {queue.isSuccess && queue.data.rows.length === 0 ? <p className="text-muted-foreground">Nothing here.</p> : null}
        <ul className="divide-y rounded border">
          {(queue.data?.rows ?? []).map((row) => (
            <li key={row.id} className="space-y-1 p-3" data-comment={row.id}>
              <p className="text-xs text-muted-foreground">
                {row.authorName}
                {row.memberEmail ? ` · ${row.memberEmail}` : ' · visitor'} · item {row.itemId} · {new Date(row.createdAt).toLocaleString()}
                {row.flags.map((f) => (
                  <span key={f} className="ms-2 rounded bg-amber-500/10 px-1 text-amber-700">
                    {FLAG_TEXT[f] ?? f}
                  </span>
                ))}
              </p>
              <p className="whitespace-pre-wrap">{row.body}</p>
              <div className="flex gap-3 text-xs">
                {row.status !== 'approved' && (
                  <button type="button" className="text-primary hover:underline" onClick={() => moderate.mutate({ ids: [row.id], status: 'approved' })}>
                    Approve
                  </button>
                )}
                {row.status !== 'rejected' && (
                  <button type="button" className="text-primary hover:underline" onClick={() => moderate.mutate({ ids: [row.id], status: 'rejected' })}>
                    Reject
                  </button>
                )}
                {row.status !== 'spam' && (
                  <button type="button" className="text-primary hover:underline" onClick={() => moderate.mutate({ ids: [row.id], status: 'spam' })}>
                    Spam
                  </button>
                )}
                <button type="button" className="text-destructive hover:underline" onClick={() => remove.mutate(row.id)}>
                  Delete
                </button>
              </div>
            </li>
          ))}
        </ul>
      </div>
      {error ? (
        <p role="alert" className="text-destructive">
          {messageOf(error)}
        </p>
      ) : null}
    </section>
  );
}
