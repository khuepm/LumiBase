import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { LumiError } from '@lumibase/sdk';
import { useState } from 'react';
import { getApiClient } from '@/lib/api';
import { cn } from '@/lib/cn';

/**
 * Audience → Fediverse (#724): publish the site to Mastodon & co. as
 * `@handle@host`, choose what goes out, see followers. Calls go through
 * `getApiClient()` (shell contract, DoD §2d).
 */

const P = '/api/v1/activitypub';

export interface ApCollectionConf {
  collection: string;
  titleField: string;
  summaryField?: string;
  contentField?: string;
  urlTemplate: string;
  mode: 'summary' | 'full';
}

export interface ApSettings {
  enabled: boolean;
  baseUrl: string | null;
  handle: string;
  displayName: string | null;
  summary: string | null;
  iconUrl: string | null;
  collections: ApCollectionConf[];
  address: string | null;
  /** This site's per-domain follower cap; null = the deployment default, 0 = none. */
  maxFollowersPerDomain?: number | null;
  uncappedFollowerDomains?: string[];
  followerLimit?: { refusals: number; lastAt: string | null; lastDomain: string | null; lastScope: 'domain' | 'site' | null };
  deploymentFollowerCaps?: { perSite: number; perDomain: number };
}

interface Follower {
  id: string;
  actorUri: string;
  handle: string | null;
  createdAt: string;
}

const input = 'rounded border bg-background px-2 py-1 text-sm';
const button = 'rounded bg-primary px-3 py-1 text-sm text-primary-foreground disabled:opacity-50';

function messageOf(err: unknown): string {
  if (err instanceof LumiError) {
    const first = (err.body as { errors?: Array<{ message?: string }> })?.errors?.[0]?.message;
    if (first) return first;
  }
  return err instanceof Error ? err.message : 'Request failed.';
}

