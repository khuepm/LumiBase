import { describe, expect, it } from 'vitest';
import { SettingWriteError, assertSettingWritable } from '../settings-write-guard';

/**
 * The per-site AI quota settings (`aiGeneration`, `aiEmbedding`, `aiRerank`)
 * may only tighten the platform ceilings, and the reader turns a present but
 * invalid field into its tightest value (fail closed). So a hand-written
 * `"100"` would switch the feature off; every generic settings writer refuses
 * such a value instead of storing it.
 */
const refuses = (key: string, value: unknown) => {
  try {
    assertSettingWritable(key, value);
  } catch (err) {
    return err instanceof SettingWriteError ? `${err.code}:${err.status}` : 'other error';
  }
  return 'accepted';
};

describe('assertSettingWritable — AI quota settings', () => {
  for (const key of ['aiGeneration', 'aiEmbedding', 'aiRerank']) {
    it(`${key}: accepts whole numbers at or above the minimum, and an empty setting`, () => {
      expect(refuses(key, {})).toBe('accepted');
      expect(refuses(key, { requestsPerHour: 0 })).toBe('accepted');
      expect(refuses(key, { requestsPerHour: 100, budgetPerDay: 5_000 })).toBe('accepted');
    });

    it.each([
      ['a numeric string', { requestsPerHour: '100' }],
      ['a null field', { budgetPerDay: null }],
      ['a negative value', { requestsPerHour: -1 }],
      ['a fraction', { budgetPerDay: 2.5 }],
      ['an unknown field (a typo reads as no limit)', { requestPerHour: 5 }],
      ['a value that is not an object', 'off'],
      ['an array', [1]],
      ['null', null],
    ])(`${key}: refuses %s`, (_label, value) => {
      expect(refuses(key, value)).toBe('SETTING_INVALID:400');
    });

    it(`${key}: may always be deleted (falls back to the platform ceiling)`, () => {
      expect(() => assertSettingWritable(key, undefined, { deleting: true })).not.toThrow();
    });
  }

  it('aiGeneration: maxConcurrent starts at 1, and the principal limit is accepted', () => {
    expect(refuses('aiGeneration', { maxConcurrent: 0 })).toBe('SETTING_INVALID:400');
    expect(refuses('aiGeneration', { maxConcurrent: 1, principalRequestsPerHour: 10 })).toBe('accepted');
  });

  it('the rerank and embedding settings do not take generation-only fields', () => {
    expect(refuses('aiRerank', { maxConcurrent: 2 })).toBe('SETTING_INVALID:400');
    expect(refuses('aiEmbedding', { principalRequestsPerHour: 2 })).toBe('SETTING_INVALID:400');
  });
});
