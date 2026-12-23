import {
  GraphQLBoolean,
  GraphQLEnumType,
  GraphQLID,
  GraphQLInt,
  GraphQLList,
  GraphQLNonNull,
  GraphQLObjectType,
  GraphQLSchema,
  GraphQLString,
  GraphQLUnionType,
  type GraphQLFieldConfigMap,
  type GraphQLOutputType,
} from 'graphql';
import { JSONScalar, DateTimeScalar } from './scalars';
import { blockTemplatePlugin, mapFieldType, registerRichTextPlugins, resolveFieldValue } from './type-mapping';
import { toGraphQLError } from './errors';
import type { GraphQLContext } from './context';
import { ItemServiceError, relationAlias } from '../services/item-service';
import { FIELD_FORBIDDEN_CODE } from '../services/filter-guard';
import type { LocaleRead } from '../services/locale-resolution';
import { createSiteEventSource } from './realtime-source';
import { isPublicationState } from '../services/publication-state';
import type { SchemaService, CompiledCollection, CompiledField } from '../services/schema-service';
import { isBlocksField, readBlocksOptions } from '../services/blocks';
import { applyFieldMask } from '../services/permission-dsl';

type RelationRow = Awaited<ReturnType<SchemaService['listRelations']>>[number];
type ItemObjectType = GraphQLObjectType<ItemRowish, GraphQLContext>;

/**
 * Structural columns surfaced on every item type. Content fields whose name
 * collides with one of these are skipped (the column wins, mirroring
 * `ItemService.fieldExpression`).
 */
const RESERVED = new Set([
  'id',
  'status',
  'sort',
  'createdAt',
  'updatedAt',
  'userCreated',
  'userUpdated',
  'created_at',
  'updated_at',
  'user_created',
  'user_updated',
  '_data',
  '_locale',
  '_firstPublishedAt',
  '_publishedAt',
  '_hasUnpublishedChanges',
]);

const GRAPHQL_NAME = /^[_A-Za-z][_0-9A-Za-z]*$/;

/** `publicationState` argument (#688): `live` | `preview` | `all`. */
const PublicationStateEnum = new GraphQLEnumType({
  name: 'PublicationState',
  values: { live: { value: 'live' }, preview: { value: 'preview' }, all: { value: 'all' } },
});

/** The context's ItemService for a cohort; the default service when none is asked. */
function itemsForCohort(ctx: GraphQLContext, state: unknown): GraphQLContext['items'] {
  if (!isPublicationState(state) || !ctx.itemsFor) return ctx.items;
  return ctx.itemsFor(state);
}

/**
 * Nested relations follow the cohort of the root field that loaded their
 * parent (#688). Rows are tagged with the service that read them; relation
 * resolvers read through the parent's service and tag what they return.
 */
const ROW_SERVICE = new WeakMap<object, GraphQLContext['items']>();

function tagRows<T>(value: T, svc: GraphQLContext['items']): T {
  const rows = Array.isArray(value) ? value : [value];
  for (const row of rows) {
    if (row && typeof row === 'object') ROW_SERVICE.set(row as object, svc);
  }
  return value;
}

/**
 * Locale resolution (#1164 LM6): a root field's `locale` / `fallback` apply
 * to everything loaded beneath it. Rows are tagged with the resolved request;
 * relation resolvers read with the parent's and tag what they return.
 */
const ROW_LOCALE = new WeakMap<object, LocaleRead>();

function tagLocale<T>(value: T, read: LocaleRead | null): T {
  if (!read) return value;
  const rows = Array.isArray(value) ? value : [value];
  for (const row of rows) {
    if (row && typeof row === 'object') ROW_LOCALE.set(row as object, read);
  }
  return value;
}

const LOCALE_ARGS = {
  locale: { type: GraphQLString, description: 'Return translatable fields as one value in this language.' },
  fallback: {
    type: GraphQLString,
    description: '"true" (the site\'s fallback chain, default), "false", or a comma-separated list of languages. Needs "locale".',
  },
};

