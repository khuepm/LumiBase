/**
 * BCP-47 language tags as LumiBase uses them for content languages (#1164).
 * No dependencies: safe to import from a client bundle's first chunk.
 */

/**
 * language[-script][-region][-variant…]. Extension and private-use subtags
 * are refused on purpose: a content locale is a key in every translated value,
 * so it stays short and predictable.
 */
const BCP47_SHAPE = /^[a-z]{2,3}(-[a-z]{4})?(-(?:[a-z]{2}|[0-9]{3}))?(-(?:[a-z0-9]{5,8}|[0-9][a-z0-9]{3}))*$/i;

/**
 * Canonical form of a BCP-47 tag (`pt-br` → `pt-BR`, `zh_hant_tw` → `zh-Hant-TW`),
 * or `null` when the input is not a well-formed tag.
 */
export function canonicalizeLanguageCode(input: unknown): string | null {
  if (typeof input !== 'string') return null;
  const tag = input.trim().replace(/_/g, '-');
  if (tag.length === 0 || tag.length > 35 || !BCP47_SHAPE.test(tag)) return null;
  return tag
    .split('-')
    .map((part, index) => {
      if (index === 0) return part.toLowerCase();
      if (/^[a-z]{4}$/i.test(part)) return part[0]!.toUpperCase() + part.slice(1).toLowerCase();
      if (/^[a-z]{2}$/i.test(part)) return part.toUpperCase();
      return part.toLowerCase();
    })
    .join('-');
}

export function isLanguageCode(input: unknown): input is string {
  return typeof input === 'string' && canonicalizeLanguageCode(input) === input;
}

/** Base language of a tag: `pt-BR` → `pt`. */
export function baseLanguageOf(code: string): string {
  return code.split(/[-_]/)[0]!.toLowerCase();
}
