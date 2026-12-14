import { Search } from 'lucide-react';
import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { cn } from '@/lib/cn';
import { filterIconNames, IconGlyph } from './icons';

/** How many icons the grid renders per batch; more load as the list scrolls. */
export const ICON_PICKER_BATCH = 120;
const COLUMNS = 8;

/** The open picker: search box plus a grid of every lucide icon, rendered in batches. */
export default function IconPickerPanel({
  id,
  value,
  onSelect,
  onClose,
}: {
  id: string;
  value: string;
  onSelect: (name: string) => void;
  onClose: () => void;
}) {
  const [query, setQuery] = useState('');
  const [limit, setLimit] = useState(ICON_PICKER_BATCH);
  const searchRef = useRef<HTMLInputElement>(null);
  const gridRef = useRef<HTMLDivElement>(null);
  const sentinelRef = useRef<HTMLDivElement>(null);

  const matches = useMemo(() => filterIconNames(query), [query]);
  const shown = matches.slice(0, limit);
  const hasMore = matches.length > shown.length;

  useEffect(() => {
    searchRef.current?.focus();
  }, []);

  // A new query starts from the first batch again.
  useEffect(() => {
    setLimit(ICON_PICKER_BATCH);
    gridRef.current?.scrollTo?.({ top: 0 });
  }, [query]);

  // Load the next batch when the end of the grid scrolls into view.
  useEffect(() => {
    const sentinel = sentinelRef.current;
    if (!hasMore || !sentinel || typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) setLimit((n) => n + ICON_PICKER_BATCH);
      },
      { root: gridRef.current, rootMargin: '120px' },
    );
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [hasMore, shown.length]);

  const options = () =>
    Array.from(gridRef.current?.querySelectorAll<HTMLButtonElement>('[role="option"]') ?? []);

  const focusOption = (index: number) => {
    const all = options();
    if (all.length === 0) return;
    all[Math.max(0, Math.min(all.length - 1, index))]?.focus();
  };

  const onGridKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const all = options();
    const index = all.indexOf(document.activeElement as HTMLButtonElement);
    if (index < 0) return;
    // The grid mirrors in RTL, so the next cell sits to the left there.
    const forward = gridRef.current && getComputedStyle(gridRef.current).direction === 'rtl' ? -1 : 1;
    const step: Record<string, number> = {
      ArrowRight: forward,
      ArrowLeft: -forward,
      ArrowDown: COLUMNS,
      ArrowUp: -COLUMNS,
    };
    if (e.key in step) {
      e.preventDefault();
      const next = index + (step[e.key] ?? 0);
      if (next < 0) searchRef.current?.focus();
      else focusOption(next);
    } else if (e.key === 'Home') {
      e.preventDefault();
      focusOption(0);
    } else if (e.key === 'End') {
      e.preventDefault();
      focusOption(all.length - 1);
    }
  };

  const onSearchKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      focusOption(0);
    } else if (e.key === 'Enter') {
      e.preventDefault();
      const first = matches[0];
      if (first) onSelect(first);
    }
  };

  return (
    <div
      id={id}
      role="dialog"
      aria-label="Choose an icon"
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          onClose();
        }
      }}
      className="absolute start-0 z-20 mt-1 w-[min(22rem,calc(100vw-2rem))] rounded-md border bg-background p-2 shadow-lg"
    >
      <div className="relative">
        <Search
          className="pointer-events-none absolute start-2 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground"
          aria-hidden="true"
        />
        <input
          ref={searchRef}
          type="search"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={onSearchKeyDown}
          placeholder="Search icons"
          aria-label="Search icons"
          aria-controls={`${id}-grid`}
          className="w-full rounded-md border bg-background py-1.5 ps-8 pe-2 text-sm"
        />
      </div>
      <p className="mt-2 px-1 text-xs text-muted-foreground" aria-live="polite">
        {matches.length === 1 ? '1 icon' : `${matches.length} icons`}
      </p>
      <div
        ref={gridRef}
        id={`${id}-grid`}
        role="listbox"
        aria-label="Icons"
        onKeyDown={onGridKeyDown}
        className="mt-1 grid max-h-64 grid-cols-8 gap-1 overflow-y-auto"
      >
        {shown.map((name) => (
          <button
            key={name}
            type="button"
            role="option"
            aria-selected={value === name}
            aria-label={name}
            title={name}
            onClick={() => onSelect(name)}
            className={cn(
              'flex aspect-square items-center justify-center rounded-md hover:bg-accent focus:bg-accent focus:outline-none',
              value === name && 'bg-primary/10 text-primary ring-1 ring-primary',
            )}
          >
            <IconGlyph name={name} className="h-5 w-5" />
          </button>
        ))}
        {hasMore && (
          <div ref={sentinelRef} className="col-span-8">
            <button
              type="button"
              onClick={() => setLimit((n) => n + ICON_PICKER_BATCH)}
              className="w-full rounded-md px-2 py-1 text-xs text-muted-foreground hover:bg-muted"
            >
              Show more
            </button>
          </div>
        )}
      </div>
      {matches.length === 0 && (
        <p className="px-1 py-6 text-center text-sm text-muted-foreground">
          No icon matches “{query.trim()}”.
        </p>
      )}
    </div>
  );
}