async function localeFromArgs(ctx: GraphQLContext, args: { locale?: unknown; fallback?: unknown }): Promise<LocaleRead | null> {
  const locale = typeof args.locale === 'string' ? args.locale : undefined;
  const fallback = typeof args.fallback === 'string' ? args.fallback : undefined;
  if (!locale && !fallback) return null;
  if (!ctx.resolveLocale) return null;
  return ctx.resolveLocale({ locale, fallback });
}

function serviceForRow(src: object, ctx: GraphQLContext): GraphQLContext['items'] {
  return ROW_SERVICE.get(src) ?? ctx.items;
}

/** `articles` → `Articles`, `blog_posts` → `BlogPosts`. */
function pascalCase(name: string): string {
  return name
    .split('_')
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join('');
}

type ItemRowish = { data?: Record<string, unknown> | null } & Record<string, unknown>;

/**
 * Builds the GraphQL object type for one compiled collection.
 *
 * `registry` holds the (lazily-resolved) object type for every collection so
 * relation fields can reference sibling types; `relations` is the full
 * per-site relation list. m2o/o2m relations are surfaced as nested fields
 * resolved lazily through `ItemService` (which keeps permission/tenancy
 * enforcement). m2m/m2a are left to the `JSON` escape hatch for now.
 */
function buildItemType(
  coll: CompiledCollection,
  registry: Map<string, ItemObjectType>,
  relations: RelationRow[],
  blocks?: BlockTypeFactory,
): ItemObjectType {
  return new GraphQLObjectType<ItemRowish, GraphQLContext>({
    name: pascalCase(coll.name),
    description: coll.note ?? `Items of the "${coll.name}" collection.`,
    fields: () => {
      const fields: GraphQLFieldConfigMap<ItemRowish, GraphQLContext> = {
        id: { type: new GraphQLNonNull(GraphQLID), resolve: (src) => src.id },
        status: { type: GraphQLString, resolve: (src) => src.status },
        sort: { type: GraphQLInt, resolve: (src) => src.sort },
        createdAt: { type: DateTimeScalar, resolve: (src) => src.createdAt },
        updatedAt: { type: DateTimeScalar, resolve: (src) => src.updatedAt },
        userCreated: { type: GraphQLString, resolve: (src) => src.userCreated },
        userUpdated: { type: GraphQLString, resolve: (src) => src.userUpdated },
        // Escape hatch: the full (permission-masked) data blob.
        _data: { type: JSONScalar, resolve: (src) => src.data ?? {} },
        // Publication state (#687). Underscore-prefixed so a content field
        // named `publishedAt` keeps its name.
        _firstPublishedAt: { type: DateTimeScalar, resolve: (src) => src.firstPublishedAt ?? null },
        _publishedAt: { type: DateTimeScalar, resolve: (src) => src.publishedAt ?? null },
        _hasUnpublishedChanges: { type: GraphQLBoolean, resolve: (src) => src.hasUnpublishedChanges === true },
        // Locale resolution (#1164 LM6): null unless the query passed `locale`.
        _locale: {
          type: JSONScalar,
          description: 'With `locale`: `{ locale, fallbacks }`, where `fallbacks` maps each field that had no value in that language to the language it came from.',
          resolve: (src) => {
            const read = ROW_LOCALE.get(src);
            if (!read) return null;
            return { locale: read.locale, fallbacks: (typeof src.id === 'string' && read.fallbacks.get(src.id)) || {} };
          },
        },
      };

      for (const field of coll.fields) {
        if (RESERVED.has(field.name) || !GRAPHQL_NAME.test(field.name)) continue;
        const zone = blocks?.unionFor(coll.name, field);
        if (zone) {
          fields[field.name] = blocksFieldConfig(zone, field, (src: ItemRowish) => (src.data ?? {})[field.name]);
          continue;
        }
        fields[field.name] = {
          type: mapFieldType(field),
          description: field.note ?? undefined,
          resolve: (src) => resolveFieldValue(field, (src.data ?? {})[field.name]),
        };
      }

      addRelationFields(coll, fields, registry, relations);
      return fields;
    },
  });
}

// ---------------------------------------------------------------------------
// Dynamic zones (#748): `blocks` fields → list of a per-field union type
// ---------------------------------------------------------------------------

