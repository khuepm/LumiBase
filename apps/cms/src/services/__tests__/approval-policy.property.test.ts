import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  APPROVAL_TTL_DEFAULT_HOURS,
  approvalDeadline,
  parseApprovalTtl,
  validateApprovalSettings,
} from '../approval-policy-service';

const DEFAULT = { ttlHours: APPROVAL_TTL_DEFAULT_HOURS, source: 'default' as const };

describe('approval deadline setting', () => {
  const cases: Array<[unknown, ReturnType<typeof parseApprovalTtl>]> = [
    [undefined, { ...DEFAULT, storedInvalid: false }],
    [{}, { ...DEFAULT, storedInvalid: false }],
    [{ other: 1 }, { ...DEFAULT, storedInvalid: false }],
    [{ ttlHours: null }, { ttlHours: null, source: 'site', storedInvalid: false }],
    [{ ttlHours: 1 }, { ttlHours: 1, source: 'site', storedInvalid: false }],
    [{ ttlHours: 2160 }, { ttlHours: 2160, source: 'site', storedInvalid: false }],
    ...[{ ttlHours: '24' }, { ttlHours: 0 }, { ttlHours: -1 }, { ttlHours: 1.5 }, { ttlHours: 2161 }, { ttlHours: [24] }, 'abc', null, [24]].map(
      (value): [unknown, ReturnType<typeof parseApprovalTtl>] => [value, { ...DEFAULT, storedInvalid: true }],
    ),
  ];

  it.each(cases)('reads %j', (value, expected) => {
    expect(parseApprovalTtl(value)).toEqual(expected);
    expect(validateApprovalSettings(value ?? {}) !== null || value === null).toBe(expected.storedInvalid);
  });

  it('whatever is stored, the result is a bounded number, or null only when null was stored', () => {
    fc.assert(
      fc.property(fc.oneof(fc.anything(), fc.record({ ttlHours: fc.oneof(fc.anything(), fc.double(), fc.integer()) })), (value) => {
        const { ttlHours } = parseApprovalTtl(value);
        if (ttlHours === null) {
          expect((value as { ttlHours: unknown }).ttlHours).toBeNull();
        } else {
          expect(Number.isInteger(ttlHours) && ttlHours >= 1 && ttlHours <= 2160).toBe(true);
        }
      }),
    );
  });

  it('a deadline is the parking time plus the hours, or none', () => {
    const now = new Date('2027-01-01T00:00:00Z');
    expect(approvalDeadline({ ttlHours: 24 }, now)?.toISOString()).toBe('2027-01-02T00:00:00.000Z');
    expect(approvalDeadline({ ttlHours: null }, now)).toBeNull();
  });
});
