import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { getApiClient } from '@/lib/api';
import { useTableT } from '@/modules/content/table-i18n';

/**
 * Collection setting for manual ordering (#690, #1256 TB03): turns
 * `meta.manualSort` on or off. Other `meta` keys are written back unchanged.
 */
export function ManualSortToggle({ collectionName }: { collectionName: string }) {
  const t = useTableT();
  const client = getApiClient();
  const queryClient = useQueryClient();
  const collectionQuery = useQuery({
    queryKey: ['collection', collectionName],
    queryFn: async () => (await client.schema.getCollection(collectionName)).data,
  });
  const meta = (collectionQuery.data?.meta ?? {}) as Record<string, unknown>;
  const enabled = meta.manualSort === true;
  const save = useMutation({
    mutationFn: async (next: boolean) =>
      client.schema.updateCollection(collectionName, { meta: { ...meta, manualSort: next } }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['collection', collectionName] });
      void queryClient.invalidateQueries({ queryKey: ['items', collectionName] });
    },
  });
  return (
    <section>
      <label className="flex items-center gap-2 text-sm">
        <input
          type="checkbox"
          checked={enabled}
          disabled={!collectionQuery.data || save.isPending}
          onChange={(e) => save.mutate(e.target.checked)}
        />
        {t('manualOrder.setting')}
      </label>
      <p className="ms-6 text-xs text-muted-foreground">{t('manualOrder.settingHelp')}</p>
      {save.error && (
        <p role="alert" className="ms-6 mt-1 text-xs text-destructive">
          {t('manualOrder.settingFailed')}
        </p>
      )}
    </section>
  );
}
