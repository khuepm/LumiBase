import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FeatureCheckOutcome } from '@lumibase/contracts/feature-catalog';
import type { Database } from '@lumibase/database';
import { CHECK_LIMIT_MS, CHECKS_TOTAL_LIMIT_MS, customFindings } from '../checks';
import type { CmsFeatureDescriptor } from '../types';

/** The time limits of a feature's own checks, on a fake clock: nothing here waits. */

const db = {
  transaction: (run: (tx: unknown) => Promise<unknown>) => run({ execute: async () => [] }),
} as unknown as Database;

type Check = CmsFeatureDescriptor['checks'][number];
const check = (id: string, run: Check['run']): Check => ({ id, title: id, phases: ['verify'], run });
const passAfter = (ms: number) => () =>
  new Promise<FeatureCheckOutcome>((resolve) => { setTimeout(() => resolve({ status: 'pass' }), ms); });
const never = () => new Promise<FeatureCheckOutcome>(() => {});

/** Runs the checks to the end of the fake clock; answers the findings and how long the pass took. */
async function pass(checks: Check[]) {
  const started = Date.now();
  let took = -1;
  const work = customFindings({
    feature: { key: 'own', checks } as unknown as CmsFeatureDescriptor,
    db,
    context: { phase: 'verify' } as never,
  }).then((findings) => {
    took = Date.now() - started;
    return findings;
  });
  await vi.advanceTimersByTimeAsync(60_000);
  return { findings: await work, took };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('limits of the checks a feature brings', () => {
  it('are two seconds for one check and ten for the whole pass', () => {
    expect([CHECK_LIMIT_MS, CHECKS_TOTAL_LIMIT_MS]).toEqual([2_000, 10_000]);
  });

  // @covers feature-lifecycle 3.5
  it('stops after ten seconds: every check that found no time left is reported, none is started', async () => {
    const late = vi.fn(async (): Promise<FeatureCheckOutcome> => ({ status: 'pass' }));
    const { findings, took } = await pass([...Array.from({ length: 5 }, (_, i) => check(`hangs${i}`, never)), check('late1', late), check('late2', late)]);
    expect(took).toBe(10_000);
    expect(late).not.toHaveBeenCalled();
    expect(findings.map((f) => [f.check, f.code, f.data])).toEqual(
      ['hangs0', 'hangs1', 'hangs2', 'hangs3', 'hangs4', 'late1', 'late2'].map((id) => [id, 'CHECK_ERROR', { reason: 'timeout' }]),
    );
  });

  // @covers feature-lifecycle 3.5
  it('gives the last check only what is left of the ten seconds', async () => {
    const slow = Array.from({ length: 5 }, (_, i) => check(`slow${i}`, passAfter(1_900)));
    const { findings, took } = await pass([...slow, check('last', never)]);
    expect(took).toBe(10_000);
    expect(findings.map((f) => [f.check, f.code])).toEqual([['last', 'CHECK_ERROR']]);
  });

  it('a check that times out leaves the next one its own two seconds', async () => {
    const { findings, took } = await pass([check('hangs', never), check('slow', passAfter(1_900))]);
    expect(took).toBe(3_900);
    expect(findings.map((f) => f.check)).toEqual(['hangs']);
  });
});
