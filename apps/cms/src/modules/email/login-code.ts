/**
 * Sign-in code and sign-in link emails for the frontend realm (#145).
 *
 * Same delivery path as the site-delivered password reset
 * ({@link import('./password-reset').sendPasswordResetEmail}): the site's own
 * template when one is enabled (`login_code`, `login_link`), otherwise a
 * built-in message, sent through the EmailService. Never throws.
 *
 * The site's template is edited by that site's admin, who can make it send
 * `{{code}}` or `{{link}}` anywhere (an `<img src>`). Passwordless sign-in is
 * therefore only offered to accounts of this site alone
 * (`passwordlessEligibility` in `routes/frontend-otp.ts`); the second-factor
 * code of an account that reaches beyond the site is sent with `builtInOnly`.
 */
import type { Database } from '@lumibase/database';
import { sites } from '@lumibase/database';
import { eq } from 'drizzle-orm';
import type { AppEnv } from '../../env';
import { EmailService } from '../../services/email/email-service';
import { EmailModuleService } from './service';

export interface LoginEmailResult {
  attempted: boolean;
  ok: boolean;
  reason?: string;
}

async function siteTitleOf(db: Database, siteId: string): Promise<string> {
  try {
    const [site] = await db
      .select({ displayTitle: sites.displayTitle, name: sites.name })
      .from(sites)
      .where(eq(sites.id, siteId))
      .limit(1);
    return site?.displayTitle ?? site?.name ?? 'LumiBase';
  } catch {
    return 'LumiBase';
  }
}

async function send(opts: {
  db: Database;
  siteId: string;
  env: AppEnv['Bindings'];
  email: string;
  templateKey: string;
  variables: Record<string, string>;
  inline: { subject: string; html: string; text: string };
  /** Never the site's template: the built-in message only. */
  builtInOnly?: boolean;
}): Promise<LoginEmailResult> {
  const emailService = EmailService.fromEnv(opts.env);
  if (!emailService) return { attempted: false, ok: false, reason: 'email-not-configured' };
  try {
    const service = new EmailModuleService({ db: opts.db, siteId: opts.siteId, emailService });
    const templates = await service.listTemplates();
    const hasTemplate = !opts.builtInOnly && templates.some((t) => t.key === opts.templateKey && t.enabled);
    const { result } = hasTemplate
      ? await service.send({ to: [opts.email], templateKey: opts.templateKey, variables: opts.variables })
      : await service.send({ to: [opts.email], inline: opts.inline, variables: opts.variables });
    return { attempted: true, ok: result.ok, reason: result.ok ? undefined : result.error };
  } catch (err) {
    return { attempted: true, ok: false, reason: err instanceof Error ? err.message.slice(0, 200) : 'unknown-error' };
  }
}

/** A six-digit code: the second factor of a sign-in, or a passwordless sign-in. */
export async function sendLoginCodeEmail(opts: {
  db: Database;
  siteId: string;
  env: AppEnv['Bindings'];
  email: string;
  code: string;
  /** Account that reaches beyond the site: the built-in message, never the site's template. */
  builtInOnly?: boolean;
}): Promise<LoginEmailResult> {
  const siteName = await siteTitleOf(opts.db, opts.siteId);
  const notice = "It expires in 10 minutes. If you didn't try to sign in, you can ignore this email.";
  return send({
    ...opts,
    templateKey: 'login_code',
    variables: { email: opts.email, siteName, code: opts.code },
    inline: {
      subject: `Your sign-in code for ${siteName}`,
      html: `<p>Your sign-in code for <strong>${escape(siteName)}</strong> is:</p><p style="font-size:24px;letter-spacing:4px"><strong>${escape(opts.code)}</strong></p><p>${notice}</p>`,
      text: `Your sign-in code for ${siteName} is: ${opts.code}\n${notice}`,
    },
  });
}

/** A one-time sign-in link to the site's own frontend. */
export async function sendLoginLinkEmail(opts: {
  db: Database;
  siteId: string;
  env: AppEnv['Bindings'];
  email: string;
  link: string;
}): Promise<LoginEmailResult> {
  const siteName = await siteTitleOf(opts.db, opts.siteId);
  const notice = "This link works once and expires in 15 minutes. If you didn't ask for it, you can ignore this email.";
  return send({
    ...opts,
    templateKey: 'login_link',
    variables: { email: opts.email, siteName, link: opts.link },
    inline: {
      subject: `Your sign-in link for ${siteName}`,
      html: `<p><a href="${escape(opts.link)}">Sign in to ${escape(siteName)}</a></p><p>${notice}</p>`,
      text: `Sign in to ${siteName}: ${opts.link}\n${notice}`,
    },
  });
}

function escape(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}
