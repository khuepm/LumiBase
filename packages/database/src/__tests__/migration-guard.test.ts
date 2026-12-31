import { describe, expect, it } from 'vitest';
import {
  classifyHistory,
  detectHistoryMismatch,
  formatDatabaseAhead,
  formatHistoryMismatchError,
} from '../migration-guard';

const LOCAL = [{ tag: '0000_lumibase_init', hash: 'hash_init' }];

describe('detectHistoryMismatch', () => {
  it('returns null for a fresh database (no applied migrations)', () => {
    expect(detectHistoryMismatch(LOCAL, [])).toBeNull();
  });

  it('returns null when every applied hash maps to a bundled migration', () => {
    expect(detectHistoryMismatch(LOCAL, [{ hash: 'hash_init' }])).toBeNull();
  });

  it('flags a database migrated with a history the checkout no longer bundles', () => {
    const applied = [{ hash: 'legacy_0000' }, { hash: 'legacy_0001' }, { hash: 'hash_init' }];
    const mismatch = detectHistoryMismatch(LOCAL, applied);
    expect(mismatch).toEqual({
      appliedCount: 3,
      unknownHashes: ['legacy_0000', 'legacy_0001'],
    });
  });

  it('flags a pre-squash database where nothing matches the local journal', () => {
    const applied = [{ hash: 'legacy_0000' }];
    expect(detectHistoryMismatch(LOCAL, applied)).toEqual({
      appliedCount: 1,
      unknownHashes: ['legacy_0000'],
    });
  });
});

describe('classifyHistory', () => {
  const HISTORY = [
    { tag: '0000_init', hash: 'h0', when: 100 },
    { tag: '0001_a', hash: 'h1', when: 200 },
    { tag: '0002_b', hash: 'h2', when: 300 },
  ];
  const row = (hash: string, createdAt: number) => ({ hash, createdAt });
  const ALL_APPLIED = HISTORY.map((m) => row(m.hash, m.when));

  it('is in sync on a fresh database', () => {
    expect(classifyHistory(HISTORY, [])).toEqual({ kind: 'in-sync' });
  });

  it('is in sync when current, and when bundled migrations are still pending', () => {
    expect(classifyHistory(HISTORY, ALL_APPLIED)).toEqual({ kind: 'in-sync' });
    expect(classifyHistory(HISTORY, ALL_APPLIED.slice(0, 2))).toEqual({ kind: 'in-sync' });
  });

  it('is ahead when the whole bundled history is applied and only newer rows are unknown', () => {
    const applied = [...ALL_APPLIED, row('h3', 400), row('h4', 500)];
    expect(classifyHistory(HISTORY, applied)).toEqual({
      kind: 'database-ahead',
      aheadBy: 2,
      lastLocalTag: '0002_b',
    });
    expect(detectHistoryMismatch(HISTORY, applied)).toBeNull();
  });

  it('is ahead for a journal cut at an earlier target', () => {
    expect(classifyHistory(HISTORY.slice(0, 1), ALL_APPLIED)).toEqual({
      kind: 'database-ahead',
      aheadBy: 2,
      lastLocalTag: '0000_init',
    });
  });

  it('is foreign when branches diverged: a bundled migration is missing and a newer one is unknown', () => {
    const applied = [...ALL_APPLIED.slice(0, 2), row('other_branch', 400)];
    expect(classifyHistory(HISTORY, applied)).toEqual({
      kind: 'foreign',
      appliedCount: 3,
      unknownHashes: ['other_branch'],
    });
  });

  it('is foreign for a pre-squash history, also after a forced migrate put the bundled one on top', () => {
    const legacy = [row('legacy_0', 10), row('legacy_1', 20)];
    expect(classifyHistory(HISTORY, legacy).kind).toBe('foreign');
    expect(classifyHistory(HISTORY, [...legacy, ...ALL_APPLIED]).kind).toBe('foreign');
    // One old unknown row is enough, however many newer ones there are.
    expect(classifyHistory(HISTORY, [...legacy, ...ALL_APPLIED, row('h3', 400)]).kind).toBe('foreign');
  });

  it('is foreign when an unknown row shares the time of the last bundled migration', () => {
    expect(classifyHistory(HISTORY, [...ALL_APPLIED, row('twin', 300)]).kind).toBe('foreign');
  });

  it('is foreign when a bundled file was edited after it was applied', () => {
    const edited = [...ALL_APPLIED.slice(0, 2), row('h2_before_edit', 300)];
    expect(classifyHistory(HISTORY, edited).kind).toBe('foreign');
  });

  it('is foreign when this build bundles no migration but the database has some', () => {
    expect(classifyHistory([], ALL_APPLIED).kind).toBe('foreign');
    expect(classifyHistory([], []).kind).toBe('in-sync');
  });

  it('never guesses "ahead" without timestamps', () => {
    const withoutWhen = HISTORY.map(({ tag, hash }) => ({ tag, hash }));
    expect(classifyHistory(withoutWhen, [...ALL_APPLIED, row('h3', 400)]).kind).toBe('foreign');
    expect(classifyHistory(HISTORY, [...ALL_APPLIED, { hash: 'h3' }]).kind).toBe('foreign');
    expect(classifyHistory(HISTORY, [...ALL_APPLIED, row('h3', Number.NaN)]).kind).toBe('foreign');
  });
});

describe('formatDatabaseAhead', () => {
  it('says nothing is applied and never tells the operator to drop the database', () => {
    const message = formatDatabaseAhead({ aheadBy: 4, lastLocalTag: '0093_x' });
    expect(message).toContain('ahead of this build by 4 migration(s)');
    expect(message).toContain('this build ends at 0093_x');
    expect(message).toContain('Nothing to apply');
    expect(message).not.toMatch(/drop/i);
  });
});

describe('formatHistoryMismatchError', () => {
  it('names the counts, the reset commands, and the bypass', () => {
    const message = formatHistoryMismatchError({
      appliedCount: 39,
      unknownHashes: Array.from({ length: 39 }, (_, i) => `legacy_${i}`),
    });
    expect(message).toContain('39 of 39');
    expect(message).toContain('docker compose -f docker/docker-compose.yml down -v');
    expect(message).toContain('DROP DATABASE');
    expect(message).toContain('FORCE_MIGRATE=true');
    expect(message).toContain('ADR-010');
  });
});
