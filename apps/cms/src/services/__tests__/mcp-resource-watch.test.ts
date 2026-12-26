import { describe, expect, it, vi } from 'vitest';
import { CORE_SKILLS } from '../ai-harness';
import {
  MCP_MAX_RESOURCE_SUBSCRIPTIONS,
  RESOURCE_READ_CAPABILITY,
  requestedResourceUris,
  resourceWatcher,
  type ResourceWatchReaders,
} from '../mcp-resource-watch';

/**
 * #1363 — who a resource subscription may tell what. The watcher reads each
 * URI with the caller's grant; anything it may not read is `null` (silent).
 */

const SITE = 'site_w';
const ITEM = `lumibase://${SITE}/items/posts/p1`;
const SCHEMA = `lumibase://${SITE}/collections/posts/schema`;
const CONSTITUTION = `lumibase://${SITE}/constitution/active`;

function readers(overrides: Partial<ResourceWatchReaders> = {}): ResourceWatchReaders {
  return {
    skillEnabled: vi.fn(async () => true),
    item: vi.fn(async () => ({ id: 'p1', data: { title: 'Hello' } })),
    collection: vi.fn(async () => ({ collection: { name: 'posts' }, fields: [] })),
    constitution: vi.fn(async () => ({ id: 'c1', version: 1, hash: 'h', activatedAt: null })),
    ...overrides,
  };
}

describe('resource subscriptions — filter (#1363)', () => {
  it('keeps strings only, deduplicated, and bounded', () => {
    expect(requestedResourceUris(undefined)).toEqual([]);
    expect(requestedResourceUris('lumibase://x')).toEqual([]);
    expect(requestedResourceUris([ITEM, ITEM, 3, '', null, SCHEMA, 'x'.repeat(2_049)])).toEqual([ITEM, SCHEMA]);
    const many = Array.from({ length: 40 }, (_, i) => `lumibase://${SITE}/items/posts/p${i}`);
    expect(requestedResourceUris(many)).toHaveLength(MCP_MAX_RESOURCE_SUBSCRIPTIONS);
  });

  it('checks the same capability as the read skill behind each resource', () => {
    for (const [skill, capability] of Object.entries(RESOURCE_READ_CAPABILITY)) {
      expect(CORE_SKILLS[skill]?.requiredCapabilities, skill).toEqual([capability]);
    }
  });
});

describe('resource subscriptions — watcher (#1363)', () => {
  it('fingerprints each kind with the caller grant, and the same content reads the same', async () => {
    const r = readers();
    const version = resourceWatcher(SITE, ['items:read', 'schema:read'], r);
    const item = await version(ITEM);
    expect(item).toMatch(/^[0-9a-f]{16}$/);
    expect(await version(ITEM)).toBe(item);
    expect(r.item).toHaveBeenCalledWith('posts', 'p1');
    expect(await version(SCHEMA)).toMatch(/^[0-9a-f]{16}$/);
    expect(r.collection).toHaveBeenCalledWith('posts');
    expect(await version(CONSTITUTION)).toMatch(/^[0-9a-f]{16}$/);
  });

  it('a URI of another site, or not a lumibase resource, is never watched', async () => {
    const r = readers();
    const version = resourceWatcher(SITE, ['items:read', 'schema:read'], r);
    expect(await version('lumibase://site_other/items/posts/p1')).toBeNull();
    expect(await version('https://example.com/x')).toBeNull();
    expect(await version(`lumibase://${SITE}/items/posts%2Fp1/x`)).toBeNull();
    expect(r.item).not.toHaveBeenCalled();
  });

  it('a caller without the capability reads nothing, and no read runs', async () => {
    const r = readers();
    const version = resourceWatcher(SITE, ['schema:read'], r);
    expect(await version(ITEM)).toBeNull();
    expect(await version(CONSTITUTION)).toBeNull();
    expect(r.item).not.toHaveBeenCalled();
    expect(await resourceWatcher(SITE, ['items:read'], r)(SCHEMA)).toBeNull();
  });

  it('a read skill switched off in the registry stops the watch', async () => {
    const r = readers({ skillEnabled: vi.fn(async (skill) => skill !== 'getItem') });
    const version = resourceWatcher(SITE, ['items:read', 'schema:read'], r);
    expect(await version(ITEM)).toBeNull();
    expect(await version(SCHEMA)).not.toBeNull();
  });

  it('a row the caller may not read (the item read refuses) or a missing one is silent', async () => {
    const refused = resourceWatcher(SITE, ['items:read'], readers({ item: vi.fn(async () => { throw new Error('NOT_FOUND'); }) }));
    expect(await refused(ITEM)).toBeNull();
    const missing = resourceWatcher(SITE, ['schema:read'], readers({ collection: vi.fn(async () => null) }));
    expect(await missing(SCHEMA)).toBeNull();
  });

  it('the fingerprint is over what the caller sees: a change outside it does not move it', async () => {
    // The item read applies the field mask; the masked field never reaches the fingerprint.
    const row = { title: 'Hello', internalNote: 'secret-1' };
    const masked = () => ({ id: 'p1', data: { title: row.title } });
    const version = resourceWatcher(SITE, ['items:read'], readers({ item: vi.fn(async () => masked()) }));
    const before = await version(ITEM);
    row.internalNote = 'secret-2';
    expect(await version(ITEM)).toBe(before);
    row.title = 'Changed';
    expect(await version(ITEM)).not.toBe(before);
  });
});
