import { describe, expect, it } from 'vitest';
import { parseOrganizationReleaseValues } from '../organization';
import { defineReleaseFlags, organizationDefaultable, RELEASE_FLAGS, type ReleaseFlagDefinition } from '../registry';

const base: ReleaseFlagDefinition = {
  key: 'fresh',
  description: 'Fresh.',
  stage: 'dark',
  siteToggle: true,
  siteDefault: false,
  owner: '#1',
  removeBy: '2099-01-01',
};
const registry = defineReleaseFlags([
  base,
  { ...base, key: 'instance-only', siteToggle: false },
  { ...base, key: 'legacy', stage: 'ga', siteSetting: { key: 'contentOs', field: 'mcp' } },
]);

describe('organizationDefaultable', () => {
  it('allows site toggles stored under release.flags only', () => {
    expect(organizationDefaultable(registry.get('fresh')!)).toBe(true);
    expect(organizationDefaultable(registry.get('instance-only')!)).toBe(false);
    expect(organizationDefaultable(registry.get('legacy')!)).toBe(false);
  });

  // The legacy switches (#896) read the site value directly; none of them may
  // pick up an organization default (it could switch /api/v1/mcp on).
  it('excludes every legacy switch in the real registry', () => {
    for (const def of RELEASE_FLAGS.values()) {
      if (def.siteSetting) expect(organizationDefaultable(def)).toBe(false);
    }
  });
});

describe('parseOrganizationReleaseValues', () => {
  it('keeps booleans of defaultable flags only', () => {
    expect(
      parseOrganizationReleaseValues(
        {
          contentOs: { mcp: { allowOrganizationTools: true } },
          releaseFlags: { fresh: true, legacy: true, 'instance-only': false, unknown: true },
        },
        registry,
      ),
    ).toEqual({ fresh: true });
    expect(parseOrganizationReleaseValues({ releaseFlags: { fresh: 'yes' } }, registry)).toEqual({});
  });

  it.each([null, undefined, 'x', [], { releaseFlags: [] }, { releaseFlags: 'on' }])(
    'reads %j as no defaults',
    (settings) => {
      expect(parseOrganizationReleaseValues(settings, registry)).toEqual({});
    },
  );
});
