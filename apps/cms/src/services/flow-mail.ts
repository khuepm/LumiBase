/**
 * The `mail` flow node (E06, B243). A run's data can name the recipients and
 * fill the text, and a webhook or a public form can supply that data, so the
 * node is built as if every value were hostile:
 *
 *  - off (release flag `flows.mail`) or in a Content Environment it is inert:
 *    it says so and the run goes on, as it did while the node was a stub;
 *  - recipients are users of this site or on the site's allow-list, all or none;
 *  - run data is only ever inserted escaped, and is never read as a template;
 *  - a ledger row per (run, node) is claimed BEFORE sending: at most one send;
 *  - recipients are counted per site and per flow; without a counter, no mail;
 *  - no address, subject or provider message reaches the run, the ledger, the
 *    audit log or an error text. Counts and fixed codes only.
 */
import { resolveFlowDataPath } from '@lumibase/contracts/schemas';
import { formatSafeError } from '@lumibase/contracts/utils';
import { emailLayouts, emailTemplates, flowMailSends, userSites, users, type Database } from '@lumibase/database';
import type { CacheProvider, RuntimeContext } from '@lumibase/runtime';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import { AuditLogger } from '../modules/audit/logger';
import { SuppressionService } from '../modules/email/suppression';
import { normalizeEmail } from '../modules/login-guard/email-normalize';
import { resolveStoredSiteFlags } from '../modules/release-flags/gate';
import { loadSiteReleaseValues } from '../modules/release-flags/service';
import { backgroundUsageSource, runWithUsageScope } from '../platform/usage';
import type { EmailService, OutboundEmail } from './email/email-service';
import { escapeHtml, PLACEHOLDER_RE, renderTemplate, TemplateTooLargeError, TRIPLE_RE, type TemplateVars } from './email/render';
import { environmentNotificationsAllowed } from './environments/isolation';
import { FLOWS_MAIL_FLAG, isPlainEmail, readFlowMailPolicy, type FlowMailPolicy } from './flow-mail-policy';
import type { FlowNode, FlowRunContext } from './flow-service';
import { DAY_MS, HOUR_MS, takeQuotaCounters } from './quota-ledger';

export class FlowMailError extends Error {
  constructor(
    readonly code: string,
    detail: string,
  ) {
    super(`${code}: ${detail}`);
    this.name = 'FlowMailError';
  }
}

/** A node that did not send and did not fail. `queued` is what the stub returned, now true. */
const notSent = (code: string) => ({ sent: false, queued: false, skipped: true, code });

const BODY_MAX = 200_000;
/**
 * A body may repeat a placeholder as often as it likes, so the rendered size is
 * `placeholders × value length`: 40,000 of them over a 200,000-character value
 * is more than one string can hold, and the work is redone on every run. These
 * three bound it, each with an error that names what to change.
 */
/** Longest value one variable may hold, typed in the node or read from the run. */
export const FLOW_MAIL_VARIABLE_MAX = 10_000;
/** Most placeholders in the subject, the bodies and the layout together. */
export const FLOW_MAIL_PLACEHOLDERS_MAX = 1_000;
/**
 * Largest message: subject, HTML and text together, in UTF-8 bytes. The budget
 * counts recipients, so without this one a site could spend it on mails of any
 * size.
 */
export const FLOW_MAIL_MESSAGE_MAX_BYTES = 512 * 1024;
const VARIABLE_NAME = /^[\w.]{1,64}$/;

/** `.strict()`: no `cc`, `bcc`, `from`, `replyTo` or header can come from a graph. */
const optionsSchema = z
  .object({
    to: z.union([z.string(), z.array(z.string()).min(1)]),
    templateKey: z.string().min(1).max(64).optional(),
    subject: z.string().max(500).optional(),
    text: z.string().max(BODY_MAX).optional(),
    html: z.string().max(BODY_MAX).optional(),
    variables: z
      .record(
        z.string().regex(VARIABLE_NAME).refine((name) => name !== 'content', 'reserved'),
        z.union([z.string().max(FLOW_MAIL_VARIABLE_MAX), z.number(), z.boolean(), z.null(), z.object({ path: z.string().max(500) }).strict()]),
      )
      .refine((vars) => Object.keys(vars).length <= 100, 'at most 100')
      .optional(),
  })
  .strict();
