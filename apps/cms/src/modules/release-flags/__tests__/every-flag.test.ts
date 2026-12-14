import { describe, expect, it } from 'vitest';
import { organizationDefaultable, RELEASE_FLAGS } from '../registry';
import { parseReleaseFlagOverrides, resolveReleaseFlag, type ReleaseInputs } from '../resolver';

/**
 * Every declared flag exercised ON and OFF (#869 Part 1: "each flag exercised
 * ON and OFF in CI"). Iterates the real registry, so a newly declared flag is
 * covered without touching this file: the env kill switch, a manifest release,
 * and — for site toggles — the site choice and (where allowed) the
 * organization default must each be able to turn it both ways.
 */

const none: ReleaseInputs = { envOverrides: new Map(), manifestFlags: null, siteValues: {} };

describe.each([...RELEASE_FLAGS.values()].map((def) => [def.key, def] as const))('release flag %s', (key, def) => {
  it('LUMIBASE_RELEASE_FLAGS turns it off and back on', () => {
    for (const value of [true, false]) {
      const { overrides } = parseReleaseFlagOverrides(`${key}=${value ? 'on' : 'off'}`, RELEASE_FLAGS);
      const state = resolveReleaseFlag(def, { ...none, envOverrides: overrides, siteValues: { [key]: true } });
      expect(state).toMatchObject({ released: value, releasedBy: 'env' });
      if (!value) expect(state.enabled).toBe(false);
    }
  });

  it('a manifest releases and withdraws it', () => {
    for (const value of [true, false]) {
      const state = resolveReleaseFlag(def, { ...none, manifestFlags: { [key]: value }, siteValues: { [key]: true } });
      expect(state).toMatchObject({ released: value, releasedBy: 'manifest', enabled: value });
    }
  });

  it.runIf(def.siteToggle)('a site choice switches it once released', () => {
    for (const value of [true, false]) {
      const state = resolveReleaseFlag(def, { ...none, manifestFlags: { [key]: true }, siteValues: { [key]: value } });
      expect(state).toMatchObject({ enabled: value, enabledBy: 'site' });
    }
  });

  it.runIf(organizationDefaultable(def))('an organization default switches it once released', () => {
    for (const value of [true, false]) {
      const state = resolveReleaseFlag(def, {
        ...none,
        manifestFlags: { [key]: true },
        organizationValues: { [key]: value },
      });
      expect(state).toMatchObject({ enabled: value, enabledBy: 'organization' });
    }
  });
});
