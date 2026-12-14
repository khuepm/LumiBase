import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Database } from '@lumibase/database';

import type { AppEnv } from '../../../env';

/**
 * Sign-in code mail (#145, GHSA-hvhg-5rfv-j5f5): the site's `login_code`
 * template is edited by that site's admin, who can make it send `{{code}}`
 * anywhere. With `builtInOnly` (an account that reaches beyond the site) the
 * built-in message is sent instead.
 */

interface SendInput {
  templateKey?: string;
  inline?: { subject: string; html: string; text: string };
}

const sent: SendInput[] = [];

vi.mock('../../../services/email/email-service', () => ({
  EmailService: { fromEnv: () => ({}) },
}));

vi.mock('../service', () => ({
  EmailModuleService: class {
    async listTemplates() {
      return [{ key: 'login_code', enabled: true }];
    }
    async send(input: SendInput) {
      sent.push(input);
      return { result: { ok: true } };
    }
  },
}));

const { sendLoginCodeEmail } = await import('../login-code');

const db = {
  select: () => ({ from: () => ({ where: () => ({ limit: async () => [{ displayTitle: 'Site A', name: 'site-a' }] }) }) }),
} as unknown as Database;
const base = { db, siteId: 'site_a', env: {} as AppEnv['Bindings'], email: 'member@example.test', code: '482910' };

describe('sendLoginCodeEmail: template or built-in message', () => {
  beforeEach(() => {
    sent.length = 0;
  });

  it("uses the site's enabled login_code template by default", async () => {
    await sendLoginCodeEmail(base);
    expect(sent[0]?.templateKey).toBe('login_code');
  });

  it('with builtInOnly never renders the site template', async () => {
    await sendLoginCodeEmail({ ...base, builtInOnly: true });
    expect(sent[0]?.templateKey).toBeUndefined();
    expect(sent[0]?.inline?.text).toContain('482910');
  });
});
