import { describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_FLOW_MAIL_POLICY, flowMailCeilingsFromEnv, isAllowedRecipientEntry, resolveFlowMailPolicy,
} from '../flow-mail-policy';
import { assertSettingWritable, SettingWriteError } from '../settings-write-guard';

const ceilings = flowMailCeilingsFromEnv({});
const write = (value: unknown, env: Record<string, unknown> = {}) => {
  try {
    assertSettingWritable('flowsMail', value, { captchaBinding: { siteId: 's', env } });
    return 'ok';
  } catch (err) {
    return (err as SettingWriteError).code;
  }
};

describe('flow mail policy (E06, Req 4.15)', () => {
  it('defaults to the site users only, within the platform limits', () => {
    expect(resolveFlowMailPolicy({}, ceilings)).toEqual(DEFAULT_FLOW_MAIL_POLICY);
  });

  it('a site can lower a limit and cannot raise one', () => {
    expect(resolveFlowMailPolicy({ recipientsPerDay: 5, perFlowRecipientsPerHour: 1e6, maxRecipientsPerSend: 999 }, ceilings))
      .toMatchObject({ recipientsPerDay: 5, perFlowRecipientsPerHour: 60, maxRecipientsPerSend: 50 });
    expect(resolveFlowMailPolicy({ recipientsPerDay: 0 }, ceilings).recipientsPerDay).toBe(0);
  });

  it('a malformed field reads as its tightest value, siblings stay', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(resolveFlowMailPolicy({ recipientsPerDay: '100', maxRecipientsPerSend: 4, allowedRecipients: 'a@b.co' }, ceilings))
      .toEqual({ recipientsPerDay: 0, maxRecipientsPerSend: 4, allowedRecipients: [], perFlowRecipientsPerHour: 60 });
    expect(resolveFlowMailPolicy('on', ceilings)).toMatchObject({ recipientsPerDay: 0, perFlowRecipientsPerHour: 0 });
    expect(resolveFlowMailPolicy({ allowedRecipients: ['@*.example', 'ok@b.co'] }, ceilings).allowedRecipients).toEqual(['ok@b.co']);
    warn.mockRestore();
  });

  it.each(['@example.org', 'ops@example.org'])('allows the entry %s', (entry) => expect(isAllowedRecipientEntry(entry)).toBe(true));
  it.each(['*', '@', '@*', '@*.example.org', '@example', 'example.org', 'Ops@example.org', 'a@b.co, c@d.co', '@a@b.co', 5, null])(
    'refuses the entry %s', (entry) => expect(isAllowedRecipientEntry(entry)).toBe(false),
  );

  it('the settings store refuses what the reader would tighten', () => {
    expect(write({ allowedRecipients: ['@example.org'], recipientsPerDay: 0, maxRecipientsPerSend: 50 })).toBe('ok');
    for (const value of [null, [], 'x', { recipientsPerDay: '5' }, { recipientsPerDay: -1 }, { maxRecipientsPerSend: 0 }, { other: 1 },
      { allowedRecipients: ['@*'] }, { allowedRecipients: '@example.org' }, { allowedRecipients: Array(101).fill('a@b.co') }]) {
      expect(write(value), JSON.stringify(value)).toBe('SETTING_INVALID');
    }
  });

  it('and a limit above the platform, as this deployment sets it', () => {
    expect(write({ maxRecipientsPerSend: 51 })).toBe('SETTING_LIMIT_EXCEEDS_PLATFORM');
    expect(write({ recipientsPerDay: 501 })).toBe('SETTING_LIMIT_EXCEEDS_PLATFORM');
    expect(write({ recipientsPerDay: 501 }, { FLOW_MAIL_SITE_RECIPIENTS_PER_DAY: '1000' })).toBe('ok');
    expect(write({ perFlowRecipientsPerHour: 6 }, { FLOW_MAIL_FLOW_RECIPIENTS_PER_HOUR: '5' })).toBe('SETTING_LIMIT_EXCEEDS_PLATFORM');
  });
});
