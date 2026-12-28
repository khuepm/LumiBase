import { satisfiesCapability } from './effective-capability-service';
import type { McpHarnessPort, McpResourceContent, McpResourceSummary, McpResourceTemplate } from './mcp-service';

/**
 * `lumibase://` MCP resources (#344): site content and schema as addressable
 * context.
 *
 *   lumibase://{siteId}/collections/{name}/schema
 *   lumibase://{siteId}/items/{collection}/{id}
 *   lumibase://{siteId}/constitution/active
 *
 * This file only maps a URI to the governed read skill that serves it. It
 * holds no data access and no authorization: the route hands the mapped skill
 * to `AISecureHarness.execute`, so a resource read is decided exactly like the
 * equivalent `tools/call` (capability floor, kill switch, tool enable switch,
 * audit). Binary media and signed delivery URLs are deliberately not resources.
 */

export const LUMIBASE_RESOURCE_SCHEME = 'lumibase';
export const LUMIBASE_RESOURCE_MIME = 'application/json';

/** The governed read skill (and its arguments) that serves a resource URI. */
export interface ResourceRead {
  skill: 'getCollection' | 'getItem' | 'getActiveConstitution';
  args: Record<string, unknown>;
}

const segment = (value: string) => encodeURIComponent(value);

export const collectionSchemaUri = (siteId: string, collection: string) =>
  `${LUMIBASE_RESOURCE_SCHEME}://${segment(siteId)}/collections/${segment(collection)}/schema`;
export const itemUri = (siteId: string, collection: string, id: string) =>
  `${LUMIBASE_RESOURCE_SCHEME}://${segment(siteId)}/items/${segment(collection)}/${segment(id)}`;
export const activeConstitutionUri = (siteId: string) =>
  `${LUMIBASE_RESOURCE_SCHEME}://${segment(siteId)}/constitution/active`;

/** `true` for any URI in the `lumibase://` scheme, well formed or not. */
export function isLumibaseResourceUri(uri: string): boolean {
  return uri.startsWith(`${LUMIBASE_RESOURCE_SCHEME}://`);
}

function decode(value: string): string | null {
  try {
    const decoded = decodeURIComponent(value);
    // An encoded separator would let one segment smuggle a second one.
    return decoded.length > 0 && !decoded.includes('/') ? decoded : null;
  } catch {
    return null;
  }
}

/**
 * Maps a `lumibase://` URI to its read skill. `null` for a malformed URI, an
 * unknown path, or a URI that names another site — a token is bound to one
 * site, and a URI is never allowed to pick a different one.
 */
export function resolveResourceRead(uri: string, siteId: string): ResourceRead | null {
  if (!isLumibaseResourceUri(uri)) return null;
  const rest = uri.slice(LUMIBASE_RESOURCE_SCHEME.length + 3);
  if (rest.includes('?') || rest.includes('#')) return null;
  const parts = rest.split('/').map(decode);
  if (parts.some((part) => part === null)) return null;
  const [site, kind, a, b, ...extra] = parts as string[];
  if (site !== siteId || extra.length > 0) return null;
  if (kind === 'collections' && a && b === 'schema') return { skill: 'getCollection', args: { collection: a } };
  if (kind === 'items' && a && b) return { skill: 'getItem', args: { collection: a, id: b } };
  if (kind === 'constitution' && a === 'active' && b === undefined) return { skill: 'getActiveConstitution', args: {} };
  return null;
}

/** `resources/templates/list` (RFC 6570 level 1). The site is fixed per token. */
export function resourceTemplates(siteId: string): McpResourceTemplate[] {
  const base = `${LUMIBASE_RESOURCE_SCHEME}://${segment(siteId)}`;
  return [
    {
      uriTemplate: `${base}/collections/{name}/schema`,
      name: 'collection-schema',
      title: 'Collection schema',
      description: 'A collection definition with its fields. Needs schema:read.',
      mimeType: LUMIBASE_RESOURCE_MIME,
      capability: 'schema:read',
    },
    {
      uriTemplate: `${base}/items/{collection}/{id}`,
      name: 'item',
      title: 'Item',
      description: 'One item, with the fields the caller may not read masked. Needs items:read.',
      mimeType: LUMIBASE_RESOURCE_MIME,
      capability: 'items:read',
    },
    {
      uriTemplate: `${base}/constitution/active`,
      name: 'active-constitution',
      title: 'Active constitution',
      description: 'Version and hash of the active constitution. Needs items:read.',
      mimeType: LUMIBASE_RESOURCE_MIME,
      capability: 'items:read',
    },
  ];
}

export function collectionSchemaResource(siteId: string, collection: string): McpResourceSummary {
  return {
    uri: collectionSchemaUri(siteId, collection),
    name: `${collection}-schema`,
    title: `Schema: ${collection}`,
    mimeType: LUMIBASE_RESOURCE_MIME,
  };
}

export function activeConstitutionResource(siteId: string): McpResourceSummary {
  return {
    uri: activeConstitutionUri(siteId),
    name: 'active-constitution',
    title: 'Active constitution',
    description: 'Version and hash of the active constitution.',
    mimeType: LUMIBASE_RESOURCE_MIME,
  };
}

/**
 * The `lumibase://` entries of `resources/list` for a caller, from the
 * collection names its `listCollections` read returned. One builder for the
 * list and for the change fingerprint of the event streams (#1363), so a
 * `notifications/resources/list_changed` moves exactly when this list does.
 */
export function lumibaseResourceList(
  siteId: string,
  capabilities: readonly string[],
  collectionNames: readonly string[],
): McpResourceSummary[] {
  return [
    ...collectionNames.map((name) => collectionSchemaResource(siteId, name)),
    ...(satisfiesCapability([...capabilities], 'items:read') ? [activeConstitutionResource(siteId)] : []),
  ];
}

/**
 * The `lumibase://` half of an MCP port, over one function: the harness's
 * `execute`. Kept free of route state so the parity property test drives the
 * exact code the endpoint runs.
 *
 * A read the harness does not execute (denied, parked, unknown skill, disabled
 * tool) reads as `null` — the same answer as a resource that does not exist, so
 * a caller cannot tell "not there" from "not for you".
 */
export function governedResources(siteId: string, execute: McpHarnessPort['execute']) {
  const run = async (skill: string, args: Record<string, unknown>, capabilities: string[]): Promise<unknown> => {
    const result = await execute(skill, args, capabilities);
    return result.status === 'executed' && result.data !== undefined ? result.data : null;
  };
  return {
    async list(capabilities: string[]): Promise<McpResourceSummary[]> {
      const listed = (await run('listCollections', {}, capabilities)) as { collections?: unknown } | null;
      const collections = Array.isArray(listed?.collections) ? (listed.collections as Array<{ name?: unknown }>) : [];
      return lumibaseResourceList(
        siteId,
        capabilities,
        collections.filter((entry): entry is { name: string } => typeof entry?.name === 'string').map((entry) => entry.name),
      );
    },
    async templates(capabilities: string[]): Promise<McpResourceTemplate[]> {
      return resourceTemplates(siteId).filter(
        (template) => !template.capability || satisfiesCapability(capabilities, template.capability),
      );
    },
    async read(uri: string, capabilities: string[]): Promise<McpResourceContent | null> {
      const target = resolveResourceRead(uri, siteId);
      if (!target) return null;
      const data = await run(target.skill, target.args, capabilities);
      return data === null
        ? null
        : { uri, name: target.skill, mimeType: LUMIBASE_RESOURCE_MIME, text: JSON.stringify(data) };
    },
  };
}