type MailOptions = z.output<typeof optionsSchema>;

const filled = (value: unknown): value is string => typeof value === 'string' && value !== '';

function readOptions(raw: Record<string, unknown>): MailOptions {
  const inline = filled(raw['text']) || filled(raw['html']);
  if (!filled(raw['templateKey']) && !inline) {
    throw new FlowMailError('FLOW_MAIL_BODY_REQUIRED', 'set templateKey, or subject with text or html.');
  }
  const parsed = optionsSchema.safeParse(raw);
  if (!parsed.success) {
    const fields = [...new Set(parsed.error.issues.flatMap((i) => i.path.slice(0, 1).map(String)))];
    throw new FlowMailError('FLOW_MAIL_OPTIONS_INVALID', `check ${fields.join(', ') || 'the option names'}.`);
  }
  const options = parsed.data;
  if (filled(options.templateKey) && (inline || filled(options.subject))) {
    throw new FlowMailError('FLOW_MAIL_OPTIONS_INVALID', 'use templateKey, or subject with text or html, not both.');
  }
  if (!filled(options.templateKey) && !filled(options.subject)) {
    throw new FlowMailError('FLOW_MAIL_OPTIONS_INVALID', 'an inline mail needs a subject.');
  }
  return options;
}

// ── Recipients ──────────────────────────────────────────────────────────────

const REFERENCE = /^\{\{\s*([\w.-]+)\s*\}\}$/;

/** Every address `to` names, as given. A reference must be the WHOLE entry, so data cannot be glued into an address. */
function resolveTo(to: string | string[], data: { input: unknown; steps: unknown }): unknown[] {
  return (Array.isArray(to) ? to : [to]).flatMap((entry): unknown[] => {
    const path = REFERENCE.exec(entry)?.[1];
    if (path !== undefined) {
      const value = resolveFlowDataPath(data, path);
      return Array.isArray(value) ? value : [value];
    }
    if (entry.includes('{{')) {
      throw new FlowMailError('FLOW_MAIL_OPTIONS_INVALID', 'a reference in `to` must be the whole entry.');
    }
    return [entry];
  });
}

async function allowedRecipients(db: Database, siteId: string, policy: FlowMailPolicy, given: unknown[]): Promise<string[]> {
  if (given.length > policy.maxRecipientsPerSend) {
    throw new FlowMailError('FLOW_MAIL_TOO_MANY_RECIPIENTS', `${given.length} recipients, at most ${policy.maxRecipientsPerSend}.`);
  }
  // Checked before trimming: a line break around an address is not repaired.
  const invalid = given.filter((value) => typeof value !== 'string' || !isPlainEmail(value)).length;
  if (invalid > 0 || given.length === 0) {
    throw new FlowMailError('FLOW_MAIL_RECIPIENT_INVALID', `${invalid} of ${given.length} recipients are not a single plain address.`);
  }
  const addresses = [...new Set((given as string[]).map((value) => normalizeEmail(value)))];

  const listed = new Set(policy.allowedRecipients);
  const unlisted = addresses.filter((a) => !listed.has(a) && !listed.has(a.slice(a.lastIndexOf('@'))));
  if (unlisted.length > 0) {
    // Public sign-up adds an `invited` membership before the address is proven,
    // so a membership alone would let anyone allow any address.
    const address = sql<string>`lower(trim(${users.email}))`;
    const members = await db
      .select({ address })
      .from(userSites)
      .innerJoin(users, eq(users.id, userSites.userId))
      .where(
        and(eq(userSites.siteId, siteId), eq(users.status, 'active'), eq(users.isAnonymous, false), inArray(address, unlisted)),
      );
    const own = new Set(members.map((m) => m.address));
    const refused = unlisted.filter((a) => !own.has(a)).length;
    if (refused > 0) {
      throw new FlowMailError(
        'FLOW_MAIL_RECIPIENT_NOT_ALLOWED',
        `${refused} of ${addresses.length} recipients are neither active users of this site nor in flowsMail.allowedRecipients. Nothing was sent.`,
      );
    }
  }
  return addresses;
}

