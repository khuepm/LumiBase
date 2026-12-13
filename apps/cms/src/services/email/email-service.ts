/**
 * EmailService — the reusable, CMS-wide "send any email" service.
 *
 * Sits on top of the generic {@link EmailTransport} layer in `transport.ts`
 * and resolves the right transport for the runtime, mirroring the decision
 * tree the security-only `EmailChannelFactory.fromEnv` used before:
 *
 *   1. `LUMIBASE_RUNTIME === 'cloudflare'` → the Cloudflare Email Sending
 *      `send_email` binding (`EMAIL`) when bound, else MailChannels HTTP.
 *   2. otherwise → SMTP via `LUMIBASE_SMTP_URL` (nodemailer); `null` if unset.
 *
 * `fromEnv` returns `null` in degraded mode (no transport available on this
 * runtime/config) so callers can detect "email not configured" without
 * try/catch. The email module surfaces that as a capability flag in the UI,
 * and the invite/notification flows degrade silently + audit-log.
 *
 * The default `from` falls back to a fixed mailbox so a misconfigured deploy
 * still has a valid envelope sender; operators override with
 * `LUMIBASE_MAIL_FROM`.
 */

import type { AppEnv } from '../../env';
import { USAGE_KINDS } from '@lumibase/contracts/platform';
import { recordUsage } from '../../platform/usage';
import type { DeliveryResult } from '../../modules/notifications/types';
import {
  cloudflareRuntimeTransport,
  NodemailerTransport,
  type DkimSigningKey,
  type EmailMessage,
  type EmailTransport,
} from './transport';

const DEFAULT_FROM_FALLBACK = 'no-reply@lumibase.local';

/**
 * A message handed to {@link EmailService.send}. `from` and `replyTo` are
 * optional — the service fills them from env defaults when omitted, so the
 * common caller only needs `{ to, subject, html|text }`.
 */
export interface OutboundEmail {
  readonly to: readonly string[];
  readonly cc?: readonly string[];
  readonly from?: string;
  readonly replyTo?: string;
  readonly subject: string;
  readonly html?: string;
  readonly text?: string;
  /** Extra headers, e.g. RFC 8058 `List-Unsubscribe` + `List-Unsubscribe-Post`. */
  readonly headers?: Readonly<Record<string, string>>;
  /** DKIM key of a verified custom sending domain. */
  readonly dkim?: DkimSigningKey;
}

export class EmailService {
  constructor(
    private readonly transport: EmailTransport,
    private readonly defaults: { from: string; replyTo?: string },
  ) {}

  /** Which transport backs this service (for capability reporting). */
  get transportKind(): EmailTransport['kind'] {
    return this.transport.kind;
  }

  /** Default envelope sender (for capability reporting / UI display). */
  get defaultFrom(): string {
    return this.defaults.from;
  }

  async send(email: OutboundEmail): Promise<DeliveryResult> {
    const message: EmailMessage = {
      from: email.from ?? this.defaults.from,
      to: email.to,
      cc: email.cc,
      replyTo: email.replyTo ?? this.defaults.replyTo,
      subject: email.subject,
      html: email.html,
      text: email.text,
      ...(email.headers ? { headers: email.headers } : {}),
      ...(email.dkim ? { dkim: email.dkim } : {}),
    };
    const result = await this.transport.send(message);
    if (result.ok) {
      // Usage emitter seam: recipients accepted by the transport. A no-op
      // unless an emitter is registered; attributed to the current site.
      recordUsage({
        kind: USAGE_KINDS.emailSent,
        quantity: email.to.length + (email.cc?.length ?? 0),
        unit: 'count',
        attributes: { transport: this.transport.kind },
      });
    }
    return result;
  }

  /**
   * Build a service from the Hono `Bindings`. Returns `null` when email
   * cannot be sent on this runtime (degraded mode). An explicit
   * `LUMIBASE_MAIL_ENABLED='false'` forces the disabled state regardless of
   * other config — an operator kill switch.
   */
  static fromEnv(env: AppEnv['Bindings']): EmailService | null {
    if (readStringEnv(env, 'LUMIBASE_MAIL_ENABLED') === 'false') {
      return null;
    }

    const from = readStringEnv(env, 'LUMIBASE_MAIL_FROM') ?? DEFAULT_FROM_FALLBACK;
    const replyTo = readStringEnv(env, 'LUMIBASE_MAIL_REPLY_TO');
    const runtime = readStringEnv(env, 'LUMIBASE_RUNTIME') ?? 'docker';

    if (runtime === 'cloudflare') {
      return new EmailService(cloudflareRuntimeTransport(env), { from, replyTo });
    }

    const smtpUrl = readStringEnv(env, 'LUMIBASE_SMTP_URL');
    if (!smtpUrl) {
      return null; // degraded mode — no SMTP configured.
    }
    return new EmailService(new NodemailerTransport(smtpUrl), { from, replyTo });
  }
}

function readStringEnv(env: AppEnv['Bindings'], key: string): string | undefined {
  const v = (env as unknown as Record<string, unknown>)[key];
  return typeof v === 'string' && v.length > 0 ? v : undefined;
}
