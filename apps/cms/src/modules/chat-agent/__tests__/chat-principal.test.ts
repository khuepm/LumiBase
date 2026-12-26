import { describe, expect, it } from 'vitest';
import { approvalDeciderFromAuth } from '../../../services/governed-capabilities';
import { isLocalHumanDecider } from '../../../services/external-action-audit';
import { chatPrincipal } from '../dispatch';

describe('chat principals as approval deciders', () => {
  it('Slack names who clicked in a payload it signs: a person', () => {
    const principal = chatPrincipal({ userId: 'u1', channel: 'slack' });
    expect(principal.delegatedBy).toBeUndefined();
    expect(approvalDeciderFromAuth(principal)).toEqual({ kind: 'human', userId: 'u1' });
  });

  it.each(['webhook', 'some-future-channel'])('%s only states the user: not a person', (channel) => {
    const principal = chatPrincipal({ userId: 'u1', channel });
    expect(principal.delegatedBy).toBe(`chat-agent:${channel}`);
    expect(approvalDeciderFromAuth(principal)).toEqual({ kind: 'api_key' });
  });

  it('a session acting as another user is not a person either, whatever the shape of `act`', () => {
    for (const act of [{ sub: 'x' }, 'x', '', 0, false]) {
      expect(approvalDeciderFromAuth({ type: 'user', userId: 'u1', raw: { act } })).toEqual({ kind: 'api_key' });
    }
    expect(approvalDeciderFromAuth({ type: 'user', userId: 'u1', raw: { act: null } }).kind).toBe('human');
  });

  it('an end-user session of the site frontend is not a person who decides', () => {
    const decider = approvalDeciderFromAuth({ type: 'user', userId: 'u1', isFrontendUser: true, roles: [], raw: {} });
    expect(decider).toEqual({ kind: 'api_key' });
    expect(isLocalHumanDecider(decider)).toBe(false);
  });

  it('an external issuer session is human, but not a local one', () => {
    const decider = approvalDeciderFromAuth({ type: 'user', userId: 'u1', externalIssuer: 'https://idp.invalid', raw: {} });
    expect(decider).toEqual({ kind: 'human', userId: 'u1', viaExternalIssuer: true });
    expect(isLocalHumanDecider(decider)).toBe(false);
    expect(isLocalHumanDecider({ kind: 'human', userId: 'u1' })).toBe(true);
    for (const other of [undefined, null, { kind: 'agent' as const }, { kind: 'api_key' as const }]) {
      expect(isLocalHumanDecider(other)).toBe(false);
    }
  });
});
