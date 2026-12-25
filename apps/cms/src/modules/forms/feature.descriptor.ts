import { defineFeature } from '../feature-catalog/define';
import { challengeFinding, emailFinding, encryptionFinding, routingFinding, sharedLimitsFinding, type Finding } from './status-checks';

/**
 * Forms in the feature catalog (E07 R10). The catalog hands over no rate
 * limiter and no request, so `GET /api/v1/forms/status` stays the full check.
 */

const outcome = (finding: Finding) => (finding ? ({ status: 'warn', ...finding } as const) : ({ status: 'pass' } as const));

export const featureDescriptor = defineFeature({
  key: 'forms',
  title: 'Forms',
  description: 'Forms that visitors fill in on a website: definitions, an inbox for the answers, and a feed event, flow or email for each one.',
  owner: '#870',
  schemaVersion: 1,
  docs: 'features/forms.md',
  flag: 'forms',
  // Each form carries its own settings; an agent changes them with `updateForm`.
  config: [],
  dependsOn: [],
  requires: { migrations: ['0094_forms'] },
  checks: [
    {
      id: 'sharedLimits',
      title: 'The limits of public forms are counted across instances',
      phases: ['preflight', 'verify'],
      // Blocks switching on: the limits are what protects the anonymous write.
      // Switching off always works.
      run: async (ctx) => {
        const finding = ctx.proposed.forms === false ? null : sharedLimitsFinding(ctx.now);
        return finding ? { status: 'fail', ...finding } : { status: 'pass' };
      },
    },
    {
      id: 'encryption',
      title: 'Personal data can be encrypted',
      phases: ['preflight', 'verify'],
      run: async (ctx) => outcome(encryptionFinding(await ctx.hasProvider('keys'))),
    },
    {
      id: 'challenge',
      title: 'The human check is configured where a form asks for it',
      phases: ['preflight', 'verify'],
      run: async (ctx) =>
        outcome(await challengeFinding(ctx, ['PROVIDER', 'SITE_KEY', 'SECRET'].every((part) => ctx.hasEnv(`LUMIBASE_FORMS_CHALLENGE_${part}`)))),
    },
    {
      id: 'email',
      title: 'Email is configured where a form notifies people',
      phases: ['preflight', 'verify'],
      // `EMAIL` is the Workers binding, the other one is SMTP on Docker.
      run: async (ctx) => outcome(await emailFinding(ctx, ctx.hasEnv('LUMIBASE_SMTP_URL') || ctx.hasEnv('EMAIL'))),
    },
    {
      id: 'routing',
      title: 'Submissions are routed in time',
      phases: ['verify'],
      run: async (ctx) => outcome(ctx.proposed.forms === false ? null : await routingFinding(ctx, ctx.now)),
    },
  ],
  disable: {
    effect: 'Public and staff form routes answer 404, and stored submissions are no longer routed.',
    retainsData: true,
    stillRuns: 'Retention, erasure, subject access export and key rotation.',
  },
});
