import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { AuthPrincipal } from '../../../env';
import { humanOnlyLoosenings, isHumanPrincipal } from '../human-only';
import { RELEASE_FLAGS, defineReleaseFlags, organizationDefaultable } from '../registry';
import { resolveReleaseFlag } from '../resolver';
import { composeSiteValues } from '../storage';

const HUMAN_ONLY = [...RELEASE_FLAGS.values()].filter((def) => def.humanOnly);

describe('humanOnly flags', () => {
  it('are the switches that loosen the agent approval gate', () => {
    expect(HUMAN_ONLY.map((def) => def.key).sort()).toEqual([
      'agent-runs.scoped-credentials',
      'content-os.agent-review',
      'content-os.veto-window',
      'feature-lifecycle.agent-writes',
    ]);
  });

  it('cannot be defaulted by an organization, so one stored there is ignored', () => {
    for (const def of HUMAN_ONLY) {
      expect(organizationDefaultable(def), def.key).toBe(false);
      const state = resolveReleaseFlag(def, {
        envOverrides: new Map([[def.key, true]]),
        manifestFlags: null,
        siteValues: {},
        organizationValues: { [def.key]: true },
      });
      expect(state).toMatchObject({ released: true, enabled: false, organizationValue: null });
    }
  });

  it('must be a site toggle that is off by default', () => {
    const def = { key: 'x', description: 'X.', stage: 'dark', siteToggle: true, siteDefault: false, owner: '#1', removeBy: '2099-01-01', humanOnly: true } as const;
    expect(() => defineReleaseFlags([def])).not.toThrow();
    expect(() => defineReleaseFlags([{ ...def, siteToggle: false }])).toThrow(/humanOnly/);
    expect(() => defineReleaseFlags([{ ...def, siteDefault: true }])).toThrow(/humanOnly/);
  });
});

describe('humanOnlyLoosenings', () => {
  const check = (key: string, before: unknown, after: unknown) => humanOnlyLoosenings(key, before, after, RELEASE_FLAGS);

  it('reports a switch that goes on, and nothing else', () => {
    expect(check('contentOs', { mcp: true }, { mcp: true, agentReview: true })).toEqual(['content-os.agent-review']);
    expect(check('contentOs', undefined, { vetoWindow: true, agentReview: true }).sort()).toEqual([
      'content-os.agent-review', 'content-os.veto-window',
    ]);
    expect(check('release.flags', {}, { 'feature-lifecycle.agent-writes': true })).toEqual(['feature-lifecycle.agent-writes']);
    expect(check('contentOs', { agentReview: true }, { agentReview: true, mcp: true })).toEqual([]);
    expect(check('contentOs', { agentReview: true }, { agentReview: false })).toEqual([]);
    expect(check('contentOs', { agentReview: true }, undefined)).toEqual([]);
    expect(check('contentOs', {}, { mcp: true, reconciler: true })).toEqual([]);
    expect(check('somethingElse', {}, { agentReview: true })).toEqual([]);
  });

  it('an empty answer means no humanOnly flag the resolver reads turned on', () => {
    const value = fc.constantFrom<unknown>(true, false, null, 'true', 1, undefined);
    const object = fc.oneof(
      fc.record(
        { agentReview: value, vetoWindow: value, mcp: value, 'feature-lifecycle.agent-writes': value, 'content-os.agent-review': value },
        { requiredKeys: [] },
      ),
      fc.constantFrom<unknown>(null, undefined, 'x', [true], 3),
    );
    fc.assert(
      fc.property(fc.constantFrom('contentOs', 'release.flags', 'aiDecisions'), object, object, (key, before, after) => {
        const was = composeSiteValues(new Map([[key, before]]), RELEASE_FLAGS);
        const now = composeSiteValues(new Map([[key, after]]), RELEASE_FLAGS);
        const turnedOn = HUMAN_ONLY.map((def) => def.key).filter((k) => now[k] === true && was[k] !== true);
        expect(check(key, before, after).sort()).toEqual(turnedOn.sort());
      }),
      { numRuns: 1000 },
    );
  });
});

describe('isHumanPrincipal', () => {
  it.each<[string, Partial<AuthPrincipal> | undefined, boolean]>([
    ['a signed-in user', { userId: 'u1' }, true],
    ['no principal', undefined, false],
    ['a principal without a user', { roles: ['admin'] }, false],
    ['an API key, even one linked to a user', { userId: 'u1', apiKeyId: 'k1', type: 'api_key' }, false],
    ['an anonymous principal', { type: 'anonymous', userId: 'u1' }, false],
    ['a connector holding an OAuth token', { userId: 'u1', oauth: { clientId: 'c' } } as unknown as Partial<AuthPrincipal>, false],
  ])('%s → %s', (_name, auth, expected) => {
    expect(isHumanPrincipal(auth as AuthPrincipal | undefined)).toBe(expected);
  });
});
