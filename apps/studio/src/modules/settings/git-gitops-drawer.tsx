/**
 * GitOps schema drawer (#348): sync the repo, preview the schema diff, and
 * decide the pending schema approval. Destructive entries (drop field or
 * collection, type change) need an explicit second confirmation; nothing from
 * the repo reaches the schema without a decision here.
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, Check, GitPullRequestCreate, RefreshCw, X } from 'lucide-react';
import { useState } from 'react';
import type { GitIntegrationResource } from '@lumibase/contracts/schemas';
import {
  gitApi,
  type GitOpsApproval,
  type GitOpsConfigDiff,
  type GitOpsDiffEntry,
} from './git-api';

const STATUS_CLASS: Record<GitOpsDiffEntry['status'], string> = {
  create: 'text-emerald-700',
  update: 'text-amber-700',
  delete: 'text-red-700',
  unchanged: 'text-muted-foreground',
};

function changedEntries(diff: GitOpsConfigDiff): Array<GitOpsDiffEntry & { kind: string }> {
  return (['collections', 'fields', 'relations'] as const).flatMap((kind) =>
    diff[kind].entries
      .filter((e) => e.status !== 'unchanged')
      .map((e) => ({ ...e, kind })),
  );
}

function DiffList({ diff }: { diff: GitOpsConfigDiff }) {
  const entries = changedEntries(diff);
  if (entries.length === 0) {
    return <p className="text-sm text-muted-foreground">No schema changes.</p>;
  }
  return (
    <ul className="space-y-1 font-mono text-xs">
      {entries.map((e) => (
        <li key={`${e.kind}:${e.key}`} className="flex items-center gap-2">
          <span className={`w-16 shrink-0 ${STATUS_CLASS[e.status]}`}>{e.status}</span>
          <span className="text-muted-foreground">{e.kind}</span>
          <span>{e.key}</span>
          {e.risk === 'high' && (
            <AlertTriangle className="h-3 w-3 text-red-600" aria-label="destructive" />
          )}
          {e.changes && e.changes.length > 0 && (
            <span className="text-muted-foreground">({e.changes.join(', ')})</span>
          )}
        </li>
      ))}
    </ul>
  );
}

function ApprovalCard({
  integrationId,
  approval,
}: {
  integrationId: string;
  approval: GitOpsApproval;
}) {
  const qc = useQueryClient();
  const [confirmDestructive, setConfirmDestructive] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const destructive = approval.destructive.length > 0;

  const decide = useMutation({
    mutationFn: (decision: 'approved' | 'rejected') =>
      gitApi.gitopsDecide(integrationId, approval.id, {
        decision,
        ...(decision === 'approved' && destructive ? { confirmDestructive } : {}),
      }),
    onSuccess: () => {
      setError(null);
      void qc.invalidateQueries({ queryKey: ['gitops-approvals', integrationId] });
    },
    onError: (e) => setError((e as Error).message),
  });

  return (
    <div className="rounded-lg border p-3">
      <div className="flex items-center justify-between text-sm">
        <span className="font-medium">
          {approval.path} @ <code>{approval.commitSha.slice(0, 12)}</code>
        </span>
        <span className="text-xs text-muted-foreground">mode: {approval.mode}</span>
      </div>
      <div className="mt-2">
        <DiffList diff={approval.diff} />
      </div>
      {approval.ignored.length > 0 && (
        <p className="mt-2 text-xs text-muted-foreground">
          Ignored (not applied from Git): {approval.ignored.join(', ')}
        </p>
      )}
      {destructive && (
        <label className="mt-3 flex items-start gap-2 rounded-md border border-red-200 bg-red-50 p-2 text-xs text-red-800">
          <input
            type="checkbox"
            checked={confirmDestructive}
            onChange={(e) => setConfirmDestructive(e.target.checked)}
            className="mt-0.5"
          />
          <span>
            This change deletes data or changes field types (
            {approval.destructive.map((e) => e.key).join(', ')}). I understand it cannot be
            undone.
          </span>
        </label>
      )}
      {error && <p className="mt-2 text-xs text-destructive">{error}</p>}
      <div className="mt-3 flex justify-end gap-2">
        <button
          onClick={() => decide.mutate('rejected')}
          disabled={decide.isPending}
          className="rounded-md border px-3 py-1 text-xs hover:bg-muted disabled:opacity-50"
        >
          Reject
        </button>
        <button
          onClick={() => decide.mutate('approved')}
          disabled={decide.isPending || (destructive && !confirmDestructive)}
          className="inline-flex items-center gap-1 rounded-md bg-primary px-3 py-1 text-xs font-medium text-primary-foreground disabled:opacity-50"
        >
          <Check className="h-3 w-3" /> Approve and apply
        </button>
      </div>
    </div>
  );
}

export function GitOpsDrawer({
  integration,
  onClose,
}: {
  integration: GitIntegrationResource;
  onClose: () => void;
}) {
  const qc = useQueryClient();
  const [message, setMessage] = useState<string | null>(null);

  const approvals = useQuery({
    queryKey: ['gitops-approvals', integration.id],
    queryFn: () => gitApi.gitopsApprovals(integration.id),
  });

  const sync = useMutation({
    mutationFn: () => gitApi.gitopsSync(integration.id),
    onSuccess: (r) => {
      const s = r.schema.status;
      setMessage(
        s === 'clean'
          ? 'The site schema already matches the repository.'
          : s === 'not_found'
            ? 'The repository has no lumibase/schema.json.'
            : s === 'pending_approval'
              ? 'Schema changes are waiting for your approval below.'
              : `Schema sync: ${s}`,
      );
      void qc.invalidateQueries({ queryKey: ['gitops-approvals', integration.id] });
    },
    onError: (e) => setMessage((e as Error).message),
  });

  const exportMutation = useMutation({
    mutationFn: () => gitApi.gitopsExport(integration.id),
    onSuccess: (r) =>
      setMessage(
        r.status === 'no_changes'
          ? 'The repository already matches the site; nothing to export.'
          : `${r.status === 'opened' ? 'Opened' : 'Updated'} pull request #${r.prNumber} on ${r.branch} (${(r.files ?? []).map((f) => f.path).join(', ')}).`,
      ),
    onError: (e) => setMessage((e as Error).message),
  });

  const pending = approvals.data ?? [];

  return (
    <div className="fixed inset-0 z-50 flex justify-end bg-black/40 backdrop-blur-sm">
      <div className="flex h-full w-full max-w-xl flex-col border-s bg-background shadow-xl">
        <div className="flex items-center justify-between border-b p-4">
          <div>
            <h2 className="font-semibold">GitOps sync</h2>
            <p className="text-xs text-muted-foreground">{integration.repoFullName}</p>
          </div>
          <div className="flex items-center gap-2">
            <button
              onClick={() => sync.mutate()}
              disabled={sync.isPending}
              className="inline-flex items-center gap-1 rounded-md border px-2 py-1 text-xs hover:bg-muted disabled:opacity-50"
            >
              <RefreshCw className={`h-3 w-3 ${sync.isPending ? 'animate-spin' : ''}`} />
              Sync from repository
            </button>
            <button
              onClick={() => exportMutation.mutate()}
              disabled={exportMutation.isPending}
              title="Open a pull request with the site's schema, intents and roles/policies"
              className="inline-flex items-center gap-1 rounded-md border px-2 py-1 text-xs hover:bg-muted disabled:opacity-50"
            >
              <GitPullRequestCreate className="h-3 w-3" />
              Export to repository
            </button>
            <button onClick={onClose} className="hover:text-destructive" aria-label="Close">
              <X className="h-5 w-5" />
            </button>
          </div>
        </div>
        <div className="flex-1 space-y-3 overflow-y-auto p-4">
          {message && (
            <div className="rounded-md bg-muted/50 p-2 text-sm">{message}</div>
          )}
          {approvals.isLoading && <div className="text-muted-foreground">Loading…</div>}
          {approvals.isError && (
            <div className="text-sm text-destructive">{(approvals.error as Error).message}</div>
          )}
          {!approvals.isLoading && !approvals.isError && pending.length === 0 && (
            <div className="rounded-lg border border-dashed p-8 text-center text-sm text-muted-foreground">
              No schema changes are waiting for approval. Sync from the repository to check
              for new ones.
            </div>
          )}
          {pending.map((a) => (
            <ApprovalCard key={a.id} integrationId={integration.id} approval={a} />
          ))}
        </div>
      </div>
    </div>
  );
}
