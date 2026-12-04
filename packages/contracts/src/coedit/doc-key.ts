import { z } from 'zod';

/**
 * Identity of one co-edited document (#854, ADR "Item co-editing").
 *
 * One Yjs document per editable rich-text field: site (implicit — every
 * request and room is already site-scoped), collection, item, content version
 * and field, plus the locale for a localized field. The replication boundary
 * is the unit of authorization, so a collaborator who may not read a field
 * never joins its document at all.
 */
export interface CoEditDocKey {
  readonly collection: string;
  readonly itemId: string;
  readonly field: string;
  /** Content version key (`lumibase_content_versions.key`); `null` = the item itself. */
  readonly version: string | null;
  /** Locale of a localized field; `null` for a plain one. */
  readonly locale: string | null;
}

/** One key part: ids (nanoid may start with `-` or `_`), names, keys. Never `.`-leading, never `/`. */
const PART = /^[A-Za-z0-9_-][A-Za-z0-9_.:-]{0,127}$/;
const NONE = '~';

export const coEditDocKeySchema = z.object({
  collection: z.string().regex(PART),
  itemId: z.string().regex(PART),
  field: z.string().regex(PART),
  version: z.string().regex(PART).nullable(),
  locale: z.string().regex(PART).nullable(),
});

/** Stable string form: `collection/item/version|~/field/locale|~`. */
export function formatCoEditDocKey(key: CoEditDocKey): string {
  return [key.collection, key.itemId, key.version ?? NONE, key.field, key.locale ?? NONE].join('/');
}

/** Inverse of {@link formatCoEditDocKey}; `null` for anything malformed. */
export function parseCoEditDocKey(raw: unknown): CoEditDocKey | null {
  if (typeof raw !== 'string' || raw.length > 700) return null;
  const parts = raw.split('/');
  if (parts.length !== 5) return null;
  const [collection, itemId, version, field, locale] = parts as [string, string, string, string, string];
  const parsed = coEditDocKeySchema.safeParse({
    collection,
    itemId,
    field,
    version: version === NONE ? null : version,
    locale: locale === NONE ? null : locale,
  });
  return parsed.success ? parsed.data : null;
}
