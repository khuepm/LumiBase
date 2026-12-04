import { describe, expect, it, vi } from 'vitest';
import type { InferSelectModel } from 'drizzle-orm';
import type { Database, extensions as extensionsTable } from '@lumibase/database';
import {
  selfHostedEntitlement,
  stateFromGrant,
  type ExtensionEntitlement,
  type ExtensionEntitlementGrant,
} from '@lumibase/contracts/platform';
import { HookDispatcher } from '../hook-dispatcher';
import { loadSiteExtensionMcp } from '../mcp-extension-tools';
import type { ExtensionHookContext, ExtensionModule, ExtensionSandbox } from '../sandbox';
import type { ExtensionEntitlementLookup } from '../../platform/extension-entitlement';

/**
 * Host injection of `ctx.entitlement` (#664) on hooks and MCP tools:
 *  - each extension gets its OWN answer for the request's site;
 *  - revoked/expired → the handler is not called (hooks: skipped; tools: a
 *    clear EXTENSION_NOT_ENTITLED error), and the bundle is not even loaded;
 *  - none/unavailable → the handler runs, with nothing granted;
 *  - the entitlement never leaks into the payload handed to the next hook.
 */

type ExtensionRow = InferSelectModel<typeof extensionsTable>;

const row = (name: string, extra: Partial<ExtensionRow> = {}): ExtensionRow =>
  ({ name, siteId: 'site_a', type: 'hook', enabled: true, bundleUrl: 'https://ext.test/x.mjs', capabilities: [], version: '1.0.0', ...extra }) as unknown as ExtensionRow;

const scopeOf = (extension: string) => ({ siteId: 'site_a', extension });

function lookupFrom(grants: Record<string, ExtensionEntitlementGrant>): ExtensionEntitlementLookup & { calls: string[] } {
  const calls: string[] = [];
  const fn = (async (extension: string) => {
    calls.push(extension);
    const grant = grants[extension];
    return grant ? stateFromGrant(grant, scopeOf(extension))! : selfHostedEntitlement(scopeOf(extension));
  }) as ExtensionEntitlementLookup & { calls: string[] };
  fn.calls = calls;
  return fn;
}

describe('HookDispatcher — ctx.entitlement', () => {
  it('injects each extension its own entitlement and keeps it out of the payload', async () => {
    const seen: Record<string, ExtensionEntitlement | undefined> = {};
    const modules: Record<string, ExtensionModule> = {
      paid: { hooks: { 'items.create.before': async (ctx) => { seen.paid = ctx.entitlement; return { item: { by: 'paid' }, entitlement: 'forged' } as never; } } },
      free: { hooks: { 'items.create.before': async (ctx) => { seen.free = ctx.entitlement; seen.freePayload = ctx as never; return undefined; } } },
    };
    const sandbox = { load: vi.fn(async (o: { name: string }) => modules[o.name] ?? null) } as unknown as ExtensionSandbox;
    const lookup = lookupFrom({ paid: { status: 'active', tier: 'pro', limits: { reports: 1 } }, free: { status: 'none' } });
    const dispatcher = new HookDispatcher(sandbox, [row('paid'), row('free')], 1000, undefined, lookup);

    const out = await dispatcher.dispatch('items.create.before', { siteId: 'site_a', collection: 'posts' });

    expect(seen.paid?.tier).toBe('pro');
    expect(await seen.paid?.has('reports')).toBe(true);
    expect(seen.free?.status).toBe('none');
    expect(await seen.free?.has('reports')).toBe(false);
    expect(seen.free?.scope).toEqual(scopeOf('free'));
    // The first hook's forged `entitlement` did not reach the second hook or the caller.
    expect((seen as Record<string, unknown>).freePayload).toMatchObject({ item: { by: 'paid' } });
    expect(out).not.toHaveProperty('entitlement');
    expect(out).toMatchObject({ item: { by: 'paid' } });
  });

  it('does not load or call a revoked or expired extension, and keeps going', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const called: string[] = [];
    const sandbox = {
      load: vi.fn(async (o: { name: string }) => ({ hooks: { 'items.update.after': async () => { called.push(o.name); } } })),
    } as unknown as ExtensionSandbox;
    const lookup = lookupFrom({ revoked: { status: 'revoked' }, expired: { status: 'active', expiresAt: '2020-01-01T00:00:00Z' }, ok: { status: 'active' } });
    const dispatcher = new HookDispatcher(sandbox, [row('revoked'), row('expired'), row('ok')], 1000, undefined, lookup);

    await dispatcher.dispatch('items.update.after', { siteId: 'site_a', collection: 'posts' });

    expect(called).toEqual(['ok']);
    expect((sandbox.load as ReturnType<typeof vi.fn>).mock.calls.map((c) => (c[0] as { name: string }).name)).toEqual(['ok']);
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/"revoked".*revoked on site site_a/));
    warn.mockRestore();
  });

  it('without a lookup, self-hosted answers (no resolver registered)', async () => {
    let got: ExtensionHookContext | undefined;
    const sandbox = { load: vi.fn(async () => ({ hooks: { 'items.create.after': async (ctx: ExtensionHookContext) => { got = ctx; } } })) } as unknown as ExtensionSandbox;
    await new HookDispatcher(sandbox, [row('x')], 1000).dispatch('items.create.after', { siteId: 'site_a', collection: 'posts' });
    expect(got?.entitlement).toMatchObject({ status: 'active', source: 'self-hosted' });
  });
});

describe('extension MCP tools — ctx.entitlement', () => {
  const manifest = {
    mcp: { tools: [{ name: 'report', description: 'Report', capability: 'items:read', riskClass: 'read_only', inputSchema: { type: 'object' } }] },
  };
  const db = (rows: ExtensionRow[]) =>
    ({ select: () => ({ from: () => ({ where: async () => rows }) }) }) as unknown as Database;
  const toolRow = (name: string) => row(name, { type: 'endpoint', manifest, capabilities: ['mcp:tools'] } as Partial<ExtensionRow>);

  it('passes the entitlement to the handler and refuses a revoked extension', async () => {
    let ctxSeen: { entitlement?: ExtensionEntitlement } | undefined;
    const loadModule = vi.fn(async () => ({ mcp: { tools: [{ name: 'report', handler: async (_a: unknown, ctx: { entitlement?: ExtensionEntitlement }) => { ctxSeen = ctx; return 'ok'; } }] } }));
    const lookup = lookupFrom({ paid: { status: 'active', limits: { report: 1 } }, gone: { status: 'revoked' } });
    const mcp = await loadSiteExtensionMcp({ db: db([toolRow('paid'), toolRow('gone')]), siteId: 'site_a', loadModule, entitlementFor: lookup });
    const [paid, gone] = mcp.tools;
    const context = { siteId: 'site_a', runId: 'run_1' } as never;

    await expect(paid!.handler({}, context)).resolves.toBe('ok');
    expect(await ctxSeen?.entitlement?.has('report')).toBe(true);
    await expect(gone!.handler({}, context)).rejects.toThrow(/EXTENSION_NOT_ENTITLED: extension "gone" .*revoked/);
    expect(loadModule).toHaveBeenCalledTimes(1);
  });
});