// ── Content ─────────────────────────────────────────────────────────────────

interface MailSource {
  subject: string;
  html: string;
  text: string | null;
  layout: string | null;
}

async function loadSource(db: Database, siteId: string, options: MailOptions): Promise<MailSource> {
  if (!options.templateKey) {
    const html = filled(options.html) ? options.html : escapeHtml(options.text!).replace(/\r?\n/g, '<br>\n');
    return { subject: options.subject!, html, text: filled(options.text) ? options.text : null, layout: null };
  }
  const [template] = await db
    .select()
    .from(emailTemplates)
    .where(and(eq(emailTemplates.siteId, siteId), eq(emailTemplates.key, options.templateKey)))
    .limit(1);
  if (!template) throw new FlowMailError('FLOW_MAIL_TEMPLATE_NOT_FOUND', 'this site has no such email template.');
  if (!template.enabled) throw new FlowMailError('FLOW_MAIL_TEMPLATE_DISABLED', 'the email template is disabled.');
  const [layout] = template.layoutId
    ? await db
        .select({ html: emailLayouts.html })
        .from(emailLayouts)
        .where(and(eq(emailLayouts.siteId, siteId), eq(emailLayouts.id, template.layoutId)))
        .limit(1)
    : [];
  return { subject: template.subject, html: template.bodyHtml, text: template.bodyText, layout: layout?.html ?? null };
}

// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f\u2028\u2029]+/g;

function render(source: MailSource, options: MailOptions, data: { input: unknown; steps: unknown }): Pick<OutboundEmail, 'subject' | 'html' | 'text'> {
  // No prototype: the engine looks names up with `in`, so `{{constructor}}` would resolve on a plain object.
  const vars = Object.create(null) as TemplateVars;
  const fromData = new Set<string>();
  for (const [name, value] of Object.entries(options.variables ?? {})) {
    if (value === null || typeof value !== 'object') {
      vars[name] = value;
      continue;
    }
    fromData.add(name);
    const found = resolveFlowDataPath(data, value.path);
    if (typeof found === 'string' && found.length > FLOW_MAIL_VARIABLE_MAX) {
      throw new FlowMailError(
        'FLOW_MAIL_VARIABLE_TOO_LONG',
        `"${name}" holds ${found.length} characters of run data, at most ${FLOW_MAIL_VARIABLE_MAX}. Shorten it in an earlier step.`,
      );
    }
    if (typeof found === 'string' || typeof found === 'number' || typeof found === 'boolean') vars[name] = found;
  }
  const tooLarge = () =>
    new FlowMailError(
      'FLOW_MAIL_TOO_LARGE',
      `the mail would be larger than ${FLOW_MAIL_MESSAGE_MAX_BYTES} bytes. Use the variables less often, or shorten the template.`,
    );
  let placeholders = 0;
  let sourceChars = 0;
  for (const part of [source.subject, source.html, source.text, source.layout]) {
    // A template larger than a whole message cannot render into one; it is not scanned.
    if ((sourceChars += part?.length ?? 0) > FLOW_MAIL_MESSAGE_MAX_BYTES) throw tooLarge();
    placeholders += part?.match(PLACEHOLDER_RE)?.length ?? 0;
    if (placeholders > FLOW_MAIL_PLACEHOLDERS_MAX) {
      throw new FlowMailError(
        'FLOW_MAIL_TOO_MANY_PLACEHOLDERS',
        `the subject, body and layout use more than ${FLOW_MAIL_PLACEHOLDERS_MAX} placeholders.`,
      );
    }
    for (const [, name] of (part ?? '').matchAll(TRIPLE_RE)) {
      if (fromData.has(name!)) {
        throw new FlowMailError('FLOW_MAIL_RAW_VARIABLE_REFUSED', `"${name}" holds run data; write {{${name}}}, not {{{${name}}}}.`);
      }
    }
  }
  let rendered;
  try {
    rendered = renderTemplate(
      { subject: source.subject, bodyHtml: source.html, bodyText: source.text },
      source.layout === null ? null : { html: source.layout },
      vars,
      // A character is at least one byte, so nothing over this can pass the byte check below.
      { maxChars: FLOW_MAIL_MESSAGE_MAX_BYTES },
    );
  } catch (err) {
    if (err instanceof TemplateTooLargeError) throw tooLarge();
    throw err;
  }
  const subject = rendered.subject.replace(CONTROL, ' ').slice(0, 255);
  const { html, text } = rendered;
  const bytes = new TextEncoder();
  if (bytes.encode(subject).length + bytes.encode(html).length + bytes.encode(text).length > FLOW_MAIL_MESSAGE_MAX_BYTES) throw tooLarge();
  return { subject, html, text };
}

