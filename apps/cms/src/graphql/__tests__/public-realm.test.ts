import { describe, expect, it, vi } from 'vitest';
import { GraphQLError, parse, validate } from 'graphql';
import {
  PUBLIC_READ_ONLY_CODE,
  publicReadOnlyRule,
  readableCollections,
  stripSuggestions,
} from '../public-surface';
import type { PermissionBundle } from '../../services/permission-service';
import { buildSiteSchema } from '../schema-builder';
import type { CompiledCollection, CompiledField } from '../../services/schema-service';

function field(name: string, type: string): CompiledField {
  return {
    id: `f-${name}`, name, type, interface: 'input', display: null, label: null, note: null,
    defaultValue: null, nullable: true, unique: false, indexed: false, searchable: false,
    length: null, precision: null, scale: null, special: [], translations: {}, options: {},
    displayOptions: {}, validation: {}, conditions: [], required: false, readonly: false,
    hidden: false, encrypted: false, classification: 'none', versioned: false, rawEnabled: false, width: 'full',
    group: null, sortOrder: 0,
  };
}

const articles: CompiledCollection = {
  id: 'c-articles', name: 'articles', label: null, pluralLabel: null, hidden: false,
  system: false, singleton: false, icon: null, color: null, note: null, primaryKeyField: 'id',
  primaryKeyType: 'nanoid', storageMode: 'jsonb', displayTemplate: null, sortField: null,
  archiveField: null, archiveValue: null, unarchiveValue: null, itemDuplicationFields: [],
  translations: {}, accountability: 'all', versioning: false, meta: {}, systemFields: [],
  fields: [
    field('title', 'string'),
    field('body', 'string'),
    field('slug', 'string'),
    field('summary', 'string'),
  ],
};


/** A collection with the same shape as `articles` but a caller-chosen name/fields. */
function collection(name: string, fieldNames: string[]): CompiledCollection {
  return {
    ...articles,
    id: `c-${name}`,
    name,
    fields: fieldNames.map((f) => field(f, 'string')),
  };
}

// authors (one) --o2m--> books (many): the `books` field on the Authors type is
// a list, giving us a list-inside-a-list for the nested-multiplier test.
const authors = collection('authors', ['name']);
const books = collection('books', ['title']);

type RelationRow = Awaited<ReturnType<Parameters<typeof buildSiteSchema>[0]['listRelations']>>[number];

const authorsBooksRelation = {
  type: 'o2m',
  oneCollection: 'authors',
  manyCollection: 'books',
  manyField: 'author_id',
  aliasField: null,
} as unknown as RelationRow;

function fakeSchemaService(
  collections: CompiledCollection[],
  relations: RelationRow[] = [],
) {
  return {
    listCollections: vi.fn(async () => collections.map((c) => ({ name: c.name }))),
    getCompiled: vi.fn(async (name: string) => collections.find((c) => c.name === name) ?? null),
    listRelations: vi.fn(async () => relations),
  } as unknown as Parameters<typeof buildSiteSchema>[0];
}


const drafts = collection('drafts', ['secret']);

/** Bundle of a public role that may read `articles` and `authors` only. */
const publicBundle = {
  admin: false,
  appAccess: false,
  tfaRequired: false,
  byKey: { 'articles::read': {}, 'authors::read': {}, 'drafts::create': {} },
} as unknown as PermissionBundle;

async function publicSchema() {
  return buildSiteSchema(fakeSchemaService([articles, authors, books, drafts], [authorsBooksRelation]), {
    readOnly: true,
    collections: readableCollections(publicBundle),
  });
}

describe('GraphQL public realm (#356) — abuse cases', () => {
  it('readableCollections keeps only collections with a read permission', () => {
    expect([...readableCollections(publicBundle)].sort()).toEqual(['articles', 'authors']);
  });

  it('the public schema has no Mutation and no Subscription type', async () => {
    const schema = await publicSchema();
    expect(schema.getMutationType()).toBeUndefined();
    expect(schema.getSubscriptionType()).toBeUndefined();
  });

  it('the public schema names only readable collections, also through relations', async () => {
    const schema = await publicSchema();
    const fields = Object.keys(schema.getQueryType()!.getFields()).sort();
    expect(fields).toEqual(['_collections', 'articles', 'articles_by_id', 'authors', 'authors_by_id']);
    expect(schema.getType('Drafts')).toBeUndefined();
    expect(schema.getType('Books')).toBeUndefined();
    // authors --o2m--> books: the relation field is dropped with its target.
    const authorsType = schema.getType('Authors') as { getFields(): Record<string, unknown> };
    expect(Object.keys(authorsType.getFields())).not.toContain('books');
  });

  it.each([
    ['mutation', 'mutation { create_articles(data: {}) { id } }'],
    ['mutation on a write-only collection', 'mutation { create_drafts(data: {}) { id } }'],
    ['subscription', 'subscription { articles_events { itemId } }'],
    ['anonymous mutation alongside a query', '{ articles { id } } mutation M { delete_articles(id: "x") }'],
  ])('rejects a %s at validation time', async (_label, doc) => {
    const schema = await publicSchema();
    const errors = validate(schema, parse(doc), [publicReadOnlyRule]);
    expect(errors.some((e) => e.extensions.code === PUBLIC_READ_ONLY_CODE)).toBe(true);
  });

  it('publicReadOnlyRule refuses writes even against a writable schema', async () => {
    const writable = await buildSiteSchema(fakeSchemaService([articles]));
    const errors = validate(writable, parse('mutation { create_articles(data: {}) { id } }'), [publicReadOnlyRule]);
    expect(errors.map((e) => e.extensions.code)).toEqual([PUBLIC_READ_ONLY_CODE]);
  });

  it('accepts a plain query', async () => {
    const schema = await publicSchema();
    expect(validate(schema, parse('{ articles(limit: 5) { id title } }'), [publicReadOnlyRule])).toEqual([]);
  });

  it('_collections lists readable collections only', async () => {
    const schema = await publicSchema();
    const resolve = schema.getQueryType()!.getFields()._collections!.resolve!;
    expect(await resolve(undefined, {}, {} as never, {} as never)).toEqual(['articles', 'authors']);
  });

  it('stripSuggestions removes "Did you mean" hints that would name schema members', async () => {
    const schema = await publicSchema();
    const [error] = validate(schema, parse('{ article { id } }'));
    expect(error!.message).toMatch(/Did you mean/);
    const stripped = stripSuggestions(error!);
    expect(stripped.message).toBe('Cannot query field "article" on type "Query".');
    expect(stripped.message).not.toMatch(/articles/);
    expect(stripped).toBeInstanceOf(GraphQLError);
  });
});
