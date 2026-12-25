import { GraphQLError, type ASTVisitor, type ValidationContext } from 'graphql';
import type { PermissionBundle } from '../services/permission-service';

/**
 * GraphQL for the public (anonymous) realm (#356).
 *
 * An anonymous caller is resolved to the site's `public` role by `withAuth`,
 * exactly as on the REST read paths, so every resolver already runs through
 * the same `ItemService` permission checks, row filters, field masks, site
 * scoping and the `live` publication clamp. This module adds what is specific
 * to an operation language an unauthenticated caller can write freely:
 *
 * - the schema handed to the caller is read-only (no Mutation, no
 *   Subscription) and names only the collections the `public` role may read;
 * - {@link publicReadOnlyRule} refuses any non-query operation at validation
 *   time, as a second guard should a writable schema ever be served;
 * - depth and cost limits are tighter than for signed-in callers;
 * - introspection is off unless the site opened its API description to the
 *   public realm (the OpenAPI switch, `PUT /api/v1/openapi/config`), and the
 *   "Did you mean …?" hints that would name schema members are removed.
 */

export const PUBLIC_READ_ONLY_CODE = 'PUBLIC_READ_ONLY';

/** Defaults for anonymous callers; signed-in callers keep the wider ones. */
export const PUBLIC_MAX_QUERY_DEPTH = 8;
export const PUBLIC_DEFAULT_MAX_COST = 300;

/** Refuses mutations and subscriptions in a document from the public realm. */
export function publicReadOnlyRule(context: ValidationContext): ASTVisitor {
  return {
    OperationDefinition(node) {
      if (node.operation === 'query') return;
      context.reportError(
        new GraphQLError('The public realm is read-only: only query operations are accepted.', {
          nodes: [node],
          extensions: { code: PUBLIC_READ_ONLY_CODE, status: 403 },
        }),
      );
    },
  };
}

/** Collections the bundle may read: the only ones the public schema names. */
export function readableCollections(bundle: PermissionBundle): Set<string> {
  const out = new Set<string>();
  for (const key of Object.keys(bundle.byKey)) {
    const sep = key.lastIndexOf('::');
    if (sep > 0 && key.slice(sep + 2) === 'read') out.add(key.slice(0, sep));
  }
  return out;
}

/**
 * The read field mask of each collection the bundle may read (QA 2026-12-19
 * AZ-09). The public schema names only these fields, so a field the `public`
 * role cannot read is refused exactly like one that does not exist: asking for
 * it no longer answers `null`, which told an anonymous caller it exists.
 */
export function readFieldMasks(bundle: PermissionBundle): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const [key, permission] of Object.entries(bundle.byKey)) {
    const sep = key.lastIndexOf('::');
    if (sep > 0 && key.slice(sep + 2) === 'read') out.set(key.slice(0, sep), [...permission.fields]);
  }
  return out;
}

const SUGGESTION = /\s*Did you mean .*\?$/s;

/**
 * Removes graphql-js "Did you mean …?" hints. With introspection off they are
 * the remaining way to learn field and type names one guess at a time.
 */
export function stripSuggestions(error: GraphQLError): GraphQLError {
  if (!SUGGESTION.test(error.message)) return error;
  return new GraphQLError(error.message.replace(SUGGESTION, ''), {
    nodes: error.nodes,
    source: error.source,
    positions: error.positions,
    path: error.path,
    originalError: error.originalError,
    extensions: error.extensions,
  });
}
