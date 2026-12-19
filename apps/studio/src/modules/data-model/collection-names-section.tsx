import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { getApiClient } from '@/lib/api';
import { useLanguagesT } from '@/modules/settings/languages-i18n';
import { MetadataTranslationsForm } from './metadata-translations-form';

/** Collection names per interface language (#1164 LM9): singular, plural and note. */
export function CollectionNamesSection({ collectionName }: { collectionName: string }) {
  const t = useLanguagesT();
  const client = getApiClient();
  const queryClient = useQueryClient();
  const collectionQuery = useQuery({
    queryKey: ['collection', collectionName],
    queryFn: async () => (await client.schema.getCollection(collectionName)).data,
  });
  const stored = collectionQuery.data?.translations;
  const [draft, setDraft] = useState<Record<string, unknown> | null>(null);
  useEffect(() => {
    setDraft(null);
  }, [stored]);
  const value = draft ?? stored ?? {};
  const saveMutation = useMutation({
    mutationFn: async () => client.schema.updateCollection(collectionName, { translations: value }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['collection', collectionName] });
      queryClient.invalidateQueries({ queryKey: ['collections'] });
    },
  });
  if (!collectionQuery.data) return null;
  return (
    <section className="space-y-2" data-collection-names>
      <MetadataTranslationsForm kind="collection" value={value} onChange={setDraft} disabled={saveMutation.isPending} />
      <div className="flex items-center gap-3">
        <button
          type="button"
          disabled={draft === null || saveMutation.isPending}
          onClick={() => saveMutation.mutate()}
          className="rounded-md bg-primary px-3 py-1.5 text-sm font-medium text-primary-foreground disabled:opacity-50"
        >
          {t('metadata.save')}
        </button>
        {saveMutation.isSuccess && draft === null && <span role="status" className="text-xs text-muted-foreground">{t('metadata.saved')}</span>}
        {saveMutation.isError && <span role="alert" className="text-xs text-destructive">{t('metadata.saveError')}</span>}
      </div>
    </section>
  );
}
