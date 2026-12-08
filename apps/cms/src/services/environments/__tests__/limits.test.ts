import { describe, expect, it } from 'vitest';
import { MemoryCacheProvider } from '@lumibase/runtime';
import {
  checkLimitSettingWrite,
  DEFAULT_ENVIRONMENT_LIMITS,
  environmentLimitsFromEnv,
  limitSettingValue,
} from '../limits';
import { forkOrganizationRateKey, forkRateKey } from '../environment-service';
import { dryRunSlotKey, withDryRunSlot } from '../lock';
import { assertSettingWritable, isReservedSettingKey, SettingWriteError } from '../../settings-write-guard';

/** Pure checks of the Content Environments limits (#853 security hardening); no database. */

describe('environmentLimitsFromEnv', () => {
  it('uses the defaults when unset, empty or invalid', () => {
    expect(environmentLimitsFromEnv(undefined)).toEqual(DEFAULT_ENVIRONMENT_LIMITS);
    expect(environmentLimitsFromEnv({ ENVIRONMENTS_MAX_PER_SITE: '' }).maxPerSite).toBe(3);
    expect(environmentLimitsFromEnv({ ENVIRONMENTS_MAX_PER_SITE: 'lots' }).maxPerSite).toBe(3);
    expect(environmentLimitsFromEnv({ ENVIRONMENTS_MAX_PER_SITE: '0' }).maxPerSite).toBe(3);
    expect(environmentLimitsFromEnv({ ENVIRONMENTS_MAX_PER_SITE: '101' }).maxPerSite).toBe(3);
    expect(environmentLimitsFromEnv({ ENVIRONMENTS_MAX_PER_SITE: '2.5' }).maxPerSite).toBe(3);
  });

  it('never keeps a run row for less time than its undo data', () => {
    const l = environmentLimitsFromEnv({ ENVIRONMENTS_MERGE_RUN_RETENTION_DAYS: '7', ENVIRONMENTS_MERGE_UNDO_RETENTION_DAYS: '30' });
    expect(l.mergeRunRetentionDays).toBe(30);
  });

  it('reads valid values', () => {
    const l = environmentLimitsFromEnv({ ENVIRONMENTS_MAX_PER_SITE: '7', ENVIRONMENTS_MERGE_UNDO_KEEP_RUNS: '5', ENVIRONMENTS_MAX_FILES_PER_FORK: '200000' });
    expect(l).toMatchObject({ maxPerSite: 7, mergeUndoKeepRuns: 5, maxFilesPerFork: 200_000 });
    expect(environmentLimitsFromEnv({ ENVIRONMENTS_FORKS_PER_ORGANIZATION_PER_HOUR: '12' }).forksPerOrganizationPerHour).toBe(12);
    expect(environmentLimitsFromEnv({ ENVIRONMENTS_FORKS_PER_ORGANIZATION_PER_HOUR: '0' }).forksPerOrganizationPerHour).toBe(30);
  });
});

describe('limit settings', () => {
  it('parses `n` and `{ value: n }` only', () => {
    expect(limitSettingValue(4)).toBe(4);
    expect(limitSettingValue({ value: 4.9 })).toBe(4);
    expect(limitSettingValue({ value: 0 })).toBeNull();
    expect(limitSettingValue('4')).toBeNull();
    expect(limitSettingValue(null)).toBeNull();
  });

  it('a site value may lower a ceiling, never raise it', () => {
    expect(checkLimitSettingWrite('environments.maxPerSite', { value: 1 }, DEFAULT_ENVIRONMENT_LIMITS)).toBeNull();
    expect(checkLimitSettingWrite('environments.maxPerSite', { value: 3 }, DEFAULT_ENVIRONMENT_LIMITS)).toBeNull();
    expect(checkLimitSettingWrite('environments.maxPerSite', { value: 4 }, DEFAULT_ENVIRONMENT_LIMITS)).toMatch(/only lower/);
    expect(checkLimitSettingWrite('environments.maxItemsPerFork', { value: 'x' }, DEFAULT_ENVIRONMENT_LIMITS)).toMatch(/positive integer/);
    expect(checkLimitSettingWrite('site.theme', { value: 1e9 }, DEFAULT_ENVIRONMENT_LIMITS)).toBeNull();
  });
});

describe('settings write guard', () => {
  it('reserves environment and environment.*, not environments.*', () => {
    expect(isReservedSettingKey('environment')).toBe(true);
    expect(isReservedSettingKey('environment.origin')).toBe(true);
    expect(isReservedSettingKey('environments.sideEffects.notifications')).toBe(false);
  });

  it('refuses reserved keys on write and delete, and raised limits on write', () => {
    expect(() => assertSettingWritable('environment.origin', {})).toThrow(SettingWriteError);
    expect(() => assertSettingWritable('environment.origin', undefined, { deleting: true })).toThrow(SettingWriteError);
    expect(() => assertSettingWritable('environments.maxPerSite', { value: 99 })).toThrow(/only lower/);
    expect(() => assertSettingWritable('environments.maxPerSite', undefined, { deleting: true })).not.toThrow();
    expect(() => assertSettingWritable('environments.maxPerSite', { value: 50 }, { limits: { ...DEFAULT_ENVIRONMENT_LIMITS, maxPerSite: 50 } })).not.toThrow();
  });
});

describe('counter keys and the dry-run slot', () => {
  it('put the site id in the second key segment (Cloudflare counters shard by it)', () => {
    expect(forkRateKey('site_a').split(':')[1]).toBe('site_a');
    expect(dryRunSlotKey('site_a').split(':')[1]).toBe('site_a');
    expect(forkOrganizationRateKey('org_a').split(':')[1]).toBe('org_a');
    expect(forkOrganizationRateKey('org_a')).not.toBe(forkRateKey('org_a'));
  });

  it('bounds concurrent runs and frees the slot', async () => {
    const cache = new MemoryCacheProvider();
    let release!: () => void;
    const held = withDryRunSlot(cache, 's', 1, () => new Promise<void>((r) => (release = r)));
    await new Promise((r) => setTimeout(r, 0));
    await expect(withDryRunSlot(cache, 's', 1, async () => 1)).rejects.toMatchObject({ code: 'ENVIRONMENT_DRY_RUN_BUSY' });
    release();
    await held;
    await expect(withDryRunSlot(cache, 's', 1, async () => 2)).resolves.toBe(2);
  });

  it('never leaves the counter negative when it expired mid-run', async () => {
    const cache = new MemoryCacheProvider();
    await withDryRunSlot(cache, 's', 2, async () => {
      await cache.delete(dryRunSlotKey('s')); // the TTL ran out while the run was in flight
    });
    expect(Number(await cache.get(dryRunSlotKey('s')))).toBe(0);
  });
});