interface BlockSource {
  id: string;
  type: string;
  data: Record<string, unknown>;
}

/** Fields every block object type carries; template fields by these names are skipped. */
const BLOCK_RESERVED = new Set(['id', 'type', '_data', '__typename']);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Normalise a stored zone for GraphQL: `null`/missing/non-array → `[]`, and
 * blocks whose type is not a member of the union (template since deleted,
 * hand-written data) are dropped instead of failing union resolution.
 */
export function normalizeBlocksForRead(value: unknown, members: ReadonlySet<string>): BlockSource[] {
  if (!Array.isArray(value)) return [];
  const out: BlockSource[] = [];
  for (const raw of value) {
    if (!isPlainObject(raw) || typeof raw.type !== 'string' || !members.has(raw.type)) continue;
    out.push({
      id: typeof raw.id === 'string' ? raw.id : '',
      type: raw.type,
      data: isPlainObject(raw.data) ? raw.data : {},
    });
  }
  return out;
}

function blocksFieldConfig<TSource>(
  entry: { union: GraphQLUnionType; members: ReadonlySet<string> },
  field: CompiledField,
  read: (src: TSource) => unknown,
) {
  return {
    type: new GraphQLNonNull(new GraphQLList(new GraphQLNonNull(entry.union))) as GraphQLOutputType,
    description: field.note ?? `Dynamic zone "${field.name}" (ordered blocks).`,
    resolve: (src: TSource) => normalizeBlocksForRead(read(src), entry.members),
  };
}

/**
 * Builds one GraphQL object type per block template (`<Template>Block`) and
 * one union per `blocks` field (`<Collection><Field>Blocks`). Names are
 * allocated eagerly in sorted order so they are deterministic, and suffixed
 * on collision with an existing type name. A union is keyed by the field's
 * owning collection, so the same field is one union whether it is reached
 * from the collection's item type or from its block type (nested zones).
 */
class BlockTypeFactory {
  private readonly blockTypes = new Map<string, GraphQLObjectType<BlockSource, GraphQLContext>>();
  private readonly unions = new Map<string, { union: GraphQLUnionType; members: ReadonlySet<string> } | null>();

  constructor(
    private readonly collections: ReadonlyMap<string, CompiledCollection>,
    private readonly usedNames: Set<string>,
  ) {
    const sorted = [...collections.values()].sort((a, b) => a.name.localeCompare(b.name));
    for (const coll of sorted) {
      for (const field of [...coll.fields].sort((a, b) => a.name.localeCompare(b.name))) {
        if (isBlocksField(field) && GRAPHQL_NAME.test(field.name)) this.unionFor(coll.name, field);
      }
    }
  }

  private allocate(base: string): string {
    let name = base;
    for (let n = 2; this.usedNames.has(name); n++) name = `${base}${n}`;
    this.usedNames.add(name);
    return name;
  }

  unionFor(
    owner: string,
    field: CompiledField,
  ): { union: GraphQLUnionType; members: ReadonlySet<string> } | null {
    if (!isBlocksField(field)) return null;
    const key = `${owner}.${field.name}`;
    if (this.unions.has(key)) return this.unions.get(key) ?? null;

    const members = readBlocksOptions(field.options).allowedBlocks.filter(
      (name) => this.collections.has(name) && GRAPHQL_NAME.test(name),
    );
    if (members.length === 0) {
      this.unions.set(key, null);
      return null;
    }
    const memberTypes = members.map((name) => this.blockType(name));
    const byType = new Map(members.map((name, i) => [name, memberTypes[i]!]));
    const union = new GraphQLUnionType({
      name: this.allocate(`${pascalCase(owner)}${pascalCase(field.name)}Blocks`),
      description: `Blocks allowed in ${owner}.${field.name}: ${members.join(', ')}.`,
      types: memberTypes,
      // Discriminator: the stored block `type` names the template.
      resolveType: (value: BlockSource) => byType.get(value.type)?.name,
    });
    const entry = { union, members: new Set(members) };
    this.unions.set(key, entry);
    return entry;
  }

