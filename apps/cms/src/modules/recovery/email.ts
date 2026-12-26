import type { Context } from 'hono';
import type { AppEnv } from '../../env';
import { runDetached } from '../../lib/detached';
import { EmailService } from '../../services/email/email-service';
import { configuredStudioOrigin } from '../email/password-reset';
import type { RecoveryEmailSender } from './service';

/**
 * Sends the bootstrap admin the path they sign in at, or `undefined` when the
 * instance has no email transport (the service then keeps its no-op sender).
 *
 * - The text is fixed here: no site template, title or URL, which a site admin
 *   could edit. The link uses the origin the operator configured, never the
 *   request's; without one the mail names the path alone.
 * - There is no recovery token: no route accepts one. The path opens the
 *   sign-in page and nothing more.
 * - How many of these one admin receives is bounded by the service
 *   (`takeRecoveryMail`), before this is called.
 * - Delivery runs after the response, so that its duration does not tell a
 *   caller whether the address matched.
 */
export function recoveryEmailSender(c: Context<AppEnv>): RecoveryEmailSender | undefined {
  const email = EmailService.fromEnv(c.env);
  if (!email) return undefined;
  return {
    async sendRecoveryEmail({ to, adminPath }) {
      const path = `/${adminPath.replace(/^\/+|\/+$/g, '')}`;
      const origin = configuredStudioOrigin(c.env);
      const text = [
        'Somebody asked for the admin path of your LumiBase instance.',
        origin ? `Sign in at: ${origin}${path}/login` : `Your admin path is: ${path}`,
        'You still need your password to sign in. If you did not ask for this, you can ignore this email.',
      ].join('\n\n');
      runDetached(
        c,
        email
          .send({ to: [to], subject: 'Your LumiBase admin path', text })
          .then((result) => {
            if (!result.ok) console.warn('[recovery] recovery email was not delivered', { error: result.error });
          })
          .catch(() => console.warn('[recovery] recovery email was not delivered')),
      );
    },
  };
}
