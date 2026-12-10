/**
 * Generic email transport layer.
 *
 * This is the single byte-pushing implementation for the whole CMS. It
 * generalises the two transports that previously lived (security-only) in
 * `apps/cms/src/modules/notifications/email-channel.ts`:
 *
 *   - {@link NodemailerTransport} — self-hosted Node / Docker build. Drives
 *     `nodemailer` against an SMTP URL (`LUMIBASE_SMTP_URL`). Imported lazily
 *     so the Workers bundle never drags node-only types into the build graph.
 *   - {@link MailchannelsTransport} — Cloudflare Workers build. Posts to the
 *     MailChannels HTTP API, the transactional path Cloudflare exposes for
 *     Workers (which has no TCP socket primitive `nodemailer` can drive).
 *
 * Both accept a provider-agnostic {@link EmailMessage} (arbitrary subject,
 * recipients, and HTML/text bodies) and return a {@link DeliveryResult} from
 * the notifications module — expected delivery failures (SMTP 4xx/5xx, network
 * refusal, timeout) round-trip through the result rather than throwing, so the
 * callers stay branch-free for the common case.
 *
 * The security notification channel now composes these transports rather than
 * owning its own copy; its spec-pinned subject/body templates (Req 13.2) stay
 * in `modules/notifications/email-channel.ts`.
 */

import type { DeliveryResult } from '../../modules/notifications/types';

// ── Message contract ───────────────────────────────────────────────────

/**
 * A single outbound email. `html` and `text` are both optional but at least
 * one must be present; the transports fall back to whichever is supplied.
 * Recipients are pre-resolved by the caller (the email module renders +
 * de-duplicates before handing the message over).
 */
export interface EmailMessage {
  readonly from: string;
  readonly to: readonly string[];
  readonly cc?: readonly string[];
  readonly replyTo?: string;
  readonly subject: string;
  readonly html?: string;
  readonly text?: string;
  /**
   * Extra headers (e.g. `List-Unsubscribe` / `List-Unsubscribe-Post` for
   * RFC 8058 one-click). Names are validated by {@link safeHeaders}.
   */
  readonly headers?: Readonly<Record<string, string>>;
  /** Sign with a custom sending domain's DKIM key (epic #672 N06). */
  readonly dkim?: DkimSigningKey;
}

/** A DKIM key the transport signs with; the private key is PKCS#8 PEM. */
export interface DkimSigningKey {
  readonly domainName: string;
  readonly keySelector: string;
  readonly privateKey: string;
}

const HEADER_NAME_RE = /^[A-Za-z0-9-]{1,64}$/;
/** Headers a caller may not set: the transport owns them. */
const RESERVED_HEADERS = new Set(['from', 'to', 'cc', 'bcc', 'subject', 'reply-to', 'dkim-signature', 'content-type', 'mime-version']);

/**
 * Drop malformed or reserved header names and any value carrying a line
 * break, so a header can never inject another header (CWE-93).
 */
export function safeHeaders(headers: Readonly<Record<string, string>> | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!headers) return out;
  for (const [name, value] of Object.entries(headers)) {
    if (!HEADER_NAME_RE.test(name) || RESERVED_HEADERS.has(name.toLowerCase())) continue;
    if (typeof value !== 'string' || /[\r\n]/.test(value)) continue;
    out[name] = value;
  }
  return out;
}

/**
 * Transport abstraction. Mirrors the `NotificationChannelAdapter.send`
 * contract so the security channel can wrap a transport directly.
 */
export interface EmailTransport {
  readonly kind: 'smtp' | 'mailchannels';
  send(message: EmailMessage): Promise<DeliveryResult>;
}

// ── Nodemailer (self-hosted Node / Docker) ─────────────────────────────

type NodemailerTransportHandle = {
  sendMail(opts: {
    from: string;
    to: string;
    cc?: string;
    replyTo?: string;
    subject: string;
    text?: string;
    html?: string;
    headers?: Record<string, string>;
    dkim?: { domainName: string; keySelector: string; privateKey: string };
  }): Promise<unknown>;
};

type NodemailerModule = {
  createTransport(url: string): NodemailerTransportHandle;
};