export function FediverseTab() {
  const client = getApiClient();
  const qc = useQueryClient();
  const settings = useQuery({ queryKey: ['ap-settings'], queryFn: async () => (await client.rawRequest<ApSettings>(`${P}/settings`)).data });
  const followers = useQuery({ queryKey: ['ap-followers'], queryFn: async () => (await client.rawRequest<Follower[]>(`${P}/followers`)).data });
  const [draft, setDraft] = useState<{ baseUrl: string; handle: string; displayName: string; collections: string; perDomain: string; uncapped: string } | null>(null);
  const s = settings.data;
  const current = draft ?? {
    baseUrl: s?.baseUrl ?? '',
    handle: s?.handle ?? 'blog',
    displayName: s?.displayName ?? '',
    collections: JSON.stringify(s?.collections ?? [], null, 2),
    perDomain: s?.maxFollowersPerDomain === null || s?.maxFollowersPerDomain === undefined ? '' : String(s.maxFollowersPerDomain),
    uncapped: (s?.uncappedFollowerDomains ?? []).join('\n'),
  };
  const perDomain = current.perDomain.trim() === '' ? null : Number.parseInt(current.perDomain, 10);
  const perDomainValid = perDomain === null || (Number.isFinite(perDomain) && perDomain >= 0);
  const uncapped = current.uncapped.split('\n').map((x) => x.trim()).filter(Boolean);
  const capsChanged = (perDomain ?? null) !== (s?.maxFollowersPerDomain ?? null) || uncapped.join('\n') !== (s?.uncappedFollowerDomains ?? []).join('\n');
  const limit = s?.followerLimit;
  const latest = [limit?.lastDomain, limit?.lastAt ? new Date(limit.lastAt).toLocaleString() : null].filter((x): x is string => !!x);
  let parsed: ApCollectionConf[] | null = null;
  try {
    const v = JSON.parse(current.collections) as unknown;
    parsed = Array.isArray(v) ? (v as ApCollectionConf[]) : null;
  } catch {
    parsed = null;
  }
  const save = useMutation({
    mutationFn: (patch: Partial<ApSettings>) => client.rawRequest(`${P}/settings`, { method: 'PUT', body: JSON.stringify(patch) }),
    onSuccess: () => {
      setDraft(null);
      void qc.invalidateQueries({ queryKey: ['ap-settings'] });
    },
  });
  const sync = useMutation({ mutationFn: async () => (await client.rawRequest<{ created: number; updated: number; deleted: number }>(`${P}/sync`, { method: 'POST' })).data });
  const remove = useMutation({
    mutationFn: (id: string) => client.rawRequest(`${P}/followers/${encodeURIComponent(id)}`, { method: 'DELETE' }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['ap-followers'] }),
  });
  const error = settings.error ?? save.error ?? sync.error ?? remove.error;

  return (
    <section className="space-y-6 text-sm">
      <div className="space-y-2">
        <label className="flex items-center gap-2">
          <input type="checkbox" checked={!!s?.enabled} onChange={(e) => save.mutate({ enabled: e.target.checked })} /> Publish to the Fediverse
        </label>
        {s?.address ? (
          <p>
            People follow <strong data-testid="ap-address">{s.address}</strong> from Mastodon and other Fediverse apps.
          </p>
        ) : null}
        <label className="block">
          Public base URL (https origin that serves this site)
          <input aria-label="Public base URL" className={cn(input, 'block w-full')} value={current.baseUrl} onChange={(e) => setDraft({ ...current, baseUrl: e.target.value })} />
        </label>
        <div className="flex flex-wrap gap-4">
          <label>
            Handle
            <input aria-label="Handle" className={cn(input, 'block')} value={current.handle} onChange={(e) => setDraft({ ...current, handle: e.target.value })} />
          </label>
          <label>
            Display name
            <input aria-label="Display name" className={cn(input, 'block')} value={current.displayName} onChange={(e) => setDraft({ ...current, displayName: e.target.value })} />
          </label>
        </div>
        <label className="block">
          Collections to publish (JSON). <code>mode: "summary"</code> sends the title, summary and link only; use{' '}
          <code>"full"</code> only for public content.
          <textarea aria-label="Collections to publish" className={cn(input, 'block h-40 w-full font-mono')} value={current.collections} onChange={(e) => setDraft({ ...current, collections: e.target.value })} />
        </label>
        {!parsed ? <p className="text-destructive">Collections must be a JSON array.</p> : null}
        {limit && limit.refusals > 0 ? (
          <p role="status" data-testid="ap-follower-limit" className="rounded border border-amber-500 bg-amber-50 p-2 text-amber-900">
            {limit.refusals} follow request{limit.refusals === 1 ? ' was' : 's were'} refused because{' '}
            {limit.lastScope === 'site' ? 'the site reached its follower limit' : 'a domain reached its follower limit'}
            {latest.length ? ` (latest: ${latest.join(', ')})` : ''}. The servers retry in a few
            hours; raise the limit or exempt the domain below to let them in.
          </p>
        ) : null}
        <div className="flex flex-wrap gap-4">
          <label>
            Followers per domain (blank = default{s?.deploymentFollowerCaps ? `, ${s.deploymentFollowerCaps.perDomain}` : ''}; 0 = no limit)
            <input aria-label="Followers per domain" type="number" min={0} className={cn(input, 'block w-32')} value={current.perDomain} onChange={(e) => setDraft({ ...current, perDomain: e.target.value })} />
          </label>
          <label className="grow">
            Domains without a per-domain limit (one per line, e.g. mastodon.social)
            <textarea aria-label="Domains without a per-domain limit" className={cn(input, 'block h-16 w-full')} value={current.uncapped} onChange={(e) => setDraft({ ...current, uncapped: e.target.value })} />
          </label>
        </div>
        {!perDomainValid ? <p className="text-destructive">Followers per domain must be a whole number, 0 or more.</p> : null}
        <div className="flex gap-2">
          <button
            type="button"
            className={button}
            disabled={!draft || !parsed || !perDomainValid || save.isPending}
            onClick={() =>
              save.mutate({
                ...(current.baseUrl ? { baseUrl: current.baseUrl } : {}),
                handle: current.handle,
                displayName: current.displayName || null,
                collections: parsed ?? [],
                ...(capsChanged ? { maxFollowersPerDomain: perDomain, uncappedFollowerDomains: uncapped } : {}),
              })
            }
          >
            Save
          </button>
          <button type="button" className={button} disabled={!s?.enabled || sync.isPending} onClick={() => sync.mutate()}>
            Publish changes now
          </button>
        </div>
        {sync.data ? (
          <p className="text-muted-foreground">
            {sync.data.created} new, {sync.data.updated} updated, {sync.data.deleted} removed.
          </p>
        ) : null}
      </div>

      <div className="space-y-2">
        <h2 className="font-medium">Followers ({followers.data?.length ?? 0})</h2>
        <ul className="divide-y rounded border">
          {(followers.data ?? []).map((f) => (
            <li key={f.id} className="flex items-center justify-between p-2">
              <span>{f.handle ?? f.actorUri}</span>
              <button type="button" className="text-xs text-destructive hover:underline" onClick={() => remove.mutate(f.id)}>
                Remove
              </button>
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