  private blockType(template: string): GraphQLObjectType<BlockSource, GraphQLContext> {
    const existing = this.blockTypes.get(template);
    if (existing) return existing;
    const coll = this.collections.get(template)!;
    const type: GraphQLObjectType<BlockSource, GraphQLContext> = new GraphQLObjectType<BlockSource, GraphQLContext>({
      name: this.allocate(`${pascalCase(template)}Block`),
      description: `A "${template}" block.`,
      fields: () => {
        const fields: GraphQLFieldConfigMap<BlockSource, GraphQLContext> = {
          id: { type: new GraphQLNonNull(GraphQLID), resolve: (src) => src.id },
          type: { type: new GraphQLNonNull(GraphQLString), resolve: (src) => src.type },
          _data: { type: JSONScalar, resolve: (src) => src.data },
        };
        for (const field of coll.fields) {
          if (BLOCK_RESERVED.has(field.name) || !GRAPHQL_NAME.test(field.name)) continue;
          const zone = this.unionFor(coll.name, field);
          if (zone) {
            fields[field.name] = blocksFieldConfig(zone, field, (src: BlockSource) => src.data[field.name]);
            continue;
          }
          fields[field.name] = {
            type: mapFieldType(field),
            description: field.note ?? undefined,
            resolve: (src) => resolveFieldValue(field, src.data[field.name]),
          };
        }
        return fields;
      },
    });
    this.blockTypes.set(template, type);
    return type;
  }
}

/** Adds nested m2o/o2m relation fields to an item type's field map. */
function addRelationFields(
  coll: CompiledCollection,
  fields: GraphQLFieldConfigMap<ItemRowish, GraphQLContext>,
  registry: Map<string, ItemObjectType>,
  relations: RelationRow[],
): void {
  for (const rel of relations) {
    // m2o — this collection holds the foreign key to a single parent.
    if (rel.type === 'm2o' && rel.manyCollection === coll.name) {
      const alias = relationAlias(rel);
      const target = registry.get(rel.oneCollection);
      if (!target || !GRAPHQL_NAME.test(alias) || fields[alias]) continue;
      fields[alias] = {
        type: target,
        description: `Related ${rel.oneCollection} (m2o).`,
        resolve: async (src, _args, ctx) => {
          const fk = (src.data ?? {})[rel.manyField];
          if (typeof fk !== 'string' || !fk) return null;
          try {
            const svc = serviceForRow(src, ctx);
            const read = ROW_LOCALE.get(src) ?? null;
            const parent = read
              ? await svc.detail(rel.oneCollection, fk, undefined, undefined, { locale: read })
              : await svc.detail(rel.oneCollection, fk);
            return tagLocale(tagRows(parent, svc), read);
          } catch (err) {
            if (err instanceof ItemServiceError && err.code === 'NOT_FOUND') return null;
            throw toGraphQLError(err);
          }
        },
      };
      continue;
    }

    // o2m — children in another collection point back at this item's id.
    if (rel.type === 'o2m' && rel.oneCollection === coll.name) {
      const alias = relationAlias(rel);
      const target = registry.get(rel.manyCollection);
      if (!target || !GRAPHQL_NAME.test(alias) || fields[alias]) continue;
      fields[alias] = {
        type: new GraphQLNonNull(new GraphQLList(new GraphQLNonNull(target))),
        args: { limit: { type: GraphQLInt }, offset: { type: GraphQLInt } },
        description: `Related ${rel.manyCollection} (o2m).`,
        resolve: async (src, args, ctx) => {
          if (typeof src.id !== 'string') return [];
          try {
            const svc = serviceForRow(src, ctx);
            const read = ROW_LOCALE.get(src) ?? null;
            const res = await svc.list(rel.manyCollection, {
              filter: { [rel.manyField]: { _eq: src.id } },
              limit: args.limit,
              offset: args.offset,
              locale: read,
            });
            return tagLocale(tagRows(res.data, svc), read);
          } catch (err) {
            // The child lookup filters on the FK field. A caller who cannot
            // read that field would learn the hidden link through this field,
            // so it resolves to no children — the same answer for every parent,
            // independent of data (#738), rather than an error per parent.
            if (err instanceof ItemServiceError && err.code === FIELD_FORBIDDEN_CODE) return [];
            throw toGraphQLError(err);
          }
        },
      };
    }
  }
}