/**
 * SMTP transport for the Docker / self-hosted Node runtime.
 *
 * The underlying `nodemailer` transport is created lazily on first send so
 * (1) importing this module on a Workers build doesn't crash on a missing
 * `nodemailer` install, and (2) a misconfigured `LUMIBASE_SMTP_URL` fails at
 * first send rather than at boot. Mirrors the seam in the original
 * `NodemailerChannel`.
 */
export class NodemailerTransport implements EmailTransport {
  readonly kind = 'smtp' as const;

  private handle: NodemailerTransportHandle | null = null;
  private handleInit: Promise<NodemailerTransportHandle | null> | null = null;

  constructor(private readonly smtpUrl: string) {}

  async send(message: EmailMessage): Promise<DeliveryResult> {
    const handle = await this.ensureHandle();
    if (!handle) {
      return { ok: false, error: 'nodemailer-unavailable', retryable: false };
    }

    const recipients = dedupeAddresses(message.to);
    if (recipients.length === 0) {
      return { ok: false, error: 'no-recipients', retryable: false };
    }
    const cc = message.cc ? dedupeAddresses(message.cc) : [];
    const headers = safeHeaders(message.headers);
    const hasHeaders = Object.keys(headers).length > 0;

    // SMTP servers commonly reject multi-recipient sends; loop one `to` at a
    // time so a single bad address can't poison the others. `ok: true` only
    // when *every* recipient accepted.
    for (const to of recipients) {
      try {
        await handle.sendMail({
          from: message.from,
          to,
          cc: cc.length > 0 ? cc.join(', ') : undefined,
          replyTo: message.replyTo,
          subject: message.subject,
          text: message.text,
          html: message.html,
          ...(hasHeaders ? { headers } : {}),
          ...(message.dkim
            ? {
                dkim: {
                  domainName: message.dkim.domainName,
                  keySelector: message.dkim.keySelector,
                  privateKey: message.dkim.privateKey,
                },
              }
            : {}),
        });
      } catch (err) {
        return { ok: false, error: errorMessage(err), retryable: true };
      }
    }
    return { ok: true };
  }

  private async ensureHandle(): Promise<NodemailerTransportHandle | null> {
    if (this.handle) return this.handle;
    if (!this.handleInit) {
      this.handleInit = this.loadHandle();
      this.handleInit
        .then((h) => {
          this.handle = h;
        })
        .catch(() => {
          this.handle = null;
        });
    }
    return this.handleInit;
  }

  private async loadHandle(): Promise<NodemailerTransportHandle | null> {
    let mod: NodemailerModule;
    try {
      mod = (await import('nodemailer')) as unknown as NodemailerModule;
    } catch {
      // eslint-disable-next-line no-console
      console.warn('[email/transport] nodemailer module unavailable; SMTP disabled');
      return null;
    }
    try {
      return mod.createTransport(this.smtpUrl);
    } catch (err) {
      // eslint-disable-next-line no-console
      console.warn('[email/transport] nodemailer createTransport failed:', errorMessage(err));
      return null;
    }
  }
}

// ── MailChannels (Cloudflare Workers) ──────────────────────────────────

const MAILCHANNELS_ENDPOINT = 'https://api.mailchannels.net/tx/v1/send';

/**
 * Most personalizations MailChannels accepts in one `/tx/v1/send` request.
 * Larger recipient lists are split across several requests.
 */
export const MAILCHANNELS_MAX_PERSONALIZATIONS = 1000;

/**
 * Email transport for the Cloudflare Workers runtime.
 *
 * Every `to` recipient gets its **own** personalization (B244). MailChannels
 * renders one message per personalization and writes that personalization's
 * `to` list into the `To:` header, so putting all recipients in one
 * personalization would show every address to everyone — a privacy leak on a
 * newsletter / marketing send. This mirrors the SMTP transport, which sends
 * one message per recipient. `cc` is attached to the first personalization
 * only, so a cc'd address receives exactly one copy (it sees that copy's
 * single `To:`, never the whole list). Message-level headers (e.g.
 * `List-Unsubscribe`) apply to every copy; per-recipient headers come from
 * callers sending one message per recipient (the members mailer does).
 *
 * Personalizations are batched {@link MAILCHANNELS_MAX_PERSONALIZATIONS} per
 * request; `ok: true` only when every batch was accepted, and the first
 * failing batch stops the send. A 4xx is treated as non-retryable
 * (auth/policy) and 5xx / network / timeout as retryable. A 10s
 * `AbortController` per request keeps a stuck connection from eating the
 * whole Worker request budget.
 */
