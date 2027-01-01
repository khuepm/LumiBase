import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { RotateCcw } from 'lucide-react';
import { flowsApi, FlowsApiError } from './flows-api';
import { useFlowsT } from './flows-i18n';

interface FlowRevision {
  id: string;
  reason: 'update' | 'upgrade' | 'revert';
  authorType: 'human' | 'agent';
  createdAt: string;
}

/** Earlier states of a flow, each with a way back to it (E06). */
export function FlowRevisionsPanel({
  flowId,
  baseUpdatedAt,
  onReverted,
}: {
  flowId: string;
  /** Version on screen: a revert over someone else's newer edit is refused. */
  baseUpdatedAt: string | undefined;
  onReverted: () => void;
}) {
  const t = useFlowsT();
  const qc = useQueryClient();
  const query = useQuery({
    queryKey: ['flow-revisions', flowId],
    queryFn: async () => (await flowsApi(`/${flowId}/revisions`)).data as FlowRevision[],
  });
  const revert = useMutation({
    mutationFn: (revisionId: string) =>
      flowsApi(`/${flowId}/revisions/${revisionId}/revert`, { method: 'POST', body: JSON.stringify({ baseUpdatedAt }) }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['flow-revisions', flowId] });
      onReverted();
    },
  });
  const conflict = revert.error instanceof FlowsApiError && revert.error.code === 'FLOW_VERSION_CONFLICT';

  return (
    <div className="space-y-3" data-testid="flow-revisions">
      <h3 className="text-xs font-bold uppercase tracking-wider text-muted-foreground">{t('revisions.title')}</h3>
      <p className="text-xs text-muted-foreground">{t('revisions.help')}</p>
      {revert.isError && (
        <p role="alert" className="text-xs text-destructive">{conflict ? t('save.conflict') : revert.error.message}</p>
      )}
      {query.isLoading ? (
        <p className="text-xs text-muted-foreground">{t('revisions.loading')}</p>
      ) : query.isError ? (
        <p className="text-xs text-destructive">{t('revisions.error')}</p>
      ) : (query.data ?? []).length === 0 ? (
        <p className="text-xs text-muted-foreground">{t('revisions.empty')}</p>
      ) : (
        <ul className="space-y-1.5">
          {query.data!.map((revision) => (
            <li key={revision.id} className="space-y-1 rounded-md border p-2 text-xs">
              <p className="font-medium">{t(`revisions.before.${revision.reason}`)}</p>
              <p className="text-muted-foreground">
                {new Date(revision.createdAt).toLocaleString()} · {t(`revisions.author.${revision.authorType}`)}
              </p>
              <button
                type="button"
                disabled={revert.isPending || !baseUpdatedAt}
                onClick={() => {
                  if (confirm(t('revisions.confirm'))) revert.mutate(revision.id);
                }}
                className="inline-flex items-center gap-1 rounded-md border bg-background px-2 py-1 font-medium hover:bg-accent disabled:opacity-50"
              >
                <RotateCcw className="h-3 w-3" />
                {revert.isPending && revert.variables === revision.id ? t('revisions.reverting') : t('revisions.revert')}
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