// ── The node ────────────────────────────────────────────────────────────────

/** Whether this site's flows may send. An unreadable flag reads as off: no mail. */
export async function isFlowMailEnabled(db: Database, cache: CacheProvider | undefined, siteId: string): Promise<boolean> {
  try {
    const values = await loadSiteReleaseValues(db, cache, siteId);
    const states = await resolveStoredSiteFlags(db, { [FLOWS_MAIL_FLAG]: values[FLOWS_MAIL_FLAG] === true });
    return states.get(FLOWS_MAIL_FLAG)?.enabled === true;
  } catch {
    return false;
  }
}

/** The counters a send takes: recipients per site per UTC day, and per flow per hour. */
function budgetCounters(siteId: string, flowId: string, count: number, policy: FlowMailPolicy, now: number) {
  const exceeded = () => new FlowMailError('FLOW_MAIL_BUDGET_EXCEEDED', 'the recipient limit of this flow or site is used up.');
  return [
    { key: `fm:${siteId}:d:${Math.floor(now / DAY_MS)}`, by: count, limit: policy.recipientsPerDay, ttlSeconds: 2 * 86_400, exceeded },
    {
      key: `fm:${siteId}:f:${encodeURIComponent(flowId)}:h:${Math.floor(now / HOUR_MS)}`,
      by: count, limit: policy.perFlowRecipientsPerHour, ttlSeconds: 7_200, exceeded,
    },
  ];
}

