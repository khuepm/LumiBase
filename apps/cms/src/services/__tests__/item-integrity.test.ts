import { describe, expect, it, vi } from 'vitest';
import { applyFieldDefaults, assertManyToOneTargets, assertUniqueValues, ItemIntegrityError } from '../item-integrity';
import type { CompiledField } from '../schema-service';

/** B240–B242 — the parts of write-time integrity that need no database. */

const field = (over: Partial<CompiledField>): CompiledField => ({
  id: over.name ?? 'f', name: 'f', type: 'string', interface: 'input', display: null, label: null, note: null,
  defaultValue: null, nullable: true, unique: false, indexed: false, searchable: false, length: null, precision: null,
  scale: null, special: [], translations: {}, options: {}, displayOptions: {}, validation: {}, conditions: [],
  required: false, readonly: false, hidden: false,
  ...over,
} as CompiledField);

describe('applyFieldDefaults (B242)', () => {
  const fields = [
    field({ name: 'status', defaultValue: 'draft' }),
    field({ name: 'tags', type: 'json', defaultValue: ['a'] }),
    field({ name: 'count', type: 'integer', defaultValue: 0 }),
    field({ name: 'flag', type: 'boolean', defaultValue: false }),
    field({ name: 'none' }),
    field({ name: 'alias_view', type: 'alias', defaultValue: 'x' }),
    field({ name: 'children', special: ['o2m'], defaultValue: [] }),
  ];

  it('fills absent keys only, including falsy defaults', () => {
    expect(applyFieldDefaults(fields, { title: 't' })).toEqual({ title: 't', status: 'draft', tags: ['a'], count: 0, flag: false });
  });

  it('keeps explicit values, null included', () => {
    expect(applyFieldDefaults(fields, { status: null, count: 5 })).toMatchObject({ status: null, count: 5 });
  });

  it('never fills alias or relational views', () => {
    const out = applyFieldDefaults(fields, {});
    expect(out).not.toHaveProperty('alias_view');
    expect(out).not.toHaveProperty('children');
  });

  it('copies defaults (no shared mutable value) and leaves the input untouched', () => {
    const input = {};
    const a = applyFieldDefaults(fields, input);
    const b = applyFieldDefaults(fields, input);
    (a['tags'] as string[]).push('mutated');
    expect(b['tags']).toEqual(['a']);
    expect(input).toEqual({});
  });
});

describe('assertUniqueValues (B240)', () => {
  const scope = { siteId: 's', collectionId: 'c', collectionName: 'posts', fields: [field({ name: 'slug', unique: true }), field({ name: 'secret', unique: true, encrypted: true } as never)] };

  it('refuses a duplicate inside one batch before touching the database', async () => {
    const tx = { execute: vi.fn(), select: vi.fn() };
    await expect(assertUniqueValues(tx as never, scope, [{ id: '1', data: { slug: 'a' } }, { id: '2', data: { slug: 'a' } }]))
      .rejects.toMatchObject({ code: 'RECORD_NOT_UNIQUE', status: 409, field: 'slug' });
    expect(tx.execute).not.toHaveBeenCalled();
  });

  it('skips null values, absent keys and encrypted fields', async () => {
    const tx = { execute: vi.fn(), select: vi.fn() };
    await assertUniqueValues(tx as never, scope, [{ id: '1', data: { slug: null, secret: 'x' } }, { id: '2', data: {} }]);
    expect(tx.execute).not.toHaveBeenCalled();
  });
});

describe('assertManyToOneTargets (B241)', () => {
  it('refuses a value that cannot be an id before any lookup', async () => {
    const select = vi.fn(() => ({ from: () => ({ where: async () => [{ manyField: 'author', oneCollection: 'authors', type: 'm2o' }] }) }));
    const tx = { select, execute: vi.fn() };
    const scope = { siteId: 's', collectionId: 'c', collectionName: 'posts', fields: [] };
    const error = await assertManyToOneTargets(tx as never, scope, [{ id: '1', data: { author: { name: 'x' } } }]).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ItemIntegrityError);
    expect(error).toMatchObject({ code: 'INVALID_FOREIGN_KEY', status: 400 });
    expect(tx.execute).not.toHaveBeenCalled();
  });
});
