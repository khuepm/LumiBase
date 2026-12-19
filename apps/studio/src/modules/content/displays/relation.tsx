import { useQuery } from '@tanstack/react-query';
import { getApiClient } from '@/lib/api';
import { readDisplayOptions, type DisplayComponent } from './types';

interface RelationDisplayOptions {
  collection?: string;
  displayField?: string;
}

type RelationValue = string | Record<string, unknown>;

/**
 * `relation` — shows a related item by its `displayField`.
 *
 * The value is either the related id or, when the list request expanded the
 * relation (`deep`, #1256 TB06), the related item itself — then nothing is
 * fetched. A bare id is resolved lazily, with a 30s stale time so scrolling
 * a list doesn't refetch every cell.
 */
export const RelationDisplay: DisplayComponent<RelationValue> = ({ value, field }) => {
  const opts = readDisplayOptions<RelationDisplayOptions>(field);
  const client = getApiClient();
  const display = opts.displayField ?? 'id';
  const expanded = value && typeof value === 'object' ? value : undefined;
  const id: string | undefined = expanded ? (typeof expanded.id === 'string' ? expanded.id : undefined) : typeof value === 'string' ? value : undefined;

  const query = useQuery({
    enabled: !expanded && !!id && !!opts.collection,
    queryKey: ['relation-display', opts.collection, id, display],
    staleTime: 30_000,
    queryFn: async () => {
      const res = await client.items(opts.collection as never).detail(id as string);
      return res.data;
    },
  });

  if (!id && !expanded) return <span className="text-muted-foreground">—</span>;
  if (expanded) {
    const label = expanded[display];
    return <span title={id}>{label !== undefined && label !== null ? String(label) : id ? `${id.slice(0, 8)}…` : '—'}</span>;
  }
  if (!opts.collection) {
    return (
      <span className="font-mono text-xs text-muted-foreground">
        {String(id).slice(0, 8)}…
      </span>
    );
  }
  if (query.isLoading) {
    return <span className="text-xs text-muted-foreground">Loading…</span>;
  }
  const label = query.data?.data?.[display];
  return (
    <span title={String(id)}>
      {label !== undefined ? String(label) : `${String(id).slice(0, 8)}…`}
    </span>
  );
};