async function sha256Hex(text: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
  return [...digest].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export async function runFlowMailNode(ctx: FlowRunContext, rawOptions: Record<string, unknown>, node: FlowNode) {
  const db = ctx.env['db'] as Database | undefined;
  const siteId = ctx.env['siteId'] as string | undefined;
  const cache = ctx.env['cache'] as CacheProvider | undefined;
  if (!db || !siteId || !(await isFlowMailEnabled(db, cache, siteId))) return notSent('FLOW_MAIL_DISABLED');
  if (!(await environmentNotificationsAllowed(db, siteId))) return notSent('FLOW_MAIL_ENVIRONMENT');

  const flowId = ctx.env['flowId'] as string | undefined;
  const runId = ctx.env['runId'] as string | undefined;
  let recipients = 0;
  let suppressed = 0;
  const audit = (event: 'flow_mail_sent' | 'flow_mail_refused' | 'flow_mail_failed', extra: Record<string, unknown>) =>
    new AuditLogger({ db, siteId }).write({
      event,
      actorEmail: null,
      metadata: {
        flowId: flowId ?? null, runId: runId ?? null, nodeId: node.id, recipients, suppressed,
        templateKey: filled(rawOptions['templateKey']) ? rawOptions['templateKey'].slice(0, 64) : null,
        ...extra,
      },
    });

  try {
    const options = readOptions(rawOptions);
    const email = ctx.env['email'] as EmailService | null | undefined;
    if (!runId || !flowId || !email) {
      throw new FlowMailError('FLOW_MAIL_NOT_CONFIGURED', 'email is not configured for this run.');
    }
    const data = { input: ctx.input, steps: ctx.steps };
    const policy = await readFlowMailPolicy(db, siteId, ctx.env['processEnv'] as Record<string, unknown> | undefined);
    const allowed = await allowedRecipients(db, siteId, policy, resolveTo(options.to, data));
    const to = await new SuppressionService({ db }).filter({ siteId, emails: allowed });
    recipients = to.length;
    suppressed = allowed.length - to.length;
    if (to.length === 0) {
      await audit('flow_mail_refused', { code: 'FLOW_MAIL_ALL_SUPPRESSED' });
      return notSent('FLOW_MAIL_ALL_SUPPRESSED');
    }
    const content = render(await loadSource(db, siteId, options), options, data);

    // Everything above is free of effects, so a misconfigured node leaves no row.
    const [claim] = await db
      .insert(flowMailSends)
      .values({
        siteId, flowId, runId, nodeId: node.id, recipientCount: to.length,
        recipientsHash: await sha256Hex([...to].sort().join('\n')), templateKey: options.templateKey ?? null,
      })
      .onConflictDoNothing({ target: [flowMailSends.siteId, flowMailSends.runId, flowMailSends.nodeId] })
      .returning({ id: flowMailSends.id });
    if (!claim) return { sent: false, queued: false, duplicate: true, code: 'FLOW_MAIL_DUPLICATE' };
    // Best effort: a row left `sending` still blocks a second send, and the
    // node must report what happened to the mail, not to the bookkeeping.
    const settle = async (status: 'sent' | 'failed' | 'refused', error: string | null = null) => {
      try {
        await db
          .update(flowMailSends)
          .set({ status, error, finishedAt: new Date() })
          .where(and(eq(flowMailSends.id, claim.id), eq(flowMailSends.siteId, siteId)));
      } catch (err) {
        console.error('[flow-mail] ledger update failed', { siteId, runId, nodeId: node.id, err: formatSafeError(err) });
      }
    };

    const unavailable = () => new FlowMailError('FLOW_MAIL_QUOTA_UNAVAILABLE', 'recipients cannot be counted right now. Nothing was sent.');
    try {
      if (!cache) throw unavailable();
      await takeQuotaCounters(cache, budgetCounters(siteId, flowId, to.length, policy, Date.now()), unavailable, 'flow-mail');
    } catch (err) {
      await settle('refused', err instanceof FlowMailError ? err.code : null);
      throw err;
    }

    // The provider's message can hold addresses: only its kind and class are kept.
    const outcome = await runWithUsageScope(
      backgroundUsageSource({ runtime: { cache } as RuntimeContext, db, siteId }),
      () => email.send({ to, ...content }),
    ).catch(() => ({ ok: false as const, retryable: false }));
    if (!outcome.ok) {
      // No refund: SMTP sends one by one, so some recipients may have been reached.
      const detail = { transport: email.transportKind, retryable: outcome.retryable };
      await settle('failed', `FLOW_MAIL_DELIVERY_FAILED ${JSON.stringify(detail)}`);
      await audit('flow_mail_failed', { code: 'FLOW_MAIL_DELIVERY_FAILED', ...detail });
      throw new FlowMailError('FLOW_MAIL_DELIVERY_FAILED', 'the mail provider did not accept the mail. It is not sent again.');
    }
    await settle('sent');
    await audit('flow_mail_sent', {});
    return { sent: true, queued: true, recipients, suppressed };
  } catch (cause) {
    let err = cause;
    if (!(err instanceof FlowMailError)) {
      // A database error quotes its parameters, addresses included.
      console.error('[flow-mail] node failed', { siteId, flowId, runId, nodeId: node.id, err: cause instanceof Error ? cause.name : 'unknown' });
      err = new FlowMailError('FLOW_MAIL_UNAVAILABLE', 'the mail could not be prepared. Nothing was sent.');
    }
    const { code } = err as FlowMailError;
    if (code !== 'FLOW_MAIL_DELIVERY_FAILED') await audit('flow_mail_refused', { code });
    throw err;
  }
}
