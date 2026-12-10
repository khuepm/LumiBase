import { describe, expect, it, vi } from 'vitest';

import {
  MAILCHANNELS_MAX_PERSONALIZATIONS,
  MailchannelsTransport,
  NodemailerTransport,
  type EmailMessage,
} from '../transport';

/**
 * B244 — a multi-recipient send must never show one recipient's address to
 * another. MailChannels writes a personalization's whole `to` list into the
 * `To:` header of the copy it delivers, so each recipient needs its own
 * personalization; SMTP sends one message per recipient.
 */

type Personalization = {
  to: Array<{ email: string }>;
  cc?: Array<{ email: string }>;
  dkim_domain?: string;
};
type Payload = {
  personalizations: Personalization[];
  headers?: Record<string, string>;
  subject: string;
};

function capture(status = 202) {
  const bodies: Payload[] = [];
  const fetchFn = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)) as Payload);
    return new Response(null, { status });
  });
  return { bodies, fetchFn: fetchFn as unknown as typeof fetch, calls: fetchFn };
}

const newsletter = (to: string[], extra: Partial<EmailMessage> = {}): EmailMessage => ({
  from: 'news@example.test',
  to,
  subject: 'Weekly',
  html: '<p>hi</p>',
  headers: { 'List-Unsubscribe': '<https://example.test/u>', 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' },
  ...extra,
});

/** Every address a delivered copy exposes (its To + Cc). */
const visible = (p: Personalization) => [...p.to, ...(p.cc ?? [])].map((r) => r.email);

describe('MailchannelsTransport — recipient privacy (B244)', () => {
  it('gives every recipient its own personalization so no copy lists another recipient', async () => {
    const { bodies, fetchFn } = capture();
    const to = ['a@example.test', 'b@example.test', 'c@example.test'];
    const res = await new MailchannelsTransport(fetchFn).send(newsletter(to));

    expect(res.ok).toBe(true);
    expect(bodies).toHaveLength(1);
    const ps = bodies[0]!.personalizations;
    expect(ps.map((p) => p.to)).toEqual(to.map((email) => [{ email }]));
    for (const p of ps) {
      const [self] = p.to.map((r) => r.email);
      const others = to.filter((addr) => addr !== self);
      expect(visible(p).some((addr) => others.includes(addr))).toBe(false);
    }
  });

  it('keeps message-level headers (List-Unsubscribe) on the request for every copy', async () => {
    const { bodies, fetchFn } = capture();
    await new MailchannelsTransport(fetchFn).send(newsletter(['a@example.test', 'b@example.test']));
    expect(bodies[0]!.headers).toEqual({
      'List-Unsubscribe': '<https://example.test/u>',
      'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
    });
    for (const p of bodies[0]!.personalizations) expect(p).not.toHaveProperty('headers');
  });

  it('sends cc once (first copy only) and never exposes the other recipients to it', async () => {
    const { bodies, fetchFn } = capture();
    await new MailchannelsTransport(fetchFn).send(
      newsletter(['a@example.test', 'b@example.test'], { cc: ['boss@example.test'] }),
    );
    const ps = bodies[0]!.personalizations;
    expect(ps[0]).toEqual({ to: [{ email: 'a@example.test' }], cc: [{ email: 'boss@example.test' }] });
    expect(ps[1]).toEqual({ to: [{ email: 'b@example.test' }] });
  });

  it('signs every personalization with the DKIM key', async () => {
    const { bodies, fetchFn } = capture();
    await new MailchannelsTransport(fetchFn).send(
      newsletter(['a@example.test', 'b@example.test'], {
        dkim: { domainName: 'example.test', keySelector: 's1', privateKey: 'QUJD' },
      }),
    );
    for (const p of bodies[0]!.personalizations) expect(p.dkim_domain).toBe('example.test');
  });

  it(`batches at ${MAILCHANNELS_MAX_PERSONALIZATIONS} personalizations per request`, async () => {
    const { bodies, fetchFn } = capture();
    const to = Array.from({ length: MAILCHANNELS_MAX_PERSONALIZATIONS + 5 }, (_, i) => `u${i}@example.test`);
    const res = await new MailchannelsTransport(fetchFn).send(newsletter(to));
    expect(res.ok).toBe(true);
    expect(bodies.map((b) => b.personalizations.length)).toEqual([MAILCHANNELS_MAX_PERSONALIZATIONS, 5]);
    expect(bodies.flatMap((b) => b.personalizations.map((p) => p.to[0]!.email))).toEqual(to);
    for (const b of bodies) expect(b.personalizations.every((p) => p.to.length === 1)).toBe(true);
  });

  it('stops at the first failing batch and reports it', async () => {
    const { fetchFn, calls } = capture(503);
    const to = Array.from({ length: MAILCHANNELS_MAX_PERSONALIZATIONS + 1 }, (_, i) => `u${i}@example.test`);
    const res = await new MailchannelsTransport(fetchFn).send(newsletter(to));
    expect(res).toMatchObject({ ok: false, retryable: true });
    expect(calls).toHaveBeenCalledTimes(1);
  });
});

describe('NodemailerTransport — recipient privacy (B244)', () => {
  it('sends one message per recipient, each addressed to that recipient alone', async () => {
    const sent: Array<{ to: string }> = [];
    const t = new NodemailerTransport('smtp://localhost');
    (t as unknown as { handle: unknown }).handle = {
      sendMail: async (o: { to: string }) => void sent.push(o),
    };
    const to = ['a@example.test', 'b@example.test', 'c@example.test'];
    const res = await t.send(newsletter(to));
    expect(res.ok).toBe(true);
    expect(sent.map((m) => m.to)).toEqual(to);
  });
});
