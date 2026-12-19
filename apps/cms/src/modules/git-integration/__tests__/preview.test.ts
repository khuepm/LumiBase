import { describe, it, expect } from 'vitest';
import { ephemeralSiteId, remapIds } from '../preview';

describe('preview env helpers', () => {
  it('derives a deterministic ephemeral site id per PR', () => {
    expect(ephemeralSiteId('site_abc', 42)).toBe('site_abc__pr-42');
    expect(ephemeralSiteId('site_abc', 42)).toBe(ephemeralSiteId('site_abc', 42));
    expect(ephemeralSiteId('site_abc', 1)).not.toBe(
      ephemeralSiteId('site_abc', 2),
    );
  });

  it('remaps every source id to a fresh unique id', () => {
    const rows = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];
    const map = remapIds(rows);
    expect(map.size).toBe(3);
    const newIds = [...map.values()];
    expect(new Set(newIds).size).toBe(3); // all unique
    expect(newIds).not.toContain('a'); // not reusing source ids
    expect(map.get('a')).toBeTruthy();
  });
});

describe('preview policy (#352)', () => {
  it('defaults to a snapshot seed and 5 concurrent previews', async () => {
    const { previewPolicyFrom } = await import('../preview');
    expect(previewPolicyFrom(null)).toEqual({ maxConcurrent: 5, seed: 'snapshot', seedLimit: 50 });
  });

  it('reads and clamps sync_config values, ignoring junk', async () => {
    const { previewPolicyFrom } = await import('../preview');
    expect(previewPolicyFrom({ previewMaxConcurrent: 500, previewSeed: 'subset', previewSeedLimit: 0 })).toEqual({
      maxConcurrent: 50,
      seed: 'subset',
      seedLimit: 1,
    });
    expect(previewPolicyFrom({ previewMaxConcurrent: '3', previewSeed: 'everything' })).toMatchObject({
      maxConcurrent: 5,
      seed: 'snapshot',
    });
  });

  it('maps outcomes to a lumibase/preview commit status', async () => {
    const { previewCommitStatus } = await import('../preview');
    expect(previewCommitStatus({ status: 'ready', url: 'https://x.test/p', ephemeralSiteId: 's__pr-1' })).toEqual({
      state: 'success',
      context: 'lumibase/preview',
      description: 'Preview environment ready',
      targetUrl: 'https://x.test/p',
    });
    expect(previewCommitStatus({ status: 'quota_exceeded', limit: 3 }).description).toMatch(/limit 3/);
    expect(previewCommitStatus({ status: 'error' }).state).toBe('failure');
  });
});
