import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { canOrg } from '@lumibase/contracts';
import type { Organization, OrganizationReleaseFlag } from '@/lib/organization-api';

type OrganizationApi = {
  releaseFlags: {
    list: (id: string) => Promise<OrganizationReleaseFlag[]>;
    save: (id: string, flags: Record<string, boolean | null>) => Promise<unknown>;
  };
};

const button = 'rounded-md border px-3 py-2 text-sm hover:bg-muted disabled:opacity-50';

/**
 * Organization → Release flags (#869 task 13).
 *
 * Owners and admins set what a released flag does on the organization's sites
 * that never chose; a site admin's own choice still wins, and nothing here can
 * switch on a feature the deployment has not released. Other roles see the
 * released flags read-only. Switches that predate the registry (Content OS,
 * AI decisions) keep their choice in each site's own settings and are not
 * listed.
 */
export function OrganizationReleaseFlags({
  org,
  api,
  scope,
  errorMessage,
}: {
  org: Organization;
  api: OrganizationApi;
  scope: readonly unknown[];
  errorMessage: (error: unknown) => string;
}) {
  const qc = useQueryClient();
  const queryKey = ['organization-release-flags', ...scope];
  const flags = useQuery({ queryKey, queryFn: () => api.releaseFlags.list(org.id) });
  const editable = canOrg(org.role, 'org:settings:write');
  const save = useMutation({
    mutationFn: (change: { key: string; value: boolean | null }) =>
      api.releaseFlags.save(org.id, { [change.key]: change.value }),
    onSuccess: async () => {
      // `organization` too: the defaults live in `settings`, which the General
      // tab sends back on save.
      await qc.invalidateQueries({
        predicate: (q) =>
          ['organization-release-flags', 'organization', 'release-flags'].includes(String(q.queryKey[0])),
      });
    },
  });

  return (
    <section className="space-y-4">
      <h2 className="text-lg font-medium">Release flags</h2>
      <p className="max-w-2xl text-sm text-muted-foreground">
        Defaults for this organization&apos;s sites that never chose. A site admin&apos;s own choice
        still wins, and a feature that is not released on this deployment stays off whatever the
        default says.
      </p>
      {flags.isPending && <p>Loading…</p>}
      {flags.isError && <p role="alert">{errorMessage(flags.error)}</p>}
      {flags.isSuccess && flags.data.length === 0 && (
        <p className="text-sm text-muted-foreground">No release flags take an organization default.</p>
      )}
      {flags.isSuccess && flags.data.length > 0 && (
        <ul className="divide-y rounded-lg border">
          {flags.data.map((flag) => {
            const busy = save.isPending && save.variables?.key === flag.key;
            const effective = flag.organizationValue ?? flag.siteDefault;
            return (
              <li key={flag.key} className="flex flex-wrap items-start justify-between gap-4 p-4">
                <div className="min-w-0 space-y-1">
                  <code className="font-mono text-sm">{flag.key}</code>
                  <p className="text-xs text-muted-foreground">{flag.description}</p>
                  <p className="text-xs text-muted-foreground">
                    {flag.released ? 'Released on this deployment' : 'Not released on this deployment'}
                    {' · '}
                    {flag.organizationValue === null
                      ? `No organization default (sites get ${flag.siteDefault ? 'on' : 'off'})`
                      : `Organization default: ${flag.organizationValue ? 'on' : 'off'}`}
                  </p>
                </div>
                <div className="flex items-center gap-3">
                  <label className="inline-flex items-center gap-2 text-sm">
                    <input
                      type="checkbox"
                      checked={effective}
                      disabled={!editable || busy}
                      aria-label={`Default ${flag.key} to on for this organization's sites`}
                      onChange={(e) => save.mutate({ key: flag.key, value: e.target.checked })}
                    />
                    {effective ? 'On' : 'Off'}
                  </label>
                  {editable && flag.organizationValue !== null && (
                    <button
                      type="button"
                      className={button}
                      disabled={busy}
                      onClick={() => save.mutate({ key: flag.key, value: null })}
                    >
                      Clear default
                    </button>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      )}
      <p aria-live="polite" className="min-h-5 text-sm">
        {save.isPending && <span className="text-muted-foreground">Saving…</span>}
        {save.isError && <span className="text-destructive">{errorMessage(save.error)}</span>}
        {save.isSuccess && <span className="text-muted-foreground">Saved.</span>}
      </p>
    </section>
  );
}
