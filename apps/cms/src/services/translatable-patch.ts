import { isLocaleMap, isTranslatableField } from '@lumibase/contracts/schemas';

interface PatchField {
  name: string;
  translatable?: boolean | null;
}

/**
 * The data a PATCH writes once its translatable values are merged per
 * language into the stored ones.
 *
 * A PATCH of `{ title: { vi: '…' } }` sets the Vietnamese title and keeps
 * every other language: a partial language map is a partial update, as the
 * rest of PATCH is. `null` for one language removes that language; `null`
 * (or any value that is not a language map) for the whole field replaces the
 * field as before. Values of fields that are not translatable, and stored
 * values that are not language maps yet, are taken from the patch unchanged.
 */
export function mergeTranslatablePatch(
  fields: readonly PatchField[],
  current: Record<string, unknown>,
  patch: Record<string, unknown>,
): Record<string, unknown> {
  let out: Record<string, unknown> | null = null;
  for (const field of fields) {
    if (!isTranslatableField(field) || !(field.name in patch)) continue;
    const next = patch[field.name];
    const stored = current[field.name];
    if (!isLocaleMap(next) || !isLocaleMap(stored)) continue;
    const merged: Record<string, unknown> = { ...stored };
    for (const [language, value] of Object.entries(next)) {
      if (value === null) delete merged[language];
      else merged[language] = value;
    }
    out ??= { ...patch };
    out[field.name] = Object.keys(merged).length > 0 ? merged : null;
  }
  return out ?? patch;
}
