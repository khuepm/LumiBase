import { describe, expect, it } from 'vitest';
import { validateAgentToolInput } from '../../agent-tools';
import { FeatureLifecycleToolSchemas } from '../tools';

const proposal = {
  key: 'content-os-mcp',
  change: { flags: { 'content-os.mcp': false } },
  reason: 'Not used on this site.',
  fingerprint: 'a'.repeat(64),
};

describe('proposeFeatureChange input', () => {
  it('accepts a proposal that carries the fingerprint of its preflight', () => {
    expect(FeatureLifecycleToolSchemas.proposeFeatureChange.safeParse(proposal).success).toBe(true);
    expect(validateAgentToolInput('proposeFeatureChange', proposal)).toMatchObject({ ok: true });
  });

  // @covers feature-lifecycle 6.5
  it.each([
    ['no fingerprint', undefined],
    ['an empty fingerprint', ''],
    ['null', null],
    ['a short one', 'a'.repeat(63)],
    ['one that is not lower-case hex', 'G'.repeat(64)],
  ])('refuses %s', (_what, fingerprint) => {
    const { fingerprint: _dropped, ...rest } = proposal;
    const input = fingerprint === undefined ? rest : { ...rest, fingerprint };
    const parsed = FeatureLifecycleToolSchemas.proposeFeatureChange.safeParse(input);
    expect(parsed.error?.issues.map((issue) => issue.path)).toEqual([['fingerprint']]);
    expect(validateAgentToolInput('proposeFeatureChange', input)).toMatchObject({ ok: false });
  });
});