/** Builds a complete per-site GraphQL schema from the compiled collections. */
export interface BuildSiteSchemaOptions {
  /**
   * Leave out the Mutation and Subscription types entirely (#356, public
   * realm). A read-only schema cannot express a write, so no validation rule
   * or resolver check is the only thing standing between a caller and it.
   */
  readOnly?: boolean;
  /**
   * Only these collections get types and root fields. Used for the public
   * realm, so the schema does not name collections the caller cannot read.
   * Resolvers still check every read through `ItemService`.
   */
  collections?: ReadonlySet<string>;
  /**
   * Read field mask per collection (public realm): fields outside it are left
   * out of the collection's type, so the schema does not name them either.
   * `id` is always present. Resolvers still mask every value.
   */
  fieldMasks?: ReadonlyMap<string, readonly string[]>;
}

export async function buildSiteSchema(
  schemaService: SchemaService,
  options: BuildSiteSchemaOptions = {},
): Promise<GraphQLSchema> {
  const collectionRows = await schemaService.listCollections();
  const compiled: CompiledCollection[] = [];
  for (const row of collectionRows) {
    if (!GRAPHQL_NAME.test(row.name)) continue;
    if (options.collections && !options.collections.has(row.name)) continue;
    const c = await schemaService.getCompiled(row.name);
    if (!c) continue;
    const mask = options.fieldMasks?.get(row.name);
    if (mask) {
      const allowed = new Set(applyFieldMask(c.fields.map((f) => f.name), [...mask]));
      compiled.push({ ...c, fields: c.fields.filter((f) => allowed.has(f.name)) });
    } else {
      compiled.push(c);
    }
  }

  const relations = await schemaService.listRelations();

  // Build every object type up front so relation fields (resolved lazily via
  // the `fields` thunk) can reference sibling types from the registry.
  const registry = new Map<string, ItemObjectType>();
  const usedNames = new Set<string>([
    'Query',
    'Mutation',
    'Subscription',
    'ItemEvent',
    'JSON',
    'DateTime',
    ...compiled.map((c) => pascalCase(c.name)),
  ]);
  const blocks = new BlockTypeFactory(new Map(compiled.map((c) => [c.name, c])), usedNames);
  for (const coll of compiled) {
    registry.set(coll.name, buildItemType(coll, registry, relations, blocks));
  }

  const queryFields: GraphQLFieldConfigMap<unknown, GraphQLContext> = {
    // Always-present meta field guarantees a non-empty Query type even when
    // a fresh site has no collections yet.
    _collections: {
      type: new GraphQLNonNull(new GraphQLList(new GraphQLNonNull(GraphQLString))),
      description: 'Names of collections exposed by this schema.',
      resolve: () => compiled.map((c) => c.name),
    },
  };
  const mutationFields: GraphQLFieldConfigMap<unknown, GraphQLContext> = {};
  const subscriptionFields: GraphQLFieldConfigMap<unknown, GraphQLContext> = {};

  // Shared payload type for all mutation-event subscriptions.
  const itemEventType = new GraphQLObjectType({
    name: 'ItemEvent',
    description: 'A create/update/delete event for an item.',
    fields: {
      collection: { type: new GraphQLNonNull(GraphQLString) },
      action: { type: new GraphQLNonNull(GraphQLString) },
      itemId: { type: new GraphQLNonNull(GraphQLID) },
      item: { type: JSONScalar },
    },
  });

  for (const coll of compiled) {
    const name = coll.name;
    const itemType = registry.get(name)!;

    // Query.<collection> — list with filter/sort/paginate. Full-text search is
    // served by the dedicated /api/v1/search endpoint, not this list resolver.
    queryFields[name] = {
      type: new GraphQLNonNull(new GraphQLList(new GraphQLNonNull(itemType))),
      args: {
        filter: { type: JSONScalar },
        sort: { type: new GraphQLList(new GraphQLNonNull(GraphQLString)) },
        limit: { type: GraphQLInt },
        offset: { type: GraphQLInt },
        status: { type: GraphQLString },
        publicationState: { type: PublicationStateEnum },
        modifiedSincePublish: { type: GraphQLBoolean },
        ...LOCALE_ARGS,
      },
      resolve: async (_src, args, ctx) => {
        try {
          const svc = itemsForCohort(ctx, args.publicationState);
          const read = await localeFromArgs(ctx, args);
          const res = await svc.list(name, {
            locale: read,
            filter: args.filter,
            sort: args.sort,
            limit: args.limit,
            offset: args.offset,
            status: args.status,
            modifiedSincePublish: args.modifiedSincePublish === true,
          });
          return tagLocale(tagRows(res.data, svc), read);
        } catch (err) {
          throw toGraphQLError(err);
        }
      },
    };

    // Query.<collection>_by_id — single item.
    queryFields[`${name}_by_id`] = {
      type: itemType,
      args: { id: { type: new GraphQLNonNull(GraphQLID) }, publicationState: { type: PublicationStateEnum }, ...LOCALE_ARGS },
      resolve: async (_src, args, ctx) => {
        try {
          const svc = itemsForCohort(ctx, args.publicationState);
          const read = await localeFromArgs(ctx, args);
          const item = read
            ? await svc.detail(name, args.id, undefined, undefined, { locale: read })
            : await svc.detail(name, args.id);
          return tagLocale(tagRows(item, svc), read);
        } catch (err) {
          throw toGraphQLError(err);
        }
      },
    };

    if (options.readOnly) continue;

    // Mutation.create_<collection>
    mutationFields[`create_${name}`] = {
      type: new GraphQLNonNull(itemType),
      args: {
        data: { type: new GraphQLNonNull(JSONScalar) },
        status: { type: GraphQLString },
        sort: { type: GraphQLInt },
      },
      resolve: async (_src, args, ctx) => {
        try {
          return await ctx.items.create(name, { data: args.data, status: args.status, sort: args.sort });
        } catch (err) {
          throw toGraphQLError(err);
        }
      },
    };

    // Mutation.update_<collection>
    mutationFields[`update_${name}`] = {
      type: new GraphQLNonNull(itemType),
      args: {
        id: { type: new GraphQLNonNull(GraphQLID) },
        data: { type: JSONScalar },
        status: { type: GraphQLString },
        sort: { type: GraphQLInt },
      },
      resolve: async (_src, args, ctx) => {
        try {
          return await ctx.items.patch(name, args.id, { data: args.data, status: args.status, sort: args.sort });
        } catch (err) {
          throw toGraphQLError(err);
        }
      },
    };

    // Mutation.delete_<collection> — soft delete, returns success boolean.
    mutationFields[`delete_${name}`] = {
      type: new GraphQLNonNull(GraphQLBoolean),
      args: { id: { type: new GraphQLNonNull(GraphQLID) } },
      resolve: async (_src, args, ctx) => {
        try {
          await ctx.items.softDelete(name, args.id);
          return true;
        } catch (err) {
          throw toGraphQLError(err);
        }
      },
    };

    // Subscription.<collection>_events — streams item mutation events via the
    // SiteRoom realtime channel (Cloudflare). No-op where realtime is absent.
    subscriptionFields[`${name}_events`] = {
      type: new GraphQLNonNull(itemEventType),
      description: `Create/update/delete events for the "${name}" collection.`,
      subscribe: (_src, _args, ctx) =>
        createSiteEventSource(ctx.realtimeNamespace, ctx.siteId, ctx.userId, name),
      resolve: (payload) => payload,
    };
  }

  const schema = new GraphQLSchema({
    query: new GraphQLObjectType({ name: 'Query', fields: queryFields }),
    // Mutation/Subscription types must be non-empty; omit on a collection-less site.
    mutation:
      Object.keys(mutationFields).length > 0
        ? new GraphQLObjectType({ name: 'Mutation', fields: mutationFields })
        : undefined,
    subscription:
      Object.keys(subscriptionFields).length > 0
        ? new GraphQLObjectType({ name: 'Subscription', fields: subscriptionFields })
        : undefined,
  });
  // Custom rich-text blocks named after a collection render through its display template (#697).
  registerRichTextPlugins(schema, [blockTemplatePlugin(compiled)]);
  return schema;
}
