/**
 * The one place that decides whether a field holds a per-language map
 * (`data[field][locale]`, ADR-1164 §2). Server code asks this helper; nothing
 * else compares the interface id.
 */

/** Interface that renders a translatable string; fields using it predate the flag. */
export const TRANSLATABLE_TEXT_INTERFACE = 'translatable-text';

export interface TranslatableFieldLike {
  interface?: string | null;
}

export function isTranslatableField(field: TranslatableFieldLike): boolean {
  return field.interface === TRANSLATABLE_TEXT_INTERFACE;
}
