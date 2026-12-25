import { createYoga, type Plugin } from 'graphql-yoga';
import { GraphQLError, NoSchemaIntrospectionCustomRule, type GraphQLSchema } from 'graphql';
import type { Context } from 'hono';
import type { AppEnv } from '../env';
import { buildGraphQLContext } from './context';
import { buildSiteSchema } from './schema-builder';
import { depthLimitRule } from './depth-limit';
import { costLimitRule } from './cost-limit';
import { SchemaService } from '../services/schema-service';
import { permissionServiceForRequest } from '../services/item-service-factory';
import { readOpenApiConfig, realmAllowed } from '../services/openapi/openapi-config';
import {
  PUBLIC_DEFAULT_MAX_COST,
  PUBLIC_MAX_QUERY_DEPTH,
  publicReadOnlyRule,
  readFieldMasks,
  readableCollections,
  stripSuggestions,
} from './public-surface';

/**
 * GraphQL surface — GraphQL Yoga mounted on the authenticated `/api/v1`
 * Hono sub-app, so it inherits the full tenant → db → auth → RLS middleware
 * chain. The schema is built dynamically per-site from the collections/
 * fields manifest and resolvers delegate to `ItemService`, so multi-tenancy,
 * permission masks, soft-deletes, revisions, HITL pins, realtime and search
 * indexing all come for free.
 */

interface ServerContext {
  honoCtx: Context<AppEnv>;
  /** Set for an anonymous caller (#356): the read-only public surface. */
  publicRealm?: { schema: GraphQLSchema; introspection: boolean };
}

/**
 * Per-site schema cache. `GraphQLSchema` objects are not serialisable so we
 * keep them in-process (edge isolates are short-lived) with a short TTL; a
 * schema change therefore propagates within `SCHEMA_TTL_MS`. Call
 * `invalidateSiteSchema(siteId)` to drop a cached schema immediately.
 */
const SCHEMA_TTL_MS = 60_000;
const schemaCache = new Map<string, { schema: GraphQLSchema; expiresAt: number }>();

export function invalidateSiteSchema(siteId: string): void {
  schemaCache.delete(siteId);
  for (const key of publicSchemaCache.keys()) {
    if (key.startsWith(`${siteId}::`)) publicSchemaCache.delete(key);
  }
}

/**
 * Public-realm schemas (#356), keyed by site AND the set of collections the
 * `public` role may read, so a permission change yields a different entry at
 * once rather than after the TTL.
 */
const publicSchemaCache = new Map<string, { schema: GraphQLSchema; expiresAt: number }>();

async function getPublicSchema(c: Context<AppEnv>): Promise<GraphQLSchema> {
  const siteId = c.get('siteId');
  const bundle = await permissionServiceForRequest(c).bundle();
  const readable = readableCollections(bundle);
  const fieldMasks = readFieldMasks(bundle);
  const key = `${siteId}::${JSON.stringify([...fieldMasks.entries()].sort(([a], [b]) => a.localeCompare(b)))}`;
  const cached = publicSchemaCache.get(key);
  if (cached && cached.expiresAt > Date.now()) return cached.schema;
  const schemaService = new SchemaService({ db: c.get('db'), siteId, cache: c.get('runtime').cache });
  const schema = await buildSiteSchema(schemaService, { readOnly: true, collections: readable, fieldMasks });
  publicSchemaCache.set(key, { schema, expiresAt: Date.now() + SCHEMA_TTL_MS });
  return schema;
}

async function getSiteSchema(c: Context<AppEnv>): Promise<GraphQLSchema> {
  const siteId = c.get('siteId');
  const cached = schemaCache.get(siteId);
  if (cached && cached.expiresAt > Date.now()) return cached.schema;

  const schemaService = new SchemaService({
    db: c.get('db'),
    siteId,
    cache: c.get('runtime').cache,
  });
  const schema = await buildSiteSchema(schemaService);
  schemaCache.set(siteId, { schema, expiresAt: Date.now() + SCHEMA_TTL_MS });
  return schema;
}

