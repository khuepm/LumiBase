import type { FeatureRemediationActor } from '@lumibase/contracts/feature-catalog';
import type { DoctorCodeSpec } from './sources/types';

/**
 * Specs of the codes the doctor's own sources report. A code two sources share
 * is one object here, which is what lets both declare it. `modules/*` that add
 * a source keep their specs next to it.
 */

const spec = (actor: FeatureRemediationActor, hint: string, dataKeys: readonly string[] = [], skill?: string): DoctorCodeSpec => ({
  nextStep: { actor, hint, ...(skill ? { skill } : {}) },
  dataKeys,
});

const LEGACY_NODES = ['flows', 'nodes'];

/** Every source can report it; the doctor adds it, no source declares it. */
export const COMMON_CODES = {
  CHECK_ERROR: spec('operator', 'Read the server log for the failed check, then check again.', ['reason']),
};

const PROVIDER_CODES = {
  PROVIDER_MISSING: spec('operator', 'Configure the provider on the deployment.', ['provider']),
  PROVIDER_STATE_UNKNOWN: spec('operator', 'Check the configuration of the provider on the deployment.', ['provider']),
};

export const PLATFORM_CODES = {
  ...PROVIDER_CODES,
  LLM_ECHO_ONLY: spec('operator', 'Set LLM_PROVIDER and its API key on the deployment.', ['capability']),
  EMAIL_TRANSPORT_MISSING: spec('operator', 'Set LUMIBASE_SMTP_URL (Docker), or bind EMAIL (Workers).', ['capability']),
  EMAIL_FROM_DEFAULT: spec('operator', 'Set LUMIBASE_MAIL_FROM to an address the mail provider accepts.', ['capability']),
  PROVIDER_UNVERIFIED: spec('operator', 'The configuration was seen, but no call was made to prove it works.', ['capability', 'probe']),
  PROVIDER_UNREACHABLE: spec('operator', 'Check the provider of the deployment, then read GET /api/v1/ops/diagnostics.', ['capability', 'reason']),
} satisfies Record<string, DoctorCodeSpec>;

const SHARED_FLOW_CODES = {
  FLOW_MAIL_QUOTA_UNAVAILABLE: spec('operator', 'Configure the cache (REDIS_URL, or the KV binding).'),
  FLOW_MAIL_UNFINISHED: spec('site_admin', 'Ask the recipients whether the mail arrived; it is not sent again.', ['sending']),
  MAIL_LEGACY_NODE: spec('agent', 'Give each step a templateKey, or subject with text or html.', LEGACY_NODES, 'updateFlow'),
  CONDITION_LEGACY: spec('agent', 'Read checkFlows, then choose per step with conditionUpgrade.', LEGACY_NODES, 'updateFlow'),
};

export const FLOW_CODES = {
  ...SHARED_FLOW_CODES,
  FLOW_MAIL_ENVIRONMENT: spec('site_admin', 'Switch notifications on for this environment if it should send mail.'),
  FLOW_MAIL_NOT_CONFIGURED: spec('operator', 'Set LUMIBASE_SMTP_URL (Docker), or bind EMAIL (Workers).'),
  FLOW_MAIL_FROM_DEFAULT: spec('operator', 'Set LUMIBASE_MAIL_FROM to an address the mail provider accepts.'),
  FLOW_MAIL_POLICY_INVALID: spec('site_admin', 'Save the mail limits of flows again.', ['allowedRecipients']),
  FLOW_TABLES_MISSING: spec('operator', 'Apply the pending migrations.'),
  FLOW_RUNS_STALE: spec('operator', 'Check that a worker runs flows and that the hourly sweep runs.', ['running', 'pending']),
} satisfies Record<string, DoctorCodeSpec>;

export const FORM_CODES = {
  FORMS_MIGRATION_MISSING: spec('operator', 'Apply the pending migrations.'),
  RATE_LIMIT_UNAVAILABLE: spec('operator', 'Check the shared rate limiter (REDIS_URL, or the Durable Object binding).'),
  RATE_LIMIT_NOT_SHARED: spec('operator', 'Configure the shared rate limiter (REDIS_URL, or the Durable Object binding).'),
  ENCRYPTION_UNAVAILABLE: spec('operator', 'Configure an encryption key on the deployment.'),
  CHALLENGE_NOT_CONFIGURED: spec('operator', 'Set LUMIBASE_FORMS_CHALLENGE_PROVIDER, _SITE_KEY and _SECRET.'),
  EMAIL_NOT_CONFIGURED: spec('operator', 'Set LUMIBASE_SMTP_URL (Docker), or bind EMAIL (Workers).'),
  FORMS_ROUTING_BACKLOG: spec('operator', 'Check that the minute cron runs and read its log.'),
} satisfies Record<string, DoctorCodeSpec>;

export const INTENT_CODES = {
  INTENT_SLO_BREACHED: spec('site_admin', 'Open the intent in Mission Control and review its open drifts.', ['intentId', 'health', 'threshold', 'open']),
  INTENT_SLO_UNKNOWN: spec('site_admin', 'Check that AI decisions are on and that the intents have been scanned.', ['count']),
  INTENT_SLO_PARTIAL: spec('site_admin', 'Some drifts could not be judged. Check that AI decisions are on and scan again.', ['count']),
  INTENT_IN_ERROR: spec('site_admin', 'Open the intent in Mission Control, read why it stopped, then resume it.', ['intentId']),
} satisfies Record<string, DoctorCodeSpec>;

/** What `verify` of the features in the catalog can report. */
export const CATALOG_CODES = {
  ...PROVIDER_CODES,
  ...SHARED_FLOW_CODES,
  RATE_LIMIT_NOT_SHARED: FORM_CODES.RATE_LIMIT_NOT_SHARED,
  ENCRYPTION_UNAVAILABLE: FORM_CODES.ENCRYPTION_UNAVAILABLE,
  CHALLENGE_NOT_CONFIGURED: FORM_CODES.CHALLENGE_NOT_CONFIGURED,
  EMAIL_NOT_CONFIGURED: FORM_CODES.EMAIL_NOT_CONFIGURED,
  FORMS_ROUTING_BACKLOG: FORM_CODES.FORMS_ROUTING_BACKLOG,
  FLOW_MAIL_TRANSPORT_UNCONFIRMED: spec('operator', 'Set LUMIBASE_SMTP_URL and LUMIBASE_MAIL_FROM.'),
  DEPENDENCY_DISABLED: spec('agent', 'Propose switching on the feature it needs first.', ['feature', 'reason'], 'proposeFeatureChange'),
  MIGRATION_STATE_UNKNOWN: spec('operator', 'Check that the CMS can read the migration table.'),
  MIGRATION_PENDING: spec('operator', 'Apply the pending migrations.', ['migrations']),
  ENV_MISSING: spec('operator', 'Set the variable on the deployment.', ['name', 'reason']),
  CONFIG_INVALID: spec('agent', 'Set a value that matches the schema, or unset the field.', [], 'proposeFeatureChange'),
  AI_DECISIONS_NOT_OPTED_IN: spec('agent', 'Propose a change that sets the config field "enabled" to true.', [], 'proposeFeatureChange'),
  ASYNC_UNAVAILABLE: spec('operator', 'Configure the queue that serves agent runs.'),
} satisfies Record<string, DoctorCodeSpec>;

/** For a code no source declared: keep the finding, drop its data. */
export const UNKNOWN_CODE: DoctorCodeSpec = spec('operator', 'Report this finding code to the maintainers.');
