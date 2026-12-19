import type { ReactNode, ThHTMLAttributes } from 'react';
import { useMemo, useState } from 'react';
import { ArrowDown, ArrowUp, ArrowUpDown } from 'lucide-react';
import { cn } from '@/lib/cn';
import { ariaSort, nextSort, sortRows, type SortState, type SortValue } from '@/lib/table-sort';

/**
 * The sort control of a table header (epic #1256 TB02/TB08): the label as a
 * button, an arrow for the active direction, and a neutral hint on hover and
 * keyboard focus. The direction reaches screen readers through the header's
 * `aria-sort`, set by {@link SortableTh} or the caller.
 */
export function SortButton({
  field,
  sort,
  onSort,
  children,
}: {
  field: string;
  sort: SortState;
  onSort: (field: string) => void;
  children: ReactNode;
}) {
  const active = sort.field === field;
  return (
    <button
      type="button"
      onClick={() => onSort(field)}
      className={cn(
        'group inline-flex items-center gap-1 rounded-sm hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
        active && 'text-foreground',
      )}
    >
      {children}
      {active ? (
        sort.dir === 'asc' ? (
          <ArrowUp aria-hidden className="h-3 w-3" data-sort-icon="asc" />
        ) : (
          <ArrowDown aria-hidden className="h-3 w-3" data-sort-icon="desc" />
        )
      ) : (
        <ArrowUpDown
          aria-hidden
          data-sort-icon="idle"
          className="h-3 w-3 opacity-0 transition-opacity group-hover:opacity-60 group-focus-visible:opacity-60"
        />
      )}
    </button>
  );
}

/** A `<th>` whose label sorts the table. */
export function SortableTh({
  field,
  sort,
  onSort,
  children,
  className,
  ...rest
}: {
  field: string;
  sort: SortState;
  onSort: (field: string) => void;
  children: ReactNode;
} & Omit<ThHTMLAttributes<HTMLTableCellElement>, 'onClick'>) {
  return (
    <th scope="col" aria-sort={ariaSort(sort, field)} className={className} {...rest}>
      <SortButton field={field} sort={sort} onSort={onSort}>
        {children}
      </SortButton>
    </th>
  );
}

/**
 * Client-side sort for a list the page loads in full. The order lives in
 * component state only: these lists have no saved views.
 */
export function useClientSort<T>(
  rows: readonly T[] | undefined,
  value: (row: T, field: string) => SortValue,
  initial: SortState,
): { rows: T[]; sort: SortState; onSort: (field: string) => void } {
  const [sort, setSort] = useState<SortState>(initial);
  // `value` is usually an inline arrow; the rows and the sort decide the order.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const sorted = useMemo(() => sortRows(rows ?? [], sort, value), [rows, sort]);
  return { rows: sorted, sort, onSort: (field) => setSort((prev) => nextSort(prev, field, initial)) };
}
