import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useState } from 'react';
import { getApiClient } from '@/lib/api';
import { cn } from '@/lib/cn';
import { completenessTone, languageCompleteness } from '@/modules/content/item-language';
import { itemTitle } from '@/modules/content/item-breadcrumbs';
import { allTranslatableFields } from '@/modules/content/translatable-fields';
import { useSiteLanguages } from '@/modules/content/use-site-locales';
import { useLanguagesT } from '@/modules/settings/languages-i18n';

const PAGE_SIZE = 25;

/**
 * Item × language matrix (#1164 LM8): one row per item, one column per site
 * language, each cell the share of the item's translatable fields filled in
 * that language. A cell opens the item's editor on that language.
 */
export function ContentMatrix() {
  const t = useLanguagesT();
  const client = getApiClient();
  const { languages, isLoaded: languagesLoaded } = useSiteLanguages();
  const [picked, setPicked] = useState<string | null>(null);
  const [page, setPage] = useState(0);

  const collectionsQuery = useQuery({
    queryKey: ['collections'],
    queryFn: async () => (await client.schema.listCollections()).data,
  });
  const collections = collectionsQuery.data ?? [];
  const collection = picked ?? collections[0]?.name ?? null;

  const fieldsQuery = useQuery({
    queryKey: ['fields', collection],
    queryFn: async () => (await client.schema.listFields(collection as string)).data,
    enabled: collection !== null,
  });
  const fields = fieldsQuery.data ?? [];
  const hasTranslatable = allTranslatableFields(fields).length > 0;

  const itemsQuery = useQuery({
    queryKey: ['translation-matrix', collection, page],
    queryFn: () =>
      client.items(collection as never).list({ limit: PAGE_SIZE, offset: page * PAGE_SIZE, sort: ['-updatedAt'] }),
    enabled: collection !== null && hasTranslatable,
  });
  const rows = (itemsQuery.data?.data ?? []) as Array<{ id: string; data?: Record<string, unknown> | null }>;
  const total = itemsQuery.data?.meta?.total ?? rows.length;

  return (
    <section className="space-y-4" data-content-matrix>
      <p className="text-sm text-muted-foreground">{t('matrix.intro')}</p>
      <div className="flex items-center gap-2">
        <label htmlFor="matrix-collection" className="text-sm font-medium">
          {t('matrix.collection')}
        </label>
        <select
          id="matrix-collection"
          value={collection ?? ''}
          onChange={(e) => {
            setPicked(e.target.value);
            setPage(0);
          }}
          className="rounded-md border bg-background px-3 py-1.5 text-sm outline-none"
        >
          {collections.length === 0 && (
            <option value="" disabled>
              {collectionsQuery.isPending ? t('matrix.loading') : t('matrix.noCollectionsOption')}
            </option>
          )}
          {collections.map((c) => (
            <option key={c.name} value={c.name}>
              {c.name}
            </option>
          ))}
        </select>
      </div>

      {languagesLoaded && languages.length === 0 ? (
        <p className="rounded-lg border bg-muted/10 p-4 text-sm text-muted-foreground">{t('matrix.noLanguages')}</p>
      ) : collection !== null && fieldsQuery.isSuccess && !hasTranslatable ? (
        <div className="rounded-lg border bg-muted/10 p-4 text-sm text-muted-foreground">
          <p>{t('matrix.noCollections')}</p>
          <p className="mt-1">{t('matrix.noCollectionsHint')}</p>
        </div>
      ) : itemsQuery.isError ? (
        <p role="alert" className="rounded-lg border border-destructive/40 p-4 text-sm text-destructive">
          {t('matrix.loadError')}
        </p>
      ) : itemsQuery.isPending && hasTranslatable ? (
        <p className="text-sm text-muted-foreground">{t('matrix.loading')}</p>
      ) : hasTranslatable && rows.length === 0 ? (
        <p className="rounded-lg border bg-muted/10 p-4 text-sm text-muted-foreground">{t('matrix.empty')}</p>
      ) : hasTranslatable && collection ? (
        <>
          <div className="overflow-x-auto rounded-lg border">
            <table className="w-full text-sm">
              <thead className="bg-muted/30 text-start text-xs text-muted-foreground">
                <tr>
                  <th scope="col" className="px-3 py-2 text-start font-medium">
                    {t('matrix.item')}
                  </th>
                  {languages.map((language) => (
                    <th key={language.code} scope="col" className="px-3 py-2 text-center font-medium uppercase" title={language.name}>
                      {language.code}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {rows.map((row) => {
                  const title = itemTitle(row.id, row.data ?? null);
                  return (
                    <tr key={row.id} className="border-t">
                      <th scope="row" className="max-w-xs truncate px-3 py-2 text-start font-normal">
                        {title}
                      </th>
                      {languages.map((language) => {
                        const pct = languageCompleteness(fields, row.data ?? null, language.code) ?? 0;
                        return (
                          <td key={language.code} className="px-1 py-1 text-center">
                            <Link
                              to="/content/$collection/$id"
                              params={{ collection, id: row.id }}
                              search={{ locale: language.code }}
                              aria-label={t('matrix.cell', { item: title, language: language.name, pct })}
                              className={cn(
                                'inline-block min-w-12 rounded px-2 py-1 tabular-nums hover:bg-muted focus-visible:outline focus-visible:outline-2',
                                completenessTone(pct),
                              )}
                            >
                              {pct}%
                            </Link>
                          </td>
                        );
                      })}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          <div className="flex items-center justify-between text-xs text-muted-foreground">
            <span>{t('matrix.showing', { shown: rows.length, total })}</span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={page === 0}
                onClick={() => setPage((p) => Math.max(0, p - 1))}
                className="rounded-md border px-2 py-1 disabled:opacity-50"
              >
                {t('matrix.previous')}
              </button>
              <button
                type="button"
                disabled={(page + 1) * PAGE_SIZE >= total}
                onClick={() => setPage((p) => p + 1)}
                className="rounded-md border px-2 py-1 disabled:opacity-50"
              >
                {t('matrix.next')}
              </button>
            </div>
          </div>
        </>
      ) : null}
    </section>
  );
}
