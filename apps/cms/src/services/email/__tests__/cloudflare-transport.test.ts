import { describe, expect, it, vi } from 'vitest';

import { EmailService } from '../email-service';
import {
  CloudflareEmailTransport,
  MailchannelsTransport,
  cloudflareRuntimeTransport,
  type CloudflareEmailBuilder,
  type CloudflareSendEmailBinding,
  type EmailMessage,
} from '../transport';
import { EmailChannelFactory } from '../../../modules/notifications/email-channel';
import type { NotificationPayload } from '../../../modules/notifications/types';

function binding(fail?: (msg: CloudflareEmailBuilder) => unknown) {
  const sent: CloudflareEmailBuilder[] = [];
  const send = vi.fn(async (msg: CloudflareEmailBuilder) => {
    const err = fail?.(msg);
    if (err) throw err;
    sent.push(msg);
    return { messageId: `m-${sent.length}` };
  });
  return { sent, send, binding: { send } satisfies CloudflareSendEmailBinding };
}

function codedError(code: string, message = code): Error {
  return Object.assign(new Error(message), { code });
}

const message = (extra: Partial<EmailMessage> = {}): EmailMessage => ({
  from: 'no-reply@mail.example.test',
  to: ['a@example.test'],
  subject: 'Reset your password',
  html: '<p>hi</p>',
  text: 'hi',
  ...extra,
});

describe('CloudflareEmailTransport', () => {
  it('sends one message per recipient so no recipient sees another', async () => {
    const b = binding();
    const res = await new CloudflareEmailTransport(b.binding).send(
      message({ to: ['a@example.test', 'b@example.test', 'A@example.test'], cc: ['ops@example.test'] }),
    );
    expect(res).toEqual({ ok: true });
    expect(b.sent.map((m) => m.to)).toEqual(['a@example.test', 'b@example.test']);
    expect(b.sent[0]!.cc).toEqual(['ops@example.test']);
    expect(b.sent[1]!.cc).toBeUndefined();
  });

  it('passes from, replyTo, subject, both bodies and only safe headers', async () => {
    const b = binding();
    await new CloudflareEmailTransport(b.binding).send(
      message({
        replyTo: 'support@example.test',
        headers: { 'List-Unsubscribe': '<https://example.test/u>', Bcc: 'x@example.test', 'X-Bad': 'a\r\nB: c' },
      }),
    );
    expect(b.sent[0]).toEqual({
      to: 'a@example.test',
      from: 'no-reply@mail.example.test',
      replyTo: 'support@example.test',
      subject: 'Reset your password',
      html: '<p>hi</p>',
      text: 'hi',
      headers: { 'List-Unsubscribe': '<https://example.test/u>' },
    });
  });

  it('refuses an empty recipient list or body without calling the binding', async () => {
    const b = binding();
    const t = new CloudflareEmailTransport(b.binding);
    expect(await t.send(message({ to: [' '] }))).toEqual({ ok: false, error: 'no-recipients', retryable: false });
    expect(await t.send(message({ html: undefined, text: undefined }))).toEqual({
      ok: false,
      error: 'empty-body',
      retryable: false,
    });
    expect(b.send).not.toHaveBeenCalled();
  });

  it('reports a non-retryable failure for a sender domain not onboarded', async () => {
    const b = binding(() => codedError('E_SENDER_DOMAIN_NOT_AVAILABLE', 'Domain not available'));
    const res = await new CloudflareEmailTransport(b.binding).send(message());
    expect(res).toEqual({
      ok: false,
      error: 'cloudflare-email-E_SENDER_DOMAIN_NOT_AVAILABLE:Domain not available',
      retryable: false,
    });
  });

  it('marks rate, quota and transient service errors retryable', async () => {
    for (const code of ['E_RATE_LIMIT_EXCEEDED', 'E_DAILY_LIMIT_EXCEEDED', 'E_INTERNAL_SERVER_ERROR']) {
      const res = await new CloudflareEmailTransport(binding(() => codedError(code)).binding).send(message());
      expect(res.ok).toBe(false);
      expect(res.ok === false && res.retryable).toBe(true);
    }
  });

  it('stops at the first failing recipient', async () => {
    const b = binding((m) => (m.to === 'b@example.test' ? codedError('E_RECIPIENT_PLAN_RESTRICTED') : undefined));
    const res = await new CloudflareEmailTransport(b.binding).send(
      message({ to: ['a@example.test', 'b@example.test', 'c@example.test'] }),
    );
    expect(res.ok).toBe(false);
    expect(b.send).toHaveBeenCalledTimes(2);
  });

  it('treats an uncoded throw (bad argument) as non-retryable', async () => {
    const res = await new CloudflareEmailTransport(binding(() => new TypeError('bad')).binding).send(message());
    expect(res).toEqual({ ok: false, error: 'bad', retryable: false });
  });
});

describe('Workers transport selection', () => {
  it('uses the send_email binding when the Worker has one', () => {
    expect(cloudflareRuntimeTransport({ EMAIL: binding().binding })).toBeInstanceOf(CloudflareEmailTransport);
  });

  it('falls back to MailChannels without a usable binding', () => {
    expect(cloudflareRuntimeTransport({})).toBeInstanceOf(MailchannelsTransport);
    expect(cloudflareRuntimeTransport({ EMAIL: 'not-a-binding' })).toBeInstanceOf(MailchannelsTransport);
  });

  it('EmailService.fromEnv reports the cloudflare transport on the Workers runtime', () => {
    const svc = EmailService.fromEnv({ LUMIBASE_RUNTIME: 'cloudflare', EMAIL: binding().binding } as never);
    expect(svc?.transportKind).toBe('cloudflare');
    expect(EmailService.fromEnv({ LUMIBASE_RUNTIME: 'cloudflare' } as never)?.transportKind).toBe('mailchannels');
  });

  it('security notifications go through the binding too', async () => {
    const b = binding();
    const ch = EmailChannelFactory.fromEnv({
      LUMIBASE_RUNTIME: 'cloudflare',
      LUMIBASE_MAIL_FROM: 'security@mail.example.test',
      EMAIL: b.binding,
    } as never);
    expect(ch).not.toBeNull();
    const res = await ch!.send({
      event: 'anomaly_triggered',
      timestamp: '2026-12-13T00:00:00.000Z',
      email: 'admin@example.test',
      ip: '203.0.113.5',
      country: 'US',
      userAgent: 'Mozilla/5.0',
      anomalyScore: 0.85,
      action: 'allowed',
    } satisfies NotificationPayload);
    expect(res.ok).toBe(true);
    expect(b.sent[0]?.from).toBe('security@mail.example.test');
    expect(b.sent[0]?.to).toBe('admin@example.test');
  });
});
