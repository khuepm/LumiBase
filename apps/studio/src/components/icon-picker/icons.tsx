import { DynamicIcon, iconNames, type IconName } from 'lucide-react/dynamic';
import { cn } from '@/lib/cn';

/**
 * Everything that touches `lucide-react/dynamic` lives here. Its name → chunk
 * map is large (~75 kB gzip), so this module is only ever imported lazily by
 * the picker shell (`./index.tsx`) — never statically from a page.
 */

const KNOWN = new Set<string>(iconNames);

export { iconNames };

/** True when `name` is a lucide icon the picker can render. */
export function isIconName(name: string | null | undefined): name is IconName {
  return typeof name === 'string' && KNOWN.has(name);
}

/**
 * Filter icon names by a free-text query. Spaces count as hyphens and hyphens
 * are optional, so "shopping cart" and "shoppingcart" both find
 * `shopping-cart`. Exact matches come first, then prefix matches, then the rest
 * in their alphabetical order.
 */
export function filterIconNames(query: string, names: readonly string[] = iconNames): string[] {
  const q = query.trim().toLowerCase().replace(/\s+/g, '-');
  if (!q) return [...names];
  const bare = q.replace(/-/g, '');
  const exact: string[] = [];
  const prefix: string[] = [];
  const rest: string[] = [];
  for (const name of names) {
    const flat = name.replace(/-/g, '');
    if (name === q || flat === bare) exact.push(name);
    else if (name.startsWith(q) || flat.startsWith(bare)) prefix.push(name);
    else if (name.includes(q) || flat.includes(bare)) rest.push(name);
  }
  return [...exact, ...prefix, ...rest];
}

/** One lucide icon by name; each icon is its own small chunk, fetched on render. */
export function IconGlyph({ name, className }: { name: string; className?: string }) {
  if (!isIconName(name)) return null;
  return (
    <DynamicIcon
      name={name}
      className={className}
      aria-hidden="true"
      fallback={() => <span className={cn('inline-block rounded-sm bg-muted', className)} />}
    />
  );
}

/** The picker trigger's content for a chosen value, flagging names lucide does not know. */
export function IconValue({ name }: { name: string }) {
  const known = isIconName(name);
  return (
    <>
      {known ? (
        <IconGlyph name={name} className="h-4 w-4 shrink-0" />
      ) : (
        <span className="h-4 w-4 shrink-0 rounded-sm border border-dashed" />
      )}
      <span className="truncate">{name}</span>
      {!known && <span className="ms-auto shrink-0 text-xs text-muted-foreground">unknown icon</span>}
    </>
  );
}
