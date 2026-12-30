/**
 * Password-reset email helper.
 *
 * Best-effort sibling of {@link import('./verify-email').sendVerificationEmail}:
 * renders the site's `password_reset` template if one exists, otherwise a
 * built-in fallback, then sends via the EmailService. Never throws. The
 * reset link points at the site frontend, which reads `?token=` and POSTs
 * it (with the new password) to `/api/v1/auth/reset-password`.
 *
 * The site URL and the template both belong to the site's admin, and the
 * template receives the raw token. {@link sendPasswordResetEmail} is therefore
 * only for an account that reaches nothing beyond that site; every other
 * account gets {@link sendInstancePasswordResetEmail}.
 */

import type { Database } from '@lumibase/database';
import { sites } from '@lumibase/database';
import { eq } from 'drizzle-orm';
import type { AppEnv } from '../../env';
import { hostedAuthLink } from '../../services/auth/hosted-pages-url';
import { EmailService } from '../../services/email/email-service';
import { normalizeOrigin } from '../mfa/webauthn-config';
import { EmailModuleService } from './service';

const DEFAULT_TEMPLATE_KEY = 'password_reset';

export interface PasswordResetEmailResult {
  attempted: boolean;
  ok: boolean;
  reason?: string;
}

export async function sendPasswordResetEmail(opts: {
  db: Database;
  /** The default database, where `site_domains` lives (control plane). Defaults to `db`. */
  domainsDb?: Database;
  siteId: string;
  env: AppEnv['Bindings'];
  email: string;
  /** Raw reset token to embed in the link. */
  token: string;
}): Promise<PasswordResetEmailResult> {
  const emailService = EmailService.fromEnv(opts.env);
  if (!emailService) {
    return { attempted: false, ok: false, reason: 'email-not-configured' };
  }

  let siteUrl = '';
  let siteTitle = 'LumiBase';
  try {
    const [site] = await opts.db
      .select({ siteUrl: sites.siteUrl, displayTitle: sites.displayTitle })
      .from(sites)
      .where(eq(sites.id, opts.siteId))
      .limit(1);
    siteUrl = site?.siteUrl ?? '';
    siteTitle = site?.displayTitle ?? siteTitle;
  } catch {
    // Best-effort; fall through with defaults.
  }

  // A site that turned on the hosted pages (`auth.hostedPages`, e.g. a desktop
  // app with no web frontend) links to them; otherwise the site's own frontend.
  const hosted = await hostedAuthLink({ db: opts.db, domainsDb: opts.domainsDb, siteId: opts.siteId, env: opts.env, page: 'reset-password', token: opts.token })
    .catch(() => null);
  const resetUrl = hosted
    ?? (siteUrl ? `${siteUrl}/reset-password?token=${encodeURIComponent(opts.token)}` : '');

  const service = new EmailModuleService({ db: opts.db, siteId: opts.siteId, emailService });
  const vars = {
    email: opts.email,
    siteName: siteTitle,
    siteUrl,
    resetUrl,
    token: opts.token,
  };

  try {
    const templates = await service.listTemplates();
    const hasTemplate = templates.some((t) => t.key === DEFAULT_TEMPLATE_KEY && t.enabled);

    const { result } = hasTemplate
      ? await service.send({ to: [opts.email], templateKey: DEFAULT_TEMPLATE_KEY, variables: vars })
      : await service.send({
          to: [opts.email],
          inline: {
            subject: `Reset your password for ${siteTitle}`,
            html: `<p>We received a request to reset your <strong>${escape(siteTitle)}</strong> password.</p>${
              resetUrl
                ? `<p><a href="${escape(resetUrl)}">Reset your password</a></p>`
                : '<p>Use the reset token provided to set a new password.</p>'
            }<p>This link expires in 1 hour. If you didn't request this, you can safely ignore this email.</p>`,
            text: `We received a request to reset your ${siteTitle} password.${
              resetUrl ? `\nReset your password: ${resetUrl}` : ''
            }\nThis link expires in 1 hour. If you didn't request this, you can ignore this email.`,
          },
          variables: vars,
        });

    return { attempted: true, ok: result.ok, reason: result.ok ? undefined : result.error };
  } catch (err) {
    return {
      attempted: true,
      ok: false,
      reason: err instanceof Error ? err.message.slice(0, 200) : 'unknown-error',
    };
  }
}

/**
 * Where an instance-delivered reset link points: the Studio `/reset-password`
 * page on `LUMIBASE_STUDIO_URL` (falling back to `LUMIBASE_PUBLIC_URL`, for
 * deployments that serve Studio and the API from one origin), or `null` when
 * neither is configured. Deliberately not derived from the request: `Host` and
 * `Origin` are chosen by whoever calls the public endpoint, and an allowed CORS
 * origin can be a site's.
 */
export function instanceResetUrl(
  env: { readonly LUMIBASE_STUDIO_URL?: string; readonly LUMIBASE_PUBLIC_URL?: string } | undefined,
  link: { readonly token: string; readonly siteId: string },
): string | null {
  const origin = configuredStudioOrigin(env);
  if (!origin) return null;
  return `${origin}/reset-password?${new URLSearchParams({ site: link.siteId, token: link.token }).toString()}`;
}

/** The Studio origin the operator configured, or `null`. Never read from the request. */
export function configuredStudioOrigin(
  env: { readonly LUMIBASE_STUDIO_URL?: string; readonly LUMIBASE_PUBLIC_URL?: string } | undefined,
): string | null {
  const proc = typeof process !== 'undefined' ? process.env : undefined;
  const configured =
    env?.LUMIBASE_STUDIO_URL || proc?.LUMIBASE_STUDIO_URL || env?.LUMIBASE_PUBLIC_URL || proc?.LUMIBASE_PUBLIC_URL;
  return configured ? normalizeOrigin(configured) : null;
}

/**
 * Reset mail for an account that reaches beyond the requesting site. Carries
 * nothing a site admin can edit: no site URL, template or title. Never throws.
 */
export async function sendInstancePasswordResetEmail(opts: {
  env: AppEnv['Bindings'];
  email: string;
  resetUrl: string;
}): Promise<PasswordResetEmailResult> {
  try {
    const emailService = EmailService.fromEnv(opts.env);
    if (!emailService) return { attempted: false, ok: false, reason: 'email-not-configured' };
    const expiry = "This link expires in 1 hour. If you didn't request this, you can safely ignore this email.";
    const result = await emailService.send({
      to: [opts.email],
      subject: 'Reset your LumiBase password',
      html:
        '<p>We received a request to reset your LumiBase password. It is used on every site you sign in to.</p>' +
        `<p><a href="${escape(opts.resetUrl)}">Reset your password</a></p><p>${expiry}</p>`,
      text:
        'We received a request to reset your LumiBase password. It is used on every site you sign in to.\n' +
        `Reset your password: ${opts.resetUrl}\n${expiry}`,
    });
    return { attempted: true, ok: result.ok, reason: result.ok ? undefined : result.error };
  } catch (err) {
    return {
      attempted: true,
      ok: false,
      reason: err instanceof Error ? err.message.slice(0, 200) : 'unknown-error',
    };
  }
}

function escape(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}
