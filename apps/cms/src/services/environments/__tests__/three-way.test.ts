import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { changeKey, threeWay, type FieldDef, type ItemData } from '../three-way';

/** Three-way item merge (#853 Phase E, task 8.1–8.2; Req 9.2–9.4, 9.7, 9.8). */

const FIELDS: FieldDef[] = [
  { name: 'title', localized: false },
  { name: 'body', localized: false },
  { name: 'tags', localized: false },
  { name: 'name', localized: true },
];

describe('threeWay', () => {
  const base = { title: 'A', body: 'x', tags: ['a'], name: { en: 'Hi', vi: 'Chào' } };

  it('takes the side that changed and leaves origin-only changes alone', () => {
    const r = threeWay({ base, origin: { ...base, body: 'origin edit' }, env: { ...base, title: 'B' }, fields: FIELDS });
    expect(r.auto.map(changeKey)).toEqual(['title']);
    expect(r.conflicts).toEqual([]);
    expect(r.patch).toEqual({ title: 'B' });
  });

  it('flags a field both sides changed differently, and accepts the same change', () => {
    const r = threeWay({ base, origin: { ...base, title: 'O', body: 'same' }, env: { ...base, title: 'E', body: 'same' }, fields: FIELDS });
    expect(r.conflicts).toMatchObject([{ field: 'title', base: 'A', origin: 'O', env: 'E', reason: 'BOTH_CHANGED' }]);
    expect(r.unresolved).toEqual(['title']);
    expect(r.patch).toEqual({});
  });

  it('merges a localized field per locale', () => {
    const r = threeWay({
      base,
      origin: { ...base, name: { en: 'Hello', vi: 'Chào' } },
      env: { ...base, name: { en: 'Hi', vi: 'Xin chào', fr: 'Salut' } },
      fields: FIELDS,
    });
    expect(r.conflicts).toEqual([]);
    expect(r.auto.map(changeKey)).toEqual(['name:fr', 'name:vi']);
    expect(r.patch).toEqual({ name: { en: 'Hello', fr: 'Salut', vi: 'Xin chào' } });
  });

  it('treats arrays as one value and applies resolutions (origin, environment, custom)', () => {
    const origin = { ...base, tags: ['a', 'o'], title: 'O', body: 'ob' };
    const env = { ...base, tags: ['a', 'e'], title: 'E', body: 'eb' };
    const r = threeWay({ base, origin, env, fields: FIELDS, resolutions: { tags: 'environment', title: 'origin', body: { custom: 'both' } } });
    expect(r.conflicts.map(changeKey)).toEqual(['body', 'tags', 'title']);
    expect(r.unresolved).toEqual([]);
    expect(r.patch).toEqual({ tags: ['a', 'e'], body: 'both' });
  });

  it('never overrides a pinned origin field, and without a base never guesses', () => {
    const pinned = threeWay({ base, origin: base, env: { ...base, title: 'E' }, fields: FIELDS, pinned: ['title'] });
    expect(pinned.conflicts).toMatchObject([{ field: 'title', reason: 'PINNED' }]);
    expect(pinned.patch).toEqual({});
    const noBase = threeWay({ base: null, origin: { title: 'O', body: 'x' }, env: { title: 'E', body: 'x' }, fields: FIELDS });
    expect(noBase.conflicts).toMatchObject([{ field: 'title', reason: 'BASE_MISSING' }]);
    expect(noBase.auto).toEqual([]);
  });

  it('clears a field the environment removed (null and absent are the same)', () => {
    const r = threeWay({ base, origin: base, env: { ...base, body: null }, fields: FIELDS });
    expect(r.patch).toEqual({ body: null });
    expect(threeWay({ base: { a: null }, origin: {}, env: { a: undefined }, fields: [] }).patch).toEqual({});
  });

  describe('properties', () => {
    const val = fc.oneof(fc.constant(undefined), fc.constantFrom('a', 'b', 'c'), fc.constantFrom(['x'], ['y']));
    const locales = fc.dictionary(fc.constantFrom('en', 'vi', 'fr'), fc.constantFrom('1', '2', '3'), { maxKeys: 3 });
    const data: fc.Arbitrary<ItemData> = fc.record({ title: val, body: val, name: fc.option(locales, { nil: undefined }) }, { requiredKeys: [] });
    /** Apply a patch to the origin as the item write would. */
    const apply = (origin: ItemData, patch: ItemData) => ({ ...origin, ...patch });
    const norm = (d: ItemData) => JSON.parse(JSON.stringify(Object.fromEntries(Object.entries(d).filter(([, v]) => v !== null && v !== undefined && !(typeof v === 'object' && !Array.isArray(v) && Object.keys(v as object).length === 0)))));

    it('nobody changed → nothing to write; one side changed → that side', () => {
      fc.assert(fc.property(data, data, (base, env) => {
        const none = threeWay({ base, origin: base, env: base, fields: FIELDS });
        expect(none.patch).toEqual({});
        expect(none.conflicts).toEqual([]);
        const envOnly = threeWay({ base, origin: base, env, fields: FIELDS });
        expect(envOnly.conflicts).toEqual([]);
        expect(norm(apply(base, envOnly.patch))).toEqual(norm(env));
        const originOnly = threeWay({ base, origin: env, env: base, fields: FIELDS });
        expect(originOnly.patch).toEqual({});
        expect(originOnly.conflicts).toEqual([]);
      }));
    });

    it('is symmetric in which fields conflict, and resolutions give the chosen side', () => {
      fc.assert(fc.property(data, data, data, (base, origin, env) => {
        const ab = threeWay({ base, origin, env, fields: FIELDS });
        const ba = threeWay({ base, origin: env, env: origin, fields: FIELDS });
        expect(ab.conflicts.map(changeKey).sort()).toEqual(ba.conflicts.map(changeKey).sort());
        const keys = ab.conflicts.map(changeKey);
        const takeEnv = threeWay({ base, origin, env, fields: FIELDS, resolutions: Object.fromEntries(keys.map((k) => [k, 'environment' as const])) });
        const takeOrigin = threeWay({ base, origin, env, fields: FIELDS, resolutions: Object.fromEntries(keys.map((k) => [k, 'origin' as const])) });
        expect(takeEnv.unresolved).toEqual([]);
        // Every conflicting unit ends up with the chosen side's value.
        const valueOf = (d: ItemData, k: string) => {
          const [f, l] = k.split(':');
          const v = d[f!];
          return l ? (v as Record<string, unknown> | undefined)?.[l] ?? null : v ?? null;
        };
        for (const k of keys) {
          expect(valueOf(apply(origin, takeEnv.patch), k)).toEqual(valueOf(env, k));
          expect(valueOf(apply(origin, takeOrigin.patch), k)).toEqual(valueOf(origin, k));
        }
      }));
    });
  });
});
