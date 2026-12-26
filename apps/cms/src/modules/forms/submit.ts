import { and, eq } from 'drizzle-orm';
import { nanoid } from 'nanoid';
import { formSubmissions, type Database } from '@lumibase/database';
import type { KeyProvider } from '@lumibase/runtime';
import type { FormSubmissionInput, PublicForm } from '@lumibase/contracts/schemas';
import { isUniqueViolation } from '../members/errors';
import type { ChallengeConfig } from './challenge';
import { sealAnswers } from './crypto';
import { FormError, zodFormIssues } from './errors';
import type { FormDefinition } from './service';
import { buildSubmissionSchema } from './submission-schema';

/** Accepting one public submission (#921). HTTP concerns live in `public-routes.ts`. */

export function toPublicForm(form: FormDefinition, challenge: ChallengeConfig | null): PublicForm {
  return {
    id: form.id,
    key: form.key,
    name: form.name,
    fields: form.fields.map((f) => ({
      name: f.name,
      type: f.type,
      interface: f.interface,
      label: f.label,
      note: f.note ?? null,
      required: f.required,
      options: f.options,
      rules: f.validation.rules,
    })),
    consent: form.consent ? { version: form.consent.version, text: form.consent.text, url: form.consent.url, required: form.consent.required } : null,
    success: { message: form.settings.successMessage, redirectUrl: form.settings.redirectUrl },
    challenge: form.settings.requireChallenge && challenge ? { provider: challenge.provider, siteKey: challenge.siteKey } : null,
  };
}

/**
 * Why a submission looks automated. A missing `elapsedMs` is not a reason: a
 * server-side or no-script client has nothing to report.
 */
export function spamFlags(input: Pick<FormSubmissionInput, 'website' | 'elapsedMs'>, minFillSeconds: number): string[] {
  const flags: string[] = [];
  if (input.website && input.website.trim() !== '') flags.push('honeypot');
  if (input.elapsedMs !== undefined && input.elapsedMs < minFillSeconds * 1_000) flags.push('too_fast');
  return flags;
}

export interface SubmitDeps {
  db: Database;
  siteId: string;
  keys?: KeyProvider;
  ipHash: string | null;
  userAgentHash: string | null;
  /**
   * Called once, for a submission about to be stored. Throws when the site may
   * not store another answer now. For spam it answers `false` instead: the
   * submission is then dropped behind a normal answer.
   */
  admit(spam: boolean): Promise<boolean>;
}

export interface SubmitResult {
  id: string;
  /** False for spam, for a dropped submission and for a repeated one. */
  route: boolean;
}

/** The submission already stored under this idempotency key. */
async function storedAs({ db, siteId }: SubmitDeps, form: FormDefinition, key: string | undefined): Promise<string | null> {
  if (!key) return null;
  const [first] = await db
    .select({ id: formSubmissions.id })
    .from(formSubmissions)
    .where(and(eq(formSubmissions.siteId, siteId), eq(formSubmissions.formId, form.id), eq(formSubmissions.idempotencyKey, key)))
    .limit(1);
  return first?.id ?? null;
}

export async function acceptSubmission(deps: SubmitDeps, form: FormDefinition, input: FormSubmissionInput): Promise<SubmitResult> {
  const { db, siteId } = deps;
  const flags = spamFlags(input, form.settings.minFillSeconds);
  const spam = flags.length > 0;
  const id = nanoid();

  const parsed = buildSubmissionSchema(form).safeParse(input.data);
  const problems = parsed.success ? [] : zodFormIssues(parsed.error, 'data');
  if (form.consent) {
    if (input.consent && input.consent.version !== form.consent.version) {
      problems.push({ code: 'CONSENT_OUTDATED', field: 'consent', message: 'The consent text has changed. Reload the form and read it again.' });
    } else if (form.consent.required && !input.consent?.accepted) {
      problems.push({ code: 'CONSENT_REQUIRED', field: 'consent', message: 'Your consent is needed to send this form.' });
    }
  }
  if (problems.length > 0 || !parsed.success) {
    // A bot learns nothing: what it sent is dropped behind a normal answer.
    if (spam) return { id, route: false };
    throw new FormError('VALIDATION', 422, 'Some answers are not valid.', problems);
  }
  if (spam && form.settings.spamAction === 'drop') return { id, route: false };

  // A repeat of a stored submission stores nothing, so it takes nothing from the daily limits.
  const repeated = await storedAs(deps, form, input.idempotencyKey);
  if (repeated) return { id: repeated, route: false };
  if (!(await deps.admit(spam))) return { id, route: false };

  const sealed = await sealAnswers({ db, keys: deps.keys, siteId }, { formId: form.id, submissionId: id, fields: form.fields, data: parsed.data });
  try {
    await db.insert(formSubmissions).values({
      id,
      siteId,
      formId: form.id,
      status: spam ? 'spam' : 'received',
      ...sealed,
      consentVersionId: form.consent?.id ?? null,
      consentAccepted: form.consent ? (input.consent?.accepted ?? false) : null,
      flags,
      ipHash: deps.ipHash,
      userAgentHash: deps.userAgentHash,
      idempotencyKey: input.idempotencyKey ?? null,
      // This process claims the row next, by its own clock. The column default is
      // the database's, in microseconds, and can lie ahead of that.
      routeAfter: new Date(),
      notifyStatus: !spam && form.settings.notifyEmails.length > 0 ? 'pending' : 'none',
    });
  } catch (err) {
    if (!input.idempotencyKey || !isUniqueViolation(err)) throw err;
    const first = await storedAs(deps, form, input.idempotencyKey);
    if (!first) throw err;
    return { id: first, route: false };
  }
  return { id, route: !spam };
}
