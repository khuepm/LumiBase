import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Database } from '@lumibase/database';

import type { AppEnv } from '../../../env';

/**
 * Which message carries an invite link (GHSA-hvhg-5rfv-j5f5).
 *
 * A site's `teammate_invite` template is edited by that site's admin, who can
 * make it send `{{acceptUrl}}` anywhere (an `<img src>`). The template may
 * carry the link only for an account that belongs to this site alone; with
 * `builtInOnly`, and for every join link, the built-in message is sent.
 */

interface SendInput {
  to: string[];
  templateKey?: string;
  inline?: { subject: string; html: string; text: string };
  variables: Record<string, unknown>;
}

const sent: SendInput[] = [];
let templates: Array<{ key: string; enabled: boolean }> = [];

vi.mock('../../../services/email/email-service', () => ({
  EmailService: { fromEnv: () => ({}) },
}));

vi.mock('../service', () => ({
  EmailModuleService: class {
    async listTemplates() {
      return templates;
    }
    async send(input: SendInput) {
      sent.push(input);
      return { result: { ok: true } };
    }
  },
}));

const { sendTeammateInvite } = await import('../invite');

const db = {
  select: () => ({
    from: () => ({
      where: () => ({ limit: async () => [{ siteUrl: 'https://site.example.test', displayTitle: 'Site A' }] }),
    }),
  }),
} as unknown as Database;

const ACCEPT = 'https://studio.example.test/accept-invite?token=secret-accept-token';
const JOIN = 'https://studio.example.test/accept-invite?mode=join&token=secret-join-token';
const base = { db, siteId: 'site_a', env: {} as AppEnv['Bindings'], email: 'invitee@example.test' };

describe('sendTeammateInvite: template or built-in message', () => {
  beforeEach(() => {
    sent.length = 0;
    templates = [{ key: 'teammate_invite', enabled: true }];
  });

  it("uses the site's enabled teammate_invite template for a site-only invitee", async () => {
    const result = await sendTeammateInvite({ ...base, acceptUrl: ACCEPT });
    expect(result).toEqual({ attempted: true, ok: true, reason: undefined });
    expect(sent).toHaveLength(1);
    expect(sent[0]?.templateKey).toBe('teammate_invite');
    expect(sent[0]?.variables['acceptUrl']).toBe(ACCEPT);
  });

  it('with builtInOnly never renders the site template; the link is in the built-in message', async () => {
    await sendTeammateInvite({ ...base, acceptUrl: ACCEPT, builtInOnly: true });
    expect(sent).toHaveLength(1);
    expect(sent[0]?.templateKey).toBeUndefined();
    expect(sent[0]?.inline?.html).toContain(ACCEPT);
    expect(sent[0]?.inline?.text).toContain(ACCEPT);
  });

  it('a join link always goes in the built-in message, never the site template', async () => {
    await sendTeammateInvite({ ...base, joinUrl: JOIN });
    expect(sent).toHaveLength(1);
    expect(sent[0]?.templateKey).toBeUndefined();
    expect(sent[0]?.inline?.html).toContain(JOIN.replace(/&/g, '&amp;'));
    expect(sent[0]?.variables).toEqual({});
  });

  it('sends nothing when the join link could not be built', async () => {
    const result = await sendTeammateInvite({ ...base, joinUrl: null });
    expect(result).toEqual({ attempted: false, ok: false, reason: 'no-join-link' });
    expect(sent).toHaveLength(0);
  });
});