/** GraphiQL + introspection are only exposed outside production. */
function isDevEnv(c: Context<AppEnv>): boolean {
  return c.env.LUMIBASE_DEV_AUTH === 'true' || (c.env.LUMIBASE_ENV ?? '').toLowerCase() !== 'production';
}

/** Maximum field nesting depth accepted by an operation (abuse guard). */
const MAX_QUERY_DEPTH = 12;

/** Defaults for the static cost limiter (see `cost-limit.ts`). */
const DEFAULT_MAX_COST = 1000;
const DEFAULT_LIST_SIZE = 20;
const DEFAULT_MAX_LIST_MULTIPLIER = 100;

/** Parse a positive integer from env, falling back on invalid/absent values. */
function gqlInt(value: string | undefined, fallback: number): number {
  if (!value) return fallback;
  const n = Number.parseInt(value, 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

/**
 * Hardening: always cap query depth and cost; disable schema introspection in
 * production. `context` here is the server context (`{ honoCtx }`),
 * available before the full GraphQL context is built (see envelop
 * orchestrator — `onValidate` receives `initialContext`).
 */
const hardeningPlugin: Plugin<ServerContext> = {
  onValidate({ addValidationRule, context }) {
    const server = context as Partial<ServerContext> | undefined;
    const honoCtx = server?.honoCtx;
    const env = honoCtx?.env ?? ({} as AppEnv['Bindings']);
    const publicRealm = server?.publicRealm;
    addValidationRule(
      depthLimitRule(
        publicRealm
          ? gqlInt(env.LUMIBASE_GQL_PUBLIC_MAX_DEPTH, PUBLIC_MAX_QUERY_DEPTH)
          : MAX_QUERY_DEPTH,
      ),
    );
    addValidationRule(
      costLimitRule({
        maxCost: publicRealm
          ? gqlInt(env.LUMIBASE_GQL_PUBLIC_MAX_COST, PUBLIC_DEFAULT_MAX_COST)
          : gqlInt(env.LUMIBASE_GQL_MAX_COST, DEFAULT_MAX_COST),
        defaultListSize: gqlInt(env.LUMIBASE_GQL_DEFAULT_LIST_SIZE, DEFAULT_LIST_SIZE),
        maxListMultiplier: gqlInt(env.LUMIBASE_GQL_MAX_LIST_MULTIPLIER, DEFAULT_MAX_LIST_MULTIPLIER),
      }),
    );
    if (publicRealm) {
      addValidationRule(publicReadOnlyRule);
      // Dev mode does not open introspection to anonymous callers: only the
      // site's own switch does.
      if (!publicRealm.introspection) addValidationRule(NoSchemaIntrospectionCustomRule);
      return ({ valid, result, setResult }) => {
        if (!valid) setResult(result.map((e) => (e instanceof GraphQLError ? stripSuggestions(e) : e)));
      };
    }
    if (honoCtx && !isDevEnv(honoCtx)) {
      addValidationRule(NoSchemaIntrospectionCustomRule);
    }
    return undefined;
  },
};

const yoga = createYoga<ServerContext>({
  graphqlEndpoint: '/api/v1/graphql',
  landingPage: false,
  maskedErrors: true,
  graphiql: (_request, ctx) =>
    ctx && !ctx.publicRealm && isDevEnv(ctx.honoCtx) ? { title: 'LumiBase GraphQL' } : false,
  schema: ({ honoCtx, publicRealm }) => publicRealm?.schema ?? getSiteSchema(honoCtx),
  context: ({ honoCtx }) => buildGraphQLContext(honoCtx),
  plugins: [hardeningPlugin],
});

/** Hono handler — forwards the raw request and stashes the Hono context. */
export async function handleGraphQL(c: Context<AppEnv>): Promise<Response> {
  if (c.get('auth')?.type === 'anonymous') {
    const [schema, openApi] = await Promise.all([
      getPublicSchema(c),
      readOpenApiConfig(c.get('db'), c.get('siteId')),
    ]);
    return yoga.handleRequest(c.req.raw, {
      honoCtx: c,
      publicRealm: { schema, introspection: realmAllowed(openApi, 'public') },
    });
  }
  return yoga.handleRequest(c.req.raw, { honoCtx: c });
}
