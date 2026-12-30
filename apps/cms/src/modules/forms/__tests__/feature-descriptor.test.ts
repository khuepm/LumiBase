import { existsSync, readFileSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import type { Database } from '@lumibase/database';
import { CacheBackedRateLimiter, resetRateLimiterFallbackStatus } from '@lumibase/runtime';
import { defineFeature } from '../../feature-catalog/define';
import type { FeatureCheckContext } from '../../feature-catalog/types';
import { RELEASE_FLAGS } from '../../release-flags/registry';
import { featureDescriptor } from '../feature.descriptor';

/** Forms in the feature catalog (E07 R10). */

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');

describe('forms feature descriptor', () => {
  afterEach(() => resetRateLimiterFallbackStatus());

  it('is valid, and names a real flag, migration and docs page', () => {
    expect(() => defineFeature(featureDescriptor)).not.toThrow();
    expect(featureDescriptor).toMatchObject({ key: 'forms', flag: 'forms', owner: '#870', schemaVersion: 1, config: [], disable: { retainsData: true } });
    expect(RELEASE_FLAGS.has(featureDescriptor.flag!)).toBe(true);
    const journal = JSON.parse(read('../../../../../../packages/database/drizzle/meta/_journal.json')) as { entries: Array<{ tag: string }> };
    for (const tag of featureDescriptor.requires.migrations ?? []) expect(journal.entries.map((e) => e.tag)).toContain(tag);
    for (const locale of ['en', 'vi']) expect(existsSync(new URL(`../../../../../../docs/${locale}/${featureDescriptor.docs}`, import.meta.url))).toBe(true);
  });

  it('loads no route, harness or catalog registry, directly or through its checks', () => {
    const seen = new Set<string>();
    const visit = (file: string) => {
      if (seen.has(file)) return;
      seen.add(file);
      for (const [, target] of read(file).matchAll(/^import (?!type )[^;]*? from '(\.[^']+)';/gm)) visit(`${new URL(target!, `file:///${file.replace(/^\.\.\//, 'forms/')}`).pathname.replace(/^\/forms\//, '../').replace(/^\/(?!\.)/, '../../')}.ts`);
    };
    visit('../feature.descriptor.ts');
    expect([...seen].sort()).toEqual(['../../feature-catalog/define.ts', '../due.ts', '../feature.descriptor.ts', '../status-checks.ts']);
  });

  it('reports the same codes as the status check', async () => {
    const found = { select: () => ({ from: () => ({ where: () => ({ limit: async () => [{ id: 'x' }] }) }) }) } as unknown as Database;
    const ctx: FeatureCheckContext = { siteId: 's', db: found, phase: 'verify', flags: new Map(), config: {}, proposed: { forms: true }, hasEnv: () => false, hasProvider: async () => false, now: new Date() };
    const run = (over: Partial<FeatureCheckContext> = {}) => Promise.all(featureDescriptor.checks.map(async (c) => [c.id, await c.run({ ...ctx, ...over })] as const)).then(Object.fromEntries);
    expect(await run()).toMatchObject({
      encryption: { status: 'warn', code: 'ENCRYPTION_UNAVAILABLE' },
      challenge: { status: 'warn', code: 'CHALLENGE_NOT_CONFIGURED' },
      email: { status: 'warn', code: 'EMAIL_NOT_CONFIGURED' },
      routing: { status: 'warn', code: 'FORMS_ROUTING_BACKLOG' },
    });
    expect((await run({ proposed: { forms: false } })).routing).toEqual({ status: 'pass' });
    const fine = await run({ hasEnv: () => true, hasProvider: async () => true, proposed: { forms: false } });
    expect(Object.values(fine)).toEqual(Array(5).fill({ status: 'pass' }));
  });

  it('🔒 blocks switching on while limits are counted per instance, and never blocks switching off', async () => {
    const check = featureDescriptor.checks.find((c) => c.id === 'sharedLimits')!;
    expect(check.phases).toContain('preflight');
    const run = (forms: boolean, now = new Date()) => check.run({ proposed: { forms }, now } as unknown as FeatureCheckContext);
    expect(await run(true)).toEqual({ status: 'pass' });
    // What a Worker without the counter binding does on every request.
    await new CacheBackedRateLimiter({ increment: async () => { throw new Error('no counter'); } } as never).consume('k', 5, 60);
    expect(await run(true)).toMatchObject({ status: 'fail', code: 'RATE_LIMIT_NOT_SHARED' });
    expect(await run(false)).toEqual({ status: 'pass' });
    // One hiccup long ago does not block for ever.
    expect(await run(true, new Date(Date.now() + 120_000))).toEqual({ status: 'pass' });
  });
});
