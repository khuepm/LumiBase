import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { effectiveEmbeddingQuota, parseEmbeddingSettings } from '../embedding-quota';
import { parseGenerationSettings } from '../generation-quota';
import { effectiveRerankQuota, parseRerankSettings } from '../rerank-quota';

/**
 * A site's quota setting may only tighten the platform ceilings. A setting
 * that is partly malformed must not lose its valid fields (a `0` kill switch
 * next to a typo stays a kill switch), and a field that is present but
 * unusable must never loosen the limit: it reads as the tightest value.
 */
describe('site quota settings: each field on its own, never looser', () => {
  let warn: ReturnType<typeof vi.spyOn>;
  beforeEach(() => { warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined); });
  afterEach(() => warn.mockRestore());

  const platform = { requestsPerHour: 1_000, budgetPerDay: 5_000_000 };

  for (const [name, parse, effective] of [
    ['aiRerank', parseRerankSettings, effectiveRerankQuota],
    ['aiEmbedding', parseEmbeddingSettings, effectiveEmbeddingQuota],
  ] as const) {
    it(`${name}: a valid kill switch survives a malformed sibling field`, () => {
      const site = parse({ requestsPerHour: 0, budgetPerDay: '5' });
      expect(site.requestsPerHour).toBe(0);
      expect(effective(platform, site).requestsPerHour).toBe(0);
    });

    it(`${name}: a present but unusable field reads as the tightest value`, () => {
      for (const bad of ['5', -1, 2.5, Number.NaN, null, true, {}]) {
        const site = parse({ requestsPerHour: 7, budgetPerDay: bad });
        expect(site).toEqual({ requestsPerHour: 7, budgetPerDay: 0 });
        expect(effective(platform, site)).toEqual({ requestsPerHour: 7, budgetPerDay: 0 });
      }
    });

    it(`${name}: absent fields and an absent setting leave the platform ceilings`, () => {
      expect(parse(undefined)).toEqual({});
      expect(parse({})).toEqual({});
      expect(parse({ requestsPerHour: 3 })).toEqual({ requestsPerHour: 3 });
      expect(effective(platform, parse({ budgetPerDay: 10 }))).toEqual({ requestsPerHour: 1_000, budgetPerDay: 10 });
    });

    it(`${name}: a value that is not an object at all reads as every limit at its tightest`, () => {
      for (const bad of ['off', 5, [1, 2], true]) {
        expect(effective(platform, parse(bad))).toEqual({ requestsPerHour: 0, budgetPerDay: 0 });
      }
    });
  }

  it('aiGeneration: fields are parsed on their own, with maxConcurrent at its minimum of 1', () => {
    expect(parseGenerationSettings({ requestsPerHour: 0, budgetPerDay: '5', maxConcurrent: 3 }))
      .toEqual({ requestsPerHour: 0, budgetPerDay: 0, maxConcurrent: 3 });
    expect(parseGenerationSettings({ maxConcurrent: 0, principalRequestsPerHour: 'x' }))
      .toEqual({ maxConcurrent: 1, principalRequestsPerHour: 0 });
    expect(parseGenerationSettings({ requestsPerHour: 4 })).toEqual({ requestsPerHour: 4 });
    expect(parseGenerationSettings('off'))
      .toEqual({ requestsPerHour: 0, budgetPerDay: 0, maxConcurrent: 1, principalRequestsPerHour: 0 });
  });
});
