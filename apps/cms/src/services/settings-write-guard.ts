/**
 * One rule for every writer of the generic settings store (`POST /settings`,
 * the `upsertSetting` / `deleteSetting` agent skills via ConfigService, and
 * `POST /admin/restore`): platform-owned keys are refused, and a key that
 * tightens a platform limit may never raise it (#853 security hardening).
 */

import {
  checkLimitSettingWrite,
  DEFAULT_ENVIRONMENT_LIMITS,
  type EnvironmentLimits,
} from './environments/limits';
import { FRONTEND_MFA_SETTING_KEY, validateFrontendMfaSetting } from './auth/frontend-mfa-settings';
import { HOSTED_PAGES_SETTING_KEY, validateHostedPagesSetting } from './auth/hosted-pages-settings';
import { ANONYMOUS_SETTING_KEY, validateAnonymousSetting } from '../modules/anonymous-auth/settings';
import { LANGUAGE_REGISTRY_SETTING_KEY, validateLanguageRegistrySetting } from '@lumibase/contracts/schemas';
import { CAPTCHA_SETTING_KEY, validateCaptchaSetting, type CaptchaSecretBinding } from './auth/captcha-settings';
import { MT_SETTINGS_KEY, validateMtSettings } from './mt-quota';
import { EMBEDDING_SETTINGS_KEY, validateEmbeddingSettings } from './embedding-quota';
import { GENERATION_SETTINGS_KEY, validateGenerationSettings } from './generation-quota';
import { flowMailSettingAboveCeiling, FLOWS_MAIL_SETTING_KEY, validateFlowMailSetting } from './flow-mail-policy';
import { FORMS_MAIL_SETTING_KEY, validateFormsMailSetting } from '../modules/forms/notify-policy';
import { RERANK_SETTINGS_KEY, validateRerankSettings } from './rerank-quota';
import { APPROVAL_SETTINGS_KEY, validateApprovalSettings } from './approval-policy-service';

/**
 * Settings whose reader replaces an invalid field instead of failing, so a
 * typo would change behaviour silently. The AI quota settings read it as their
 * tightest value (off); `agentApprovals` reads it as the default deadline.
 */
const SETTING_VALIDATORS: Readonly<Record<string, (value: unknown) => string | null>> = {
  [GENERATION_SETTINGS_KEY]: validateGenerationSettings,
  [EMBEDDING_SETTINGS_KEY]: validateEmbeddingSettings,
  [RERANK_SETTINGS_KEY]: validateRerankSettings,
  [APPROVAL_SETTINGS_KEY]: validateApprovalSettings,
};

/**
 * Keys owned by the platform, not by the site admin. `environment.origin`
 * marks a Content Environment's child site (#853); the side-effect guards read
 * it, so removing or forging it through this store must not be possible.
 */
export function isReservedSettingKey(key: string): boolean {
  return key === 'environment' || key.startsWith('environment.');
}

export type SettingWriteErrorCode =
  | 'SETTING_RESERVED'
  | 'SETTING_LIMIT_EXCEEDS_PLATFORM'
  | 'SETTING_INVALID'
  /** Agent writers only (`ConfigService`): the feature catalog owns the key. */
  | 'SETTING_MANAGED';

export class SettingWriteError extends Error {
  constructor(
    readonly code: SettingWriteErrorCode,
    message: string,
    readonly status: 400 | 403,
  ) {
    super(message);
    this.name = 'SettingWriteError';
  }
}

/** Throws {@link SettingWriteError} when `key` may not be written (or deleted, `value` omitted). */
export function assertSettingWritable(
  key: string,
  value: unknown,
  opts: {
    deleting?: boolean;
    limits?: EnvironmentLimits;
    /**
     * The writing site and the instance env: a named captcha secret must be
     * bound to that site. Writers without one still get the format check;
     * the verifier enforces the binding on every verification regardless.
     */
    captchaBinding?: CaptchaSecretBinding;
  } = {},
): void {
  if (isReservedSettingKey(key)) {
    throw new SettingWriteError('SETTING_RESERVED', 'This settings key is managed by the platform.', 403);
  }
  if (opts.deleting) return; // Removing a tightening only falls back to the platform ceiling.
  const problem = checkLimitSettingWrite(key, value, opts.limits ?? DEFAULT_ENVIRONMENT_LIMITS);
  if (problem) throw new SettingWriteError('SETTING_LIMIT_EXCEEDS_PLATFORM', problem, 400);
  // Settings with a schema the sign-in path depends on (#145): refuse a value
  // the reader would silently treat as `off`.
  if (key === FRONTEND_MFA_SETTING_KEY) {
    const checked = validateFrontendMfaSetting(value);
    if (!checked.ok) throw new SettingWriteError('SETTING_INVALID', checked.problem, 400);
  }
  // Bot protection (#1261): also refuses a secretRef outside
  // LUMIBASE_CAPTCHA_SECRET[_X], so no other instance secret can be sent out.
  if (key === CAPTCHA_SETTING_KEY) {
    const checked = validateCaptchaSetting(value, opts.captchaBinding);
    if (!checked.ok) throw new SettingWriteError('SETTING_INVALID', checked.problem, 400);
  }
  // Language registry (#1164): codes are BCP-47, no repeats, no fallback loop.
  // The dedicated `/languages` API is the normal writer; this keeps the generic
  // store (and config import / restore) from saving a list readers would drop.
  if (key === LANGUAGE_REGISTRY_SETTING_KEY) {
    const checked = validateLanguageRegistrySetting(value);
    if (!checked.ok) throw new SettingWriteError('SETTING_INVALID', checked.problem, 400);
  }
  // The email links follow this one; an invalid value would silently fall back.
  if (key === HOSTED_PAGES_SETTING_KEY) {
    const checked = validateHostedPagesSetting(value);
    if (!checked.ok) throw new SettingWriteError('SETTING_INVALID', checked.problem, 400);
  }
  // Machine translation limits (round 2): the reader takes an invalid field as
  // 0 (switched off), so refuse it here instead of switching a site off by typo.
  if (key === MT_SETTINGS_KEY) {
    const problem = validateMtSettings(value);
    if (problem) throw new SettingWriteError('SETTING_INVALID', problem, 400);
  }
  // Guest accounts are opt-in; an invalid value would silently read as off.
  if (key === ANONYMOUS_SETTING_KEY) {
    const checked = validateAnonymousSetting(value);
    if (!checked.ok) throw new SettingWriteError('SETTING_INVALID', checked.problem, 400);
  }
  // Flow mail policy (E06): the reader takes an invalid field as its tightest
  // value, so refuse it; and a limit above the platform's would never apply.
  if (key === FLOWS_MAIL_SETTING_KEY) {
    const problem = validateFlowMailSetting(value);
    if (problem) throw new SettingWriteError('SETTING_INVALID', problem, 400);
    // The writers' instance env arrives with the captcha binding.
    const above = flowMailSettingAboveCeiling(value, opts.captchaBinding?.env);
    if (above) throw new SettingWriteError('SETTING_LIMIT_EXCEEDS_PLATFORM', above, 400);
  }
  // Form notification mail: a site may lower the platform's daily number, never raise it.
  if (key === FORMS_MAIL_SETTING_KEY) {
    const problem = validateFormsMailSetting(value, opts.captchaBinding?.env);
    if (problem) throw new SettingWriteError('SETTING_INVALID', problem, 400);
  }
  const invalid = Object.hasOwn(SETTING_VALIDATORS, key) ? SETTING_VALIDATORS[key]!(value) : null;
  if (invalid) throw new SettingWriteError('SETTING_INVALID', invalid, 400);
}
