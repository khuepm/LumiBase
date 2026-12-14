/**
 * Three-way merge of one item (#853 Phase E, task 8, design §9, Req 9).
 *
 * Inputs are plain JSON `data` objects in the ORIGIN id space: the base
 * snapshot taken at fork / last promote (lineage `baseSnapshot`), the origin
 * now and the environment now. Encrypted fields appear in all three as the
 * `{ $enc: sha256 }` marker of their plaintext (base.ts), so they compare like
 * any other value; the caller substitutes the environment plaintext when the
 * environment side wins.
 *
 * Unit of comparison: a top-level field; a per-locale field (`translatable-text`,
 * decided by the field definition, never by the shape of the value) is split
 * further by locale. Arrays (blocks, m2m) are one value (v1, design §14).
 *
 * | origin vs base | env vs base | result                       |
 * |----------------|-------------|------------------------------|
 * | =              | =           | base (nothing to do)         |
 * | =              | ≠           | env (auto, written)          |
 * | ≠              | =           | origin (auto, already there) |
 * | ≠ (= env)      | ≠ (= origin)| same change, nothing to do   |
 * | ≠              | ≠           | conflict                     |
 *
 * A pinned origin field (Law Zero: a person edited it on an intent-governed
 * collection) that the environment wants to change is a conflict too: the
 * merge never silently overrides a pin (Req 9.8).
 *
 * Without a base (Req 9.7) every field where origin and environment differ is
 * a conflict — nothing is guessed.
 *
 * Pure: no I/O. `null` and absent are the same value.
 */

import { canonicalJson } from './base';

export type ItemData = Record<string, unknown>;

export interface FieldDef {
  name: string;
  /** Per-locale map field (`translatable-text`). */
  localized: boolean;
}

export interface FieldChange {
  field: string;
  locale?: string;
  base: unknown;
  origin: unknown;
  env: unknown;
  /** Why it is a conflict: both changed, a pinned field, or no base. */
  reason?: 'BOTH_CHANGED' | 'PINNED' | 'BASE_MISSING';
}

export type Resolution = 'origin' | 'environment' | { custom: unknown };

/** `field` or `field:locale`, the key resolutions are given under. */
export const changeKey = (c: { field: string; locale?: string }) => (c.locale ? `${c.field}:${c.locale}` : c.field);

export interface ThreeWayResult {
  /** Fields the environment changed alone: written to the origin. */
  auto: FieldChange[];
  conflicts: FieldChange[];
  /**
   * The patch to write to the origin for the auto changes plus the resolved
   * conflicts (`resolutions`), top-level fields only, `null` clears. Empty when
   * nothing has to be written. Localized fields carry the whole merged map.
   */
  patch: ItemData;
  /** Conflict keys without a resolution. */
  unresolved: string[];
}

const same = (a: unknown, b: unknown) => canonicalJson(a ?? null) === canonicalJson(b ?? null);
const isMap = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

interface Unit {
  field: string;
  locale?: string;
  base: unknown;
  origin: unknown;
  env: unknown;
}

function units(def: FieldDef | undefined, field: string, base: unknown, origin: unknown, env: unknown, hasBase: boolean): Unit[] {
  // A localized field is compared per locale only when every side is a map
  // (an encrypted marker or a scalar is one value).
  const mapSide = (v: unknown) => v === undefined || v === null || (isMap(v) && !('$enc' in v));
  if (def?.localized && mapSide(origin) && mapSide(env) && (!hasBase || mapSide(base))) {
    const o = (origin ?? {}) as Record<string, unknown>;
    const e = (env ?? {}) as Record<string, unknown>;
    const b = (base ?? {}) as Record<string, unknown>;
    const locales = [...new Set([...Object.keys(o), ...Object.keys(e), ...Object.keys(b)])].sort();
    return locales.map((locale) => ({ field, locale, base: b[locale], origin: o[locale], env: e[locale] }));
  }
  return [{ field, base, origin, env }];
}

export function threeWay(input: {
  base: ItemData | null;
  origin: ItemData;
  env: ItemData;
  fields: readonly FieldDef[];
  pinned?: readonly string[];
  resolutions?: Readonly<Record<string, Resolution>>;
}): ThreeWayResult {
  const { base, origin, env } = input;
  const defs = new Map(input.fields.map((f) => [f.name, f]));
  const pinned = new Set(input.pinned ?? []);
  const resolutions = input.resolutions ?? {};
  const hasBase = base !== null;
  const names = [...new Set([...Object.keys(origin), ...Object.keys(env), ...Object.keys(base ?? {})])].sort();

  const auto: FieldChange[] = [];
  const conflicts: FieldChange[] = [];
  const unresolved: string[] = [];
  const patch: ItemData = {};

  for (const field of names) {
    const def = defs.get(field);
    const parts = units(def, field, base?.[field], origin[field], env[field], hasBase);
    // The merged value per unit (undefined = absent).
    const merged = new Map<string | undefined, unknown>();
    let write = false;
    for (const u of parts) {
      const change: FieldChange = { field, ...(u.locale ? { locale: u.locale } : {}), base: u.base, origin: u.origin, env: u.env };
      let value: unknown = u.origin;
      let conflict: FieldChange['reason'] | null = null;
      if (same(u.origin, u.env)) {
        value = u.origin; // nobody changed it, or both made the same change
      } else if (!hasBase) {
        conflict = 'BASE_MISSING';
      } else {
        const originChanged = !same(u.origin, u.base);
        const envChanged = !same(u.env, u.base);
        if (!envChanged) {
          value = u.origin; // origin-only change: already in place
        } else if (originChanged) {
          conflict = 'BOTH_CHANGED';
        } else if (pinned.has(field)) {
          conflict = 'PINNED';
        } else {
          auto.push(change);
          value = u.env;
          write = true;
        }
      }
      if (conflict) {
        conflicts.push({ ...change, reason: conflict });
        const resolution = resolutions[changeKey(change)];
        if (resolution === undefined) {
          unresolved.push(changeKey(change));
        } else if (resolution === 'environment') {
          value = u.env;
          write = true;
        } else if (resolution !== 'origin') {
          value = resolution.custom;
          write = true;
        }
      }
      merged.set(u.locale, value);
    }
    if (!write) continue;
    if (parts.length === 1 && parts[0]!.locale === undefined) {
      patch[field] = merged.get(undefined) ?? null;
    } else {
      const map: Record<string, unknown> = {};
      for (const [locale, v] of merged) if (locale !== undefined && v !== undefined && v !== null) map[locale] = v;
      patch[field] = Object.keys(map).length ? map : null;
    }
  }
  return { auto, conflicts, patch, unresolved };
}

/** Item-level conflicts (Req 9.5): one side deleted what the other changed. */
export type ItemConflict = 'ENV_DELETED_ORIGIN_CHANGED' | 'ORIGIN_DELETED_ENV_CHANGED';
