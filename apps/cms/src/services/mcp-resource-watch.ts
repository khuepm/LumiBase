import { canonicalize } from './constitution-service';
import { satisfiesCapability } from './effective-capability-service';
import { resolveResourceRead, type ResourceRead } from './mcp-resources';

/**
 * Resource subscriptions of the 2026-07-28 revision (#1363): the
 * `resourceSubscriptions` filter of `subscriptions/listen`, answered with
 * `notifications/resources/updated` when a watched resource changes.
 *
 * The revision replaced `resources/subscribe` / `resources/unsubscribe` with
 * this filter ("Subscriptions"), and the legacy pair needs a session to bind a
 * subscription to a stream, which this stateless endpoint does not have. So
 * the legacy methods stay unserved (`-32601`) and only modern clients can
 * subscribe.
 *
 * ── Who is told what ────────────────────────────────────────────────────────
 * A subscriber must never learn anything about a resource it cannot read. Each
 * watched URI is read, on every poll, through the same checks `resources/read`
 * applies, minus the harness run bookkeeping (every `execute` writes an agent
 * run and a tool call, which a 5-second poll must not):
 *
 *   1. the URI resolves for THIS site (`resolveResourceRead`: a URI that
 *      names another site is not a resource here);
 *   2. the caller holds the read skill's capability (OAuth scope narrowing
 *      already applied by the route);
 *   3. the read skill is enabled in the site's tool registry;
 *   4. the read itself runs with the caller's grant — `ItemService.detail`
 *      applies the row rule and field mask and refuses a row the caller may
 *      not read, as the `getItem` skill does.
 *
 * The fingerprint is taken over what that read returned, i.e. over what the
 * caller could see: a change to a field masked for it, or to a row it cannot
 * read, never notifies. A URI that is not readable when the subscription
 * opens is left out of the acknowledgement (the same answer `resources/read`
 * gives, so it reveals nothing new); one that stops being readable later
 * (deleted, or access revoked) goes quiet: no notification is sent for it.
 */

/** Most URIs one subscription may watch; the rest are left out of the acknowledgement. */
export const MCP_MAX_RESOURCE_SUBSCRIPTIONS = 25;
/** Longest URI accepted in a filter. */
export const MCP_MAX_RESOURCE_URI_LENGTH = 2_048;

/** The capability each read skill requires (`CORE_SKILLS[...].requiredCapabilities`; pinned by a test). */
export const RESOURCE_READ_CAPABILITY: Readonly<Record<ResourceRead['skill'], string>> = {
  getItem: 'items:read',
  getCollection: 'schema:read',
  getActiveConstitution: 'items:read',
};

/** The data reads behind the three resource kinds, each with the caller's grant. */
export interface ResourceWatchReaders {
  /** Whether the site's tool registry has this skill enabled. */
  skillEnabled(skill: ResourceRead['skill']): Promise<boolean>;
  /** `ItemService.detail` of the request: throws for a row the caller may not read. */
  item(collection: string, id: string): Promise<unknown>;
  /** The collection with its fields, or `null` when there is none. */
  collection(name: string): Promise<unknown>;
  /** Identity of the active constitution, or `null`. */
  constitution(): Promise<unknown>;
}

/** The requested URIs worth considering: strings, deduplicated, bounded. */
export function requestedResourceUris(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const uris: string[] = [];
  for (const entry of raw) {
    if (typeof entry !== 'string' || entry.length === 0 || entry.length > MCP_MAX_RESOURCE_URI_LENGTH) continue;
    if (uris.includes(entry)) continue;
    uris.push(entry);
    if (uris.length === MCP_MAX_RESOURCE_SUBSCRIPTIONS) break;
  }
  return uris;
}

async function digest(value: unknown): Promise<string> {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonicalize(value)));
  return [...new Uint8Array(bytes).slice(0, 8)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Reads one watched resource as the caller and fingerprints what it saw.
 * `null` when the caller may not read it now (or it does not exist).
 */
export function resourceWatcher(siteId: string, capabilities: readonly string[], readers: ResourceWatchReaders) {
  return async function version(uri: string): Promise<string | null> {
    const target = resolveResourceRead(uri, siteId);
    if (!target) return null;
    if (!satisfiesCapability([...capabilities], RESOURCE_READ_CAPABILITY[target.skill])) return null;
    try {
      if (!(await readers.skillEnabled(target.skill))) return null;
      let data: unknown;
      if (target.skill === 'getItem') {
        data = await readers.item(target.args['collection'] as string, target.args['id'] as string);
      } else if (target.skill === 'getCollection') {
        data = await readers.collection(target.args['collection'] as string);
      } else {
        data = await readers.constitution();
      }
      // A missing collection or item is not a resource; an absent constitution is (it reads `active: null`).
      if ((data === null || data === undefined) && target.skill !== 'getActiveConstitution') return null;
      return await digest(data ?? null);
    } catch {
      // Refused (row rule, NOT_FOUND) or failed: either way nothing to say about it.
      return null;
    }
  };
}