export class MailchannelsTransport implements EmailTransport {
  readonly kind = 'mailchannels' as const;

  constructor(
    private readonly fetchFn: typeof fetch = fetch,
    private readonly timeoutMs = 10_000,
  ) {}

  async send(message: EmailMessage): Promise<DeliveryResult> {
    const recipients = dedupeAddresses(message.to);
    if (recipients.length === 0) {
      return { ok: false, error: 'no-recipients', retryable: false };
    }
    const cc = message.cc ? dedupeAddresses(message.cc) : [];

    const content: Array<{ type: string; value: string }> = [];
    // MailChannels requires text/plain to precede text/html when both present.
    if (message.text) content.push({ type: 'text/plain', value: message.text });
    if (message.html) content.push({ type: 'text/html', value: message.html });
    if (content.length === 0) {
      return { ok: false, error: 'empty-body', retryable: false };
    }

    const dkim = message.dkim
      ? {
          // MailChannels signs per personalization with the caller's key.
          dkim_domain: message.dkim.domainName,
          dkim_selector: message.dkim.keySelector,
          dkim_private_key: pemToBase64Der(message.dkim.privateKey),
        }
      : {};
    const personalizations = recipients.map((email, i) => ({
      to: [{ email }],
      ...(i === 0 && cc.length > 0 ? { cc: cc.map((addr) => ({ email: addr })) } : {}),
      ...dkim,
    }));
    const headers = safeHeaders(message.headers);
    const shared = {
      ...(Object.keys(headers).length > 0 ? { headers } : {}),
      from: { email: message.from },
      ...(message.replyTo ? { reply_to: { email: message.replyTo } } : {}),
      subject: message.subject,
      content,
    };

    for (let i = 0; i < personalizations.length; i += MAILCHANNELS_MAX_PERSONALIZATIONS) {
      const batch = personalizations.slice(i, i + MAILCHANNELS_MAX_PERSONALIZATIONS);
      const result = await this.post(JSON.stringify({ personalizations: batch, ...shared }));
      if (!result.ok) return result;
    }
    return { ok: true };
  }

  private async post(body: string): Promise<DeliveryResult> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const res = await this.fetchFn(MAILCHANNELS_ENDPOINT, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body,
        signal: controller.signal,
      });
      if (res.status >= 200 && res.status < 300) {
        return { ok: true };
      }
      const retryable = res.status >= 500 && res.status < 600;
      const errText = await safeReadShortText(res);
      return {
        ok: false,
        error: `mailchannels-${res.status}${errText ? `:${errText}` : ''}`,
        retryable,
      };
    } catch (err) {
      const aborted = err instanceof Error && err.name === 'AbortError';
      return {
        ok: false,
        error: aborted ? 'mailchannels-timeout' : errorMessage(err),
        retryable: true,
      };
    } finally {
      clearTimeout(timer);
    }
  }
}

// ── Helpers ─────────────────────────────────────────────────────────────

/** MailChannels wants the private key as bare base64 DER, not PEM. */
export function pemToBase64Der(pem: string): string {
  return pem.replace(/-----(BEGIN|END) [A-Z ]+-----/g, '').replace(/\s+/g, '');
}

/**
 * Trim, drop blanks, de-duplicate (case-insensitive) while preserving the
 * caller's original casing for the `To:` header.
 */
export function dedupeAddresses(addrs: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const addr of addrs) {
    const trimmed = addr.trim();
    if (trimmed.length === 0) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
  }
  return out;
}

function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message.slice(0, 256);
  if (typeof err === 'string') return err.slice(0, 256);
  return 'unknown-error';
}

async function safeReadShortText(res: Response): Promise<string> {
  try {
    const text = await res.text();
    return text.slice(0, 1024);
  } catch {
    return '';
  }
}
