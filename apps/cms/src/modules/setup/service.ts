import type { RuntimeContext } from '@lumibase/runtime';
import type { AppEnv } from '../../env';
import { ensureAdministratorMfaPolicy, finalizeSiteProvisioning, provisionSite, shouldRequireAdminMfa } from '../../services/site-provisioning';
/**
 * SetupService — implements the three public surfaces of the Setup
 * Wizard backend (design §6.5):
 *
 *   - {@link SetupService.getState} → `GET /api/v1/setup/state`
 *     Reports `'initialized'` when a row in `users` carries
 *     `is_bootstrap=true`, `'uninitialized'` otherwise. Falls back to
 *     `system_state.state` when the singleton row is present (e.g. a
 *     wizard run that crashed mid-`initializing`). The
 *     `requiresSetupToken` flag is read from the operator-provided
 *     option so the service stays runtime-agnostic.
 *
 *   - {@link SetupService.getCapabilities} → `GET /api/v1/setup/capabilities`
 *     Probes for the GeoIP MMDB file (filesystem `existsSync` check) and
 *     SMTP env var. Both probes are optional and cheap so the wizard's
 *     conditional UI can update without a follow-up request.
 *
 *   - {@link SetupService.complete} → `POST /api/v1/setup/complete`
 *     Performs the atomic setup transaction: row-locks `system_state`
 *     for the `'singleton'` row, validates input, hashes the password
 *     and 8 backup codes, inserts the bootstrap admin, writes the
 *     lockout policy into `settings`, and flips `system_state.state` to
 *     `'initialized'` — all in a single Drizzle transaction. The audit
 *     log entry is emitted *after* commit (Req 1.5: no side-effects
 *     leak when rollback happens).
 *
 * The service does not own HTTP responses — the route handlers in
 * `routes.ts` translate `SetupServiceError` results to HTTP envelopes.
 */

import { and, eq, sql } from 'drizzle-orm';
import { SETUP_INVITE_ROLES, type SetupInviteRole } from '@lumibase/contracts';
import {
  LANGUAGE_REGISTRY_SETTING_KEY,
  buildLanguageRegistry,
  canonicalizeLanguageCode,
  defaultSiteLanguage,
} from '@lumibase/contracts/schemas';
import { DEFAULT_SITE_ID } from './site-constants';
import {
  adminBackupCodes,
  agentAutonomyGrants,
  agentRoles,
  constitutions,
  publisherKeys,
  roles,
  settings,
  sites,
  organizations,
  organizationMembers,
  systemState,
  userRoles,
  userSites,
  users,
  DEFAULT_IDENTITY_POOL_ID,
  type Database,
} from '@lumibase/database';
import { nanoid } from 'nanoid';
import { targetPasswordPolicy, hashPassword } from '../../services/auth/password';
import { ROLE_LIBRARY } from '../../services/agent-role-service';
import { AUTONOMY_LEVELS } from '../../services/autonomy-service';
import {
  BASELINE_CONSTITUTION_TEMPLATE,
  computeConstitutionHash,
} from '../../services/constitution-service';
import {
  CONTENT_OS_FLAG_DEFAULTS,
  CONTENT_OS_SETTINGS_KEY,
} from '../../services/feature-flags';
import { AuditLogger } from '../audit/logger';
import {
  serializeLockoutPolicy,
  type LockoutPolicy,
} from './policy-codec';
import {
  normalizeAdminPath,
  validateAdminPath,
} from './path-validator';
import { hashSetupToken, verifySetupToken } from './setup-token';
import { canonicalEmail, type EmailIdentityMode } from '../email-identity/normalize';
import { isEmailIdentityConflict, userEmailCondition } from '../email-identity/service';

// ── public types ────────────────────────────────────────────────────────

export type SystemStateValue = 'uninitialized' | 'initialized';

export interface SetupStateResponse {
  readonly state: SystemStateValue;
  readonly requiresSetupToken: boolean;
}

export interface SetupCapabilities {
  readonly geoip: { readonly available: boolean; readonly source?: 'maxmind' };
  readonly smtp: { readonly available: boolean };
  /**
   * Whether an AEAD key (`ENCRYPTION_KEY` / `ENCRYPTION_KEY_<id>`, directly or
   * via `*_FILE`) is resolvable. Reported so the wizard can say up front that
   * TOTP two-factor enrollment and encrypted item fields will be unavailable,
   * instead of letting the operator discover it from a `503` the first time
   * someone opens Settings → Security. Production already refuses to boot
   * without it (`config/production.ts`); this covers every other runtime.
   */
  readonly encryption: { readonly available: boolean };
}

export interface SetupCompleteAccount {
  readonly email: string;
  readonly password: string;
  readonly firstName: string;
  readonly lastName: string;
}

export interface SetupCompleteInput {
  readonly setupToken?: string;
  readonly account: SetupCompleteAccount;
  readonly adminPath: string;
  readonly policy: LockoutPolicy;
  readonly project?: SetupCompleteProject;
  readonly invites?: ReadonlyArray<SetupCompleteInvite>;
  /**
   * Instance email identity mode (#794). Omitted → `exact` (every distinct
   * address is its own account — the pre-#794 behaviour).
   */
  readonly emailIdentityMode?: EmailIdentityMode;
}

export interface SetupCompleteInvite {
  readonly email: string;
  /**
   * `owner` (#1042): organization owner of the org setup creates plus the
   * default site's Administrator role — the bootstrap admin's access minus
   * `is_bootstrap`. Only the bootstrap admin runs setup, so only they can
   * grant it here; later grants go through `/api/v1/orgs/:id/members`.
   */
  readonly role: SetupInviteRole;
}

export interface SetupCompleteProject {
  readonly defaultLanguage: string;
  readonly siteUrl: string;
  readonly displayTitle: string;
  readonly theme?: null;
}

interface NormalizedProjectConfiguration {
  readonly defaultLanguage: string;
  /**
   * `null` when the wizard sent no project block. Never a localhost
   * placeholder: the CMS cannot know its public origin here, and a guessed
   * `http://localhost:*` leaks into production Settings → Site.
   */
  readonly siteUrl: string | null;
  readonly displayTitle: string;
  readonly theme: null;
}

export interface SetupCompleteContext {
  /** Originating request id; threaded into the post-commit audit log entry. */
  readonly requestId?: string;
  readonly ip?: string;
  readonly userAgent?: string;
  /**
   * When the HTTP request reached the handler, before any queueing for a
   * connection or the singleton row lock (#732). Lets a caller that raced the
   * winning setup be told `SETUP_RACE_LOST` (409) instead of the post-setup
   * `ALREADY_INITIALIZED` (indistinguishable 404). Omit it and every
   * initialized outcome is `ALREADY_INITIALIZED`, as before.
   */
  readonly receivedAt?: Date;
}

/**
 * Classify a caller that found the singleton already `initialized` once it
 * held the row lock (#732).
 *
 * A request that arrived *before* the winner flipped the state was in flight
 * during setup — it lost the race, and `409` tells it so (Strapi #26494
 * acceptance: "parallel first-admin registration yields exactly one admin;
 * others 409"). A request that arrived after setup finished gets the
 * indistinguishable `ALREADY_INITIALIZED` (404) the wizard spec requires, so the
 * endpoint stays invisible on an initialized instance. Without both
 * timestamps there is nothing to compare, and the answer is the safe 404.
 */
export function classifyInitializedLock(
  receivedAt: Date | undefined,
  initializedAt: Date | null | undefined,
): 'ALREADY_INITIALIZED' | 'SETUP_RACE_LOST' {
  if (!receivedAt || !initializedAt) return 'ALREADY_INITIALIZED';
  return receivedAt.getTime() < initializedAt.getTime() ? 'SETUP_RACE_LOST' : 'ALREADY_INITIALIZED';
}

/** The partial unique index guaranteeing one bootstrap admin per instance. */
const BOOTSTRAP_UNIQUE_CONSTRAINT = 'users_is_bootstrap_unique';

export interface PublicUser {
  readonly id: string;
  readonly email: string;
  readonly firstName: string | null;
  readonly lastName: string | null;
}

export interface SetupCompleteResult {
  readonly user: PublicUser;
  readonly adminPath: string;
  /**
   * Plaintext backup codes — returned exactly once. The DB only holds
   * the PBKDF2 hashes (Req 14.2), persisted into `admin_backup_codes`
   * inside the setup transaction via the injected
   * {@link BackupCodesPersister} (default:
   * {@link defaultBackupCodesPersister}). The plaintext never touches
   * the database and is unrecoverable after this response, so the
   * wizard's "Recovery Setup" step must surface it to the operator now.
   */
  readonly backupCodes: ReadonlyArray<string>;
  /**
   * The setup token is invalidated during the setup transaction. Returning
   * `null` keeps the HTTP response aligned with the wizard contract and lets
   * clients assert that no reusable token survived completion.
   */
  readonly setupToken: null;
  /**
   * Number of teammates created as `status: 'invited'` in this run (after
   * de-duplication). Lets the wizard's Recovery step confirm how many
   * invites landed without round-tripping to the users API. `0` when no
   * invites were supplied.
   */
  readonly invitedCount: number;
}

// ── error taxonomy ──────────────────────────────────────────────────────

export type SetupServiceError =
  | { readonly code: 'ALREADY_INITIALIZED' }
  /**
   * The caller was in flight while a concurrent request completed setup: it
   * waited on the singleton lock and found the instance initialized, or its
   * bootstrap-admin insert hit `users_is_bootstrap_unique` (#732).
   */
  | { readonly code: 'SETUP_RACE_LOST' }
  | { readonly code: 'SETUP_IN_PROGRESS' }
  | { readonly code: 'SETUP_TOKEN_REQUIRED' }
  | { readonly code: 'SETUP_TOKEN_INVALID' }
  /**
   * The gate is on but `system_state.setup_token_hash` is empty, so no token
   * can match. Happens where nothing minted one — Cloudflare Workers, which
   * have no process startup — and is surfaced as an operator error rather
   * than as `SETUP_TOKEN_REQUIRED`, which reads as "send the token you were
   * given" when none was ever given (#470).
   */
  | { readonly code: 'SETUP_TOKEN_NOT_ISSUED' }
  | {
      readonly code: 'VALIDATION_ERROR';
      readonly issues: ReadonlyArray<{
        readonly path: ReadonlyArray<string | number>;
        readonly message: string;
      }>;
    }
  | { readonly code: 'PATH_PREDICTABLE'; readonly message: string }
  | { readonly code: 'PATH_RESERVED'; readonly message: string }
  | { readonly code: 'PATH_TAKEN' }
  /** An account or default-site membership collides with another address of the same mailbox (#861). */
  | { readonly code: 'EMAIL_IDENTITY_CONFLICT' }
  | { readonly code: 'INTERNAL'; readonly cause?: unknown };

export type SetupCompleteOutcome =
  | { readonly ok: true; readonly value: SetupCompleteResult }
  | { readonly ok: false; readonly error: SetupServiceError };

// ── dependencies ────────────────────────────────────────────────────────

/**
 * Persistence hook for the eight backup-code hashes. The
 * `admin_backup_codes` table (task 10.1) now exists, so the default
 * implementation — {@link defaultBackupCodesPersister} — performs the
 * real INSERT inside the setup transaction; one row per hash with
 * `usedAt`/`usedFromIp` left NULL (a code is spendable until redeemed).
 *
 * The hook stays injectable so tests can stub/spy the persistence step
 * without a live Postgres. Because the inserts run on the same `tx`
 * handle as the rest of `complete()`, a rollback leaves zero backup-code
 * rows behind (Req 1.5: no side effect leaks on failure).
 */
export type BackupCodesPersister = (
  args: {
    readonly userId: string;
    readonly hashes: ReadonlyArray<string>;
  },
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  tx: any,
) => Promise<void>;

/**
 * Capability probe for GeoIP. Default: filesystem check at the standard
 * volume path. Tests can inject a stub.
 */
export type GeoipProbe = () => boolean;

export interface SetupServiceDeps {
  readonly db: Database;
  readonly env?: AppEnv['Bindings'];
  readonly runtime?: RuntimeContext;
  readonly requireSetupToken: boolean;
  /**
   * Operator-provided setup token (`LUMIBASE_SETUP_TOKEN`, #992). Accepted
   * alongside a minted one; the only token source on Cloudflare Workers.
   */
  readonly operatorSetupToken?: string | null;
  readonly smtpAvailable: boolean;
  readonly encryptionAvailable: boolean;
  readonly geoipProbe?: GeoipProbe;
  readonly backupCodesPersister?: BackupCodesPersister;
  /**
   * Audit logger for the post-commit Req 15.1 setup events
   * (admin-setup-wizard task 11.2): `setup_started`, `setup_completed`,
   * `bootstrap_admin_created`, `admin_path_set`, `lockout_policy_updated`.
   *
   * OPTIONAL + injectable. When omitted, `complete()` constructs a
   * default `new AuditLogger({ db })` bound to the same per-request
   * client, so the production behaviour (writing the audit rows) is
   * preserved exactly as the former `auditWriter ?? makeFallbackAuditWriter()`
   * default did — only now through the real {@link AuditLogger} (secret
   * masking + ≤1s budget + structured fallback, task 11.1). Tests can
   * inject a spy `{ async write(e) { calls.push(e) } }` to assert the
   * emitted entries without a live Postgres; the existing
   * `backup-codes-persister.test.ts` / `setup-flow.integration.test.ts`
   * suites pass no `audit` and rely on the default, which still writes
   * the `setup_completed` row they assert on.
   *
   * `AuditLogger.write` is best-effort + never-throws (task 11.1), so a
   * failed audit write can never roll back or fail the setup (Req 1.5).
   */
  readonly audit?: AuditLoggerLike;
  /**
   * Official LumiBase signing key to seed into `lumibase_publisher_keys` during
   * bootstrap so official `lumibase-*` extensions verify out of the box.
   * OPTIONAL: when omitted (e.g. tests, or an env with no key configured), the
   * seed is skipped and official verification simply has no key until one is
   * added later — auto-install then fails-soft. Resolved from
   * `MARKETPLACE_PUBLIC_KEYS`/config at the wiring layer.
   */
  readonly officialPublisherKey?: {
    keyId: string;
    publicKeyPem: string;
    publisher: string;
  };
}

/**
 * Structural shape of {@link AuditLogger} that {@link SetupService}
 * depends on — just the `write` method. Declared as a narrow interface
 * (rather than the concrete class) so tests can inject a tiny spy
 * without constructing a real logger, while the real `AuditLogger`
 * satisfies it. Matches the `Omit<AuditLogEntry,'id'|'timestamp'>`
 * input the logger accepts.
 */
export interface AuditLoggerLike {
  write(entry: {
    event: string;
    actorEmail?: string | null;
    targetEmail?: string | null;
    ip?: string | null;
    userAgent?: string | null;
    countryCode?: string | null;
    metadata?: Record<string, unknown>;
    requestId?: string | null;
  }): Promise<void>;
}

// ── service ─────────────────────────────────────────────────────────────

const DEFAULT_GEOIP_PATH = '/var/lib/lumibase/geoip/GeoLite2-Country.mmdb';
const SETUP_LOCK_TIMEOUT_MS = 5_000;
const BACKUP_CODE_COUNT = 8;
const BACKUP_CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // strip I,O,0,1,L
const PROJECT_SETTINGS_KEY = 'project_configuration';

export class SetupService {
  constructor(private readonly deps: SetupServiceDeps) {}

  /**
   * Read setup state. Bootstrap-admin presence is the source of truth
   * (Req 1.2, 1.3); `system_state.state` only matters when there's no
   * users row yet (e.g. a brand-new instance before the first complete).
   */
  async getState(): Promise<SetupStateResponse> {
    const { db, requireSetupToken } = this.deps;

    const bootstrapRows = await db
      .select({ id: users.id })
      .from(users)
      .where(eq(users.isBootstrap, true))
      .limit(1);

    if (bootstrapRows.length > 0) {
      return { state: 'initialized', requiresSetupToken: false };
    }

    return { state: 'uninitialized', requiresSetupToken: requireSetupToken };
  }

  /**
   * Probe ambient capabilities. Both probes are best-effort — a probe
   * failure must not fail the request.
   */
  async getCapabilities(): Promise<SetupCapabilities> {
    const probe = this.deps.geoipProbe ?? defaultGeoipProbe;
    let geoipAvailable = false;
    try {
      geoipAvailable = probe();
    } catch {
      geoipAvailable = false;
    }

    return {
      geoip: geoipAvailable
        ? { available: true, source: 'maxmind' }
        : { available: false },
      smtp: { available: this.deps.smtpAvailable },
      encryption: { available: this.deps.encryptionAvailable },
    };
  }

  /**
   * Atomic setup. Returns a tagged outcome rather than throwing so the
   * route handler can map errors to HTTP codes deterministically.
   *
   * Algorithm (design §6.5):
   *   1. Open a transaction; row-lock the singleton.
   *   2. If state ≠ 'uninitialized' → return ALREADY_INITIALIZED.
   *   3. Verify setup token (if required).
   *   4. Normalise + validate adminPath.
   *   5. Validate account (email shape, password length); the callers
   *      already validate via Zod but we re-check defensively.
   *   6. Set state='initializing'.
   *   7. Hash password + backup codes.
   *   8. Upsert the default site (so the bootstrap admin and policy
   *      have a `siteId` to attach to — see §15.7 / open question).
   *   9. Insert the bootstrap user with isBootstrap=true.
   *  10. Persist backup code hashes via the injected persister
   *      (defaults to `defaultBackupCodesPersister`, which writes the
   *      `admin_backup_codes` rows on the same tx).
   *  11. Upsert `settings.login_security_policy` with the canonical JSON.
   *  12. Flip system_state.state='initialized', store adminPath, clear
   *      setup token hash, stamp initializedAt.
   *  13. Commit.
   *  14. Audit-log `setup_completed` post-commit (Req 1.5: side
   *      effects only after commit).
   */
  async complete(
    input: SetupCompleteInput,
    ctx: SetupCompleteContext,
  ): Promise<SetupCompleteOutcome> {
    const { db } = this.deps;

    // ── 4. Normalise + validate path eagerly, before opening a tx,
    //       so callers don't pay for a connection on obvious garbage.
    const normalizedPath = normalizeAdminPath(input.adminPath);
    const pathCheck = validateAdminPath(normalizedPath);
    if (!pathCheck.ok) {
      return {
        ok: false,
        error:
          pathCheck.code === 'INVALID_FORMAT'
            ? {
                code: 'VALIDATION_ERROR',
                issues: [
                  { path: ['adminPath'], message: pathCheck.message },
                ],
              }
            : pathCheck.code === 'PATH_PREDICTABLE'
            ? { code: 'PATH_PREDICTABLE', message: pathCheck.message }
            : { code: 'PATH_RESERVED', message: pathCheck.message },
      };
    }

    // ── 5. Account shape check (defensive, route layer should have run
    //       Zod first). We don't enforce zxcvbn here — that's a wizard
    //       UX concern (Req 3.7) and recheck would require the package.
    const accountIssues = validateAccount(input.account);
    if (accountIssues.length > 0) {
      return {
        ok: false,
        error: { code: 'VALIDATION_ERROR', issues: accountIssues },
      };
    }

    // ── 5a. Normalise + validate the optional invite list before opening
    //        the tx. We lowercase emails, drop exact duplicates, and reject
    //        any invite that collides with the bootstrap admin (that account
    //        is created separately and owns the only `is_bootstrap` row).
    const emailIdentityMode: EmailIdentityMode = input.emailIdentityMode ?? 'exact';
    const inviteCheck = normalizeInvites(input.invites, input.account.email, emailIdentityMode);
    if (!inviteCheck.ok) {
      return {
        ok: false,
        error: { code: 'VALIDATION_ERROR', issues: inviteCheck.issues },
      };
    }
    const normalizedInvites = inviteCheck.value;

    const policyJson = serializeLockoutPolicy(input.policy);
    const policyValue = JSON.parse(policyJson) as Record<string, unknown>;
    const projectCheck = validateProject(input.project);
    if (!projectCheck.ok) {
      return {
        ok: false,
        error: { code: 'VALIDATION_ERROR', issues: projectCheck.issues },
      };
    }
    const projectValue = projectCheck.value;

    let outcome: SetupCompleteOutcome | undefined;

    try {
      await db.transaction(async (tx) => {
        // ── 1. Bound the time we'll spend waiting on the row lock
        //       (design §6.6). We use `SELECT set_config(...)` rather
        //       than `SET LOCAL statement_timeout = $1` because
        //       Postgres' `SET` statement does not accept bind
        //       parameters via the extended-query protocol — the same
        //       reason `apps/cms/src/middleware/rls.ts` reaches for
        //       `set_config`. The third arg `true` makes the change
        //       transaction-local, so it cleans up automatically on
        //       commit/rollback.
        await tx.execute(
          sql`SELECT set_config('statement_timeout', ${String(
            SETUP_LOCK_TIMEOUT_MS,
          )}, true)`,
        );

        // Ensure the singleton row exists so the FOR UPDATE below has
        // something to lock. The CHECK constraint on `system_state.id`
        // makes the upsert a no-op for any subsequent caller.
        await tx
          .insert(systemState)
          .values({ id: 'singleton', state: 'uninitialized' })
          .onConflictDoNothing();

        // Drizzle's `.for('update')` issues `SELECT … FOR UPDATE` on
        // the matching row, blocking concurrent writers (Req 1.7).
        // With statement_timeout=5s, blocked sessions surface 57014
        // which we map to SETUP_IN_PROGRESS in the catch block below.
        const lockedRows = await tx
          .select({
            state: systemState.state,
            setupTokenHash: systemState.setupTokenHash,
            adminPath: systemState.adminPath,
            initializedAt: systemState.initializedAt,
          })
          .from(systemState)
          .where(eq(systemState.id, 'singleton'))
          .for('update');

        const locked = lockedRows[0];
        if (!locked) {
          // The upsert above guarantees a row, so absence here means
          // the singleton was deleted out from under us (e.g. test
          // cleanup mid-run). Treat as a transient internal error.
          throw new SetupAbort({ code: 'INTERNAL' });
        }

        // ── 2. Already done? Bootstrap-admin presence is the source of
        //       truth (Req 1.2/1.3); `state === 'initialized'` is the
        //       fast path. The `'initializing'` branch is defensive —
        //       with the row lock + statement_timeout combo no
        //       concurrent caller should ever observe this state, but
        //       a previously-killed process could have left it stuck
        //       and the operator deserves a clear signal.
        if (locked.state === 'initialized') {
          // Losers of a parallel first-admin race block on the lock above
          // and land here once the winner commits (#732): 409, not 404.
          throw new SetupAbort({
            code: classifyInitializedLock(ctx.receivedAt, locked.initializedAt),
          });
        }
        if (locked.state === 'initializing') {
          throw new SetupAbort({ code: 'SETUP_IN_PROGRESS' });
        }

        // ── 3. Setup token gate (Req 2.6).
        if (this.deps.requireSetupToken) {
          // Checked before the caller's input: with no stored hash, no token
          // can ever verify, and saying so is the only actionable answer.
          const operatorToken = this.deps.operatorSetupToken ?? null;
          if (!locked.setupTokenHash && !operatorToken) {
            throw new SetupAbort({ code: 'SETUP_TOKEN_NOT_ISSUED' });
          }
          if (!input.setupToken) {
            throw new SetupAbort({ code: 'SETUP_TOKEN_REQUIRED' });
          }
          // Both checks always run when both sources exist, so timing does
          // not reveal which one a guess was closer to.
          const mintedOk = await verifySetupToken(input.setupToken, locked.setupTokenHash);
          const operatorOk = operatorToken
            ? await verifySetupToken(input.setupToken, await hashSetupToken(operatorToken))
            : false;
          const ok = mintedOk || operatorOk;
          if (!ok) {
            throw new SetupAbort({ code: 'SETUP_TOKEN_INVALID' });
          }
        }

        // ── 5a-bis. Persist the email identity mode (#794) BEFORE any
        //        account is inserted: the users trigger derives
        //        `email_canonical` from this column at insert time.
        await tx
          .update(systemState)
          .set({ emailIdentityMode, updatedAt: new Date() })
          .where(eq(systemState.id, 'singleton'));

        // ── 5b. `setup_started` audit entry (Req 15.1; task 11.2). Emit it
        //        only after the cheap initialized/token gates pass so an
        //        unauthenticated caller cannot force setup-attempt audit writes
        //        or the PBKDF2 work below with missing/invalid tokens.
        await this.resolveAuditLogger().write({
          event: 'setup_started',
          actorEmail: input.account.email,
          ip: ctx.ip ?? null,
          userAgent: ctx.userAgent ?? null,
          requestId: ctx.requestId ?? null,
          metadata: { adminPathHash: await sha256ShortHex(normalizedPath) },
        });

        // ── 6. Hash only after the row-lock, initialized-state check, and
        //       setup-token gate have succeeded. PBKDF2 100k is intentionally
        //       expensive, so invalid public setup requests must be rejected
        //       before reaching this point.
        const passwordHash = await hashPassword(
          input.account.password,
          targetPasswordPolicy(this.deps.env as unknown as Record<string, unknown> | undefined),
        );
        const plainBackupCodes: string[] = [];
        for (let i = 0; i < BACKUP_CODE_COUNT; i++) {
          plainBackupCodes.push(generateBackupCode());
        }
        const backupCodeHashes = await Promise.all(
          plainBackupCodes.map((c) => hashPassword(c)),
        );

        const baselineConstitutionHash = await computeConstitutionHash(
          BASELINE_CONSTITUTION_TEMPLATE,
        );

        // Path uniqueness is enforced by the
        // `system_state_admin_path_unique` index on commit. Because
        // `system_state` is a singleton, that index can only collide
        // with itself after a stale write — captured by the 23505
        // mapping in the outer catch block.

        // ── 8. Upsert the default site so the bootstrap admin and all
        //       subsequent schema objects (collections, fields, settings)
        //       have a valid `siteId` FK to reference (design §6.5 step 8,
        //       see also open-question-8 in the deferred lockout policy block).
        //       We use a fixed id `'__default__'` so a re-entrant wizard
        //       run (e.g. after a crash mid-initializing) is idempotent.
        //       The operator can rename/reconfigure the site via the Studio
        //       after first-run.
        // The `sites` row is the source of truth for site identity. Persist the
        // wizard's project config onto it directly (the `project_configuration`
        // settings key below is kept for back-compat readers). Theme/branding
        // are left at their column defaults and configured later via
        // Studio → Settings → Site.
        // Create the parent before inserting the NOT NULL organization_id.
        // Migration may already have seeded it on a fresh, uninitialized install.
        await tx.insert(organizations).values({
          slug: 'default', name: projectValue.displayTitle,
        }).onConflictDoNothing({ target: organizations.slug });
        const [personalOrg] = await tx.select({ id: organizations.id }).from(organizations)
          .where(eq(organizations.slug, 'default'));
        if (!personalOrg) throw new SetupAbort({ code: 'INTERNAL' });
        const provisioned = await provisionSite(tx, {
          id: DEFAULT_SITE_ID, organizationId: personalOrg.id,
          name: projectValue.displayTitle, displayTitle: projectValue.displayTitle,
          siteUrl: projectValue.siteUrl, defaultLanguage: projectValue.defaultLanguage,
          allowExisting: true,
        });

        // ── 8a. Administrator MFA (#987): in production, with encryption
        //        configured, the first admin enrols a second factor before
        //        the Studio opens. `LUMIBASE_ADMIN_REQUIRE_MFA` overrides.
        if (shouldRequireAdminMfa(this.adminMfaEnv(), this.deps.encryptionAvailable)) {
          await ensureAdministratorMfaPolicy(tx, DEFAULT_SITE_ID, provisioned.administratorRoleId);
        }

        // ── 8b. Seed the agent role library (Setup Impact Registry #1;
        //        content-os Req 10.3). Without this, `agent_roles` stays
        //        empty until the first `GET /agent/roles` lazily seeds it,
        //        and any agent run before that fails "role not found".
        //        `onConflictDoNothing` keeps a re-entrant wizard run (and
        //        the lazy `ensureSeeded()` fallback) idempotent.
        await tx
          .insert(agentRoles)
          .values(
            ROLE_LIBRARY.map((role) => ({
              siteId: DEFAULT_SITE_ID,
              name: role.name,
              description: role.description,
              systemPromptRef: role.systemPromptRef,
              capabilities: [...role.capabilities],
            })),
          )
          .onConflictDoNothing();

        // ── 8c. Materialise the Content OS feature flags row, all OFF
        //        (Setup Impact Registry #2). With the row present, Studio
        //        has a base row to toggle and "never set" is
        //        distinguishable from "intentionally off".
        await tx
          .insert(settings)
          .values({
            siteId: DEFAULT_SITE_ID,
            key: CONTENT_OS_SETTINGS_KEY,
            value: CONTENT_OS_FLAG_DEFAULTS,
            scope: 'site',
          })
          .onConflictDoNothing();

        // ── 8d. Seed the language registry with the language chosen in the
        //        wizard (epic #1164, ADR-1164 §3). A site with no `locales`
        //        row already reads as "default language only"; the row makes
        //        the registry explicit and gives Settings → Languages a base
        //        to edit. Re-entrant runs keep whatever is stored.
        await tx
          .insert(settings)
          .values({
            siteId: DEFAULT_SITE_ID,
            key: LANGUAGE_REGISTRY_SETTING_KEY,
            value: buildLanguageRegistry([
              defaultSiteLanguage(canonicalizeLanguageCode(projectValue.defaultLanguage) ?? 'en'),
            ]) as unknown as Record<string, unknown>,
            scope: 'site',
          })
          .onConflictDoNothing();

        // ── 9. Insert the bootstrap admin.
        const inserted = await tx
          .insert(users)
          .values({
            email: input.account.email,
            passwordHash,
            firstName: input.account.firstName,
            lastName: input.account.lastName,
            status: 'active',
            isBootstrap: true,
          })
          .returning({
            id: users.id,
            email: users.email,
            firstName: users.firstName,
            lastName: users.lastName,
          });

        const newUser = inserted[0];
        if (!newUser) {
          throw new SetupAbort({ code: 'INTERNAL' });
        }

        await tx.insert(organizationMembers).values({
          userId: newUser.id, organizationId: personalOrg.id, role: 'owner',
        }).onConflictDoNothing();

        // ── 9a. Create the platform `Administrator` role (admin bypass) and
        //        bind the bootstrap admin to it. requirements.md Req 3 states
        //        the initialized state requires a user with role `admin` and
        //        `is_bootstrap=true`; without an actual RBAC role the
        //        PermissionService bundle resolves `admin=false` and every
        //        schema/items request 403s. `systemKey: 'administrator'` keeps
        //        a re-entrant wizard run idempotent via the
        //        `roles_site_system_key_unique` index.
        const adminRoleId = provisioned.administratorRoleId;
        // Target `(user_id, site_id)` (#861) so a strict-site identity
        // violation surfaces (→ EMAIL_IDENTITY_CONFLICT) instead of being
        // dropped by a target-less DO NOTHING.
        await tx.insert(userSites).values({
          userId: newUser.id, siteId: DEFAULT_SITE_ID, roleId: adminRoleId,
        }).onConflictDoNothing({ target: [userSites.userId, userSites.siteId] });
        await tx
          .insert(userRoles)
          .values({
            userId: newUser.id,
            siteId: DEFAULT_SITE_ID,
            roleId: adminRoleId,
          })
          .onConflictDoNothing();

        // ── 9a-bis. Create any invited teammates in the SAME transaction
        //        (Setup Impact Registry: invited users + Member role). They
        //        are bound to the default site via `user_sites` — the table
        //        the auth middleware, the Users admin list, and the
        //        PermissionService primary-role query all read from
        //        (verified against permission-service.ts / middleware/auth.ts).
        //        `user_roles` (used for the bootstrap admin above) is the
        //        secondary-role path and is NOT required for an invitee to
        //        log in or appear in the list, so we deliberately use only
        //        `user_sites` here — matching the existing
        //        `routes/users.ts` invite flow.
        let invitedCount = 0;
        if (normalizedInvites.length > 0) {
          // Member role is seeded lazily — only if at least one invite needs
          // it. Idempotent via the `roles_site_system_key_unique` index.
          const needsMember = normalizedInvites.some((i) => i.role === 'member');
          const memberRoleId = needsMember
            ? provisioned.memberRoleId
            : null;

          for (const invite of normalizedInvites) {
            // Look the account up first (identity-aware, #794) rather than
            // relying on an email upsert, mirroring `routes/users.ts`. On a fresh instance the only
            // pre-existing email is the bootstrap admin, already rejected by
            // `normalizeInvites`, but the lookup keeps this safe if that ever
            // changes.
            const existing = await tx
              .select({ id: users.id })
              .from(users)
              // Setup creates staff: default identity pool (#1202).
              .where(userEmailCondition(invite.email, emailIdentityMode, DEFAULT_IDENTITY_POOL_ID))
              .limit(1);

            let invitedUserId = existing[0]?.id;
            if (!invitedUserId) {
              const createdRows = await tx
                .insert(users)
                .values({
                  email: invite.email,
                  externalId: `shadow_${nanoid()}`,
                  status: 'invited',
                })
                .returning({ id: users.id });
              invitedUserId = createdRows[0]?.id;
            }
            if (!invitedUserId) {
              throw new SetupAbort({ code: 'INTERNAL' });
            }

            const roleId = invite.role === 'member' ? memberRoleId : adminRoleId;
            await tx
              .insert(userSites)
              .values({
                userId: invitedUserId,
                siteId: DEFAULT_SITE_ID,
                roleId,
              })
              .onConflictDoNothing({ target: [userSites.userId, userSites.siteId] });
            if (invite.role === 'owner') {
              // #1042: an invited Owner gets exactly the bootstrap admin's
              // bindings (org owner + Administrator via `user_roles`, step 9
              // / 9a) except `is_bootstrap`. The rows exist from now on but
              // grant nothing until the account is `active`
              // (`resolveOrganizationActorRole` and login both require it).
              // Adding owners never weakens the `LAST_OWNER` guard — it only
              // counts owners, and the bootstrap admin stays one.
              await tx.insert(organizationMembers).values({
                userId: invitedUserId, organizationId: personalOrg.id, role: 'owner',
              }).onConflictDoNothing();
              await tx
                .insert(userRoles)
                .values({ userId: invitedUserId, siteId: DEFAULT_SITE_ID, roleId: adminRoleId })
                .onConflictDoNothing();
            }
            invitedCount += 1;
          }
        }

        // ── 9. Persist backup code hashes into `admin_backup_codes`
        //       (task 10.1 created the table). Runs on the same `tx`
        //       handle so the rows commit atomically with the bootstrap
        //       admin — a rollback leaves zero backup-code rows. The
        //       persister is injectable (tests stub it); production
        //       falls back to `defaultBackupCodesPersister`, mirroring
        //       the `auditWriter ?? makeFallbackAuditWriter()` pattern.
        const persistBackupCodes =
          this.deps.backupCodesPersister ?? defaultBackupCodesPersister;
        await persistBackupCodes(
          { userId: newUser.id, hashes: backupCodeHashes },
          tx,
        );

        // ── 9b. Baseline autonomy grants (Setup Impact Registry #3):
        //        one explicit L1 (PROPOSE — full HITL) grant per
        //        (role, capability) in the seed library, so autonomy is
        //        data with an audit trail from day one rather than a
        //        hardcoded fallback. L1 is the only level that can never
        //        ELEVATE a dangerous skill sharing a capability with a
        //        safe one (resolver fallback is L1 dangerous / L2 safe,
        //        but a grant row applies to both contexts) — matching the
        //        v0.5.0 rollout guidance "start agents at L0/L1 per site
        //        and promote via trust ledger". Fresh instances only; we
        //        deliberately do NOT backfill existing instances, where
        //        the implicit safe→L2 fallback is already in effect.
        await tx
          .insert(agentAutonomyGrants)
          .values(
            ROLE_LIBRARY.flatMap((role) =>
              role.capabilities.map((capability) => ({
                siteId: DEFAULT_SITE_ID,
                agentRole: role.name,
                capability,
                level: AUTONOMY_LEVELS.PROPOSE,
                grantedBy: newUser.id,
                evidence: { source: 'setup_bootstrap' },
              })),
            ),
          )
          .onConflictDoNothing();

        // ── 9c. Baseline constitution, seeded as a DRAFT (Setup Impact
        //        Registry #4). Drafts have zero runtime effect — the
        //        publish gate only consults the active version — so this
        //        is purely a discoverability seed: the operator reviews
        //        and activates it in Mission Control. Every template
        //        evaluator is report-only (`blocking: false`), so even
        //        activation never vetoes a publish until a human flips a
        //        rule to blocking.
        await tx
          .insert(constitutions)
          .values({
            siteId: DEFAULT_SITE_ID,
            version: 1,
            evaluators: [...BASELINE_CONSTITUTION_TEMPLATE],
            hash: baselineConstitutionHash,
            status: 'draft',
            createdBy: newUser.id,
          })
          .onConflictDoNothing();

        // ── 9d. Seed the official signing key (Setup Impact Registry — signing
        //        track). Present only when the deploy configured an official
        //        key; seeding it here lets official `lumibase-*` extensions
        //        verify out of the box. Idempotent (key_id unique). Auto-install
        //        of official extensions runs post-commit / on site-create via
        //        the reconciler, which fails-soft if no published row exists.
        if (this.deps.officialPublisherKey) {
          await tx
            .insert(publisherKeys)
            .values({
              keyId: this.deps.officialPublisherKey.keyId,
              publicKeyPem: this.deps.officialPublisherKey.publicKeyPem,
              publisher: this.deps.officialPublisherKey.publisher,
              official: true,
              revoked: false,
            })
            .onConflictDoNothing();
        }

        // ── 10. Lockout policy persistence (Req 6.6, 6.7; Setup Impact
        //        Registry #5 — resolves open-question-8). The policy row
        //        lives under the `__default__` site because that is the
        //        only site that exists at bootstrap, and the reader
        //        (`loadLockoutPolicyFromSettings` in login-guard) looks
        //        the row up by `key` alone — so this placement satisfies
        //        the instance-wide semantics without prejudging the
        //        multi-tenancy decision. If per-site policies land later,
        //        the reader is the single place to change. The canonical
        //        JSON also remains in the `setup_completed` audit entry
        //        (`metadata.policy`) for forensic replay.
        const policySettingsInsert = tx.insert(settings).values({
          siteId: DEFAULT_SITE_ID,
          key: 'login_security_policy',
          value: policyValue,
          scope: 'site',
        });
        if (typeof policySettingsInsert.onConflictDoUpdate === 'function') {
          await policySettingsInsert.onConflictDoUpdate({
            target: [settings.siteId, settings.key],
            set: { value: policyValue, updatedAt: new Date() },
          });
        } else {
          await policySettingsInsert;
        }

        const projectSettingsInsert = tx
          .insert(settings)
          .values({
            siteId: DEFAULT_SITE_ID,
            key: PROJECT_SETTINGS_KEY,
            value: projectValue,
            scope: 'site',
          });

        if (
          typeof projectSettingsInsert.onConflictDoUpdate === 'function'
        ) {
          await projectSettingsInsert.onConflictDoUpdate({
            target: [settings.siteId, settings.key],
            set: {
              value: projectValue,
              scope: 'site',
              updatedAt: new Date(),
            },
          });
        } else {
          await projectSettingsInsert;
        }

        // ── 11. Flip the singleton.
        await tx
          .update(systemState)
          .set({
            state: 'initialized',
            adminPath: normalizedPath,
            setupTokenHash: null,
            initializedAt: new Date(),
            updatedAt: new Date(),
          })
          .where(eq(systemState.id, 'singleton'));

        outcome = {
          ok: true,
          value: {
            user: {
              id: newUser.id,
              email: newUser.email,
              firstName: newUser.firstName,
              lastName: newUser.lastName,
            },
            adminPath: normalizedPath,
            backupCodes: plainBackupCodes,
            setupToken: null,
            invitedCount,
          },
        };
      });
    } catch (err) {
      if (err instanceof SetupAbort) {
        return { ok: false, error: err.error };
      }
      // Postgres unique-violation on system_state.admin_path or
      // users.is_bootstrap → translate to a user-facing code.
      const pgCode = pgErrorCode(err);
      if (pgCode === '23505') {
        // A second bootstrap admin is refused by the partial unique index
        // whatever the state machine thought (#732): the caller lost a race.
        if (pgConstraintName(err) === BOOTSTRAP_UNIQUE_CONSTRAINT) {
          return { ok: false, error: { code: 'SETUP_RACE_LOST' } };
        }
        if (isEmailIdentityConflict(err)) {
          return { ok: false, error: { code: 'EMAIL_IDENTITY_CONFLICT' } };
        }
        return { ok: false, error: { code: 'PATH_TAKEN' } };
      }
      // statement_timeout while waiting on the row lock → treat as
      // a concurrent run.
      if (pgCode === '57014') {
        return { ok: false, error: { code: 'SETUP_IN_PROGRESS' } };
      }
      return { ok: false, error: { code: 'INTERNAL', cause: err } };
    }

    if (!outcome) {
      return { ok: false, error: { code: 'INTERNAL' } };
    }

    // ── 14. Post-commit audit (Req 1.5, 15.1; task 11.2). Failures
    //        here MUST NOT roll back the setup — `AuditLogger.write` is
    //        best-effort + never-throws (task 11.1), emitting the
    //        structured `console.error` fallback if the DB write fails,
    //        so the worst case is a (replayable) missing row. We emit
    //        the companion events alongside the primary `setup_completed`
    //        because they are all consequences of THIS successful setup:
    //          - `bootstrap_admin_created` — the bootstrap admin row,
    //          - `admin_path_set`          — the Admin_Path was chosen,
    //          - `lockout_policy_updated`  — the policy was captured,
    //          - `setup_completed`         — the wizard finished.
    //        Metadata is minimal + masked: the Admin_Path is recorded
    //        only as its 8-char SHA-256 prefix (`adminPathHash`), never
    //        the raw path (it is a secret — design §7.3); the policy is
    //        the canonical JSON. No password/hash/token is in scope.
    if (outcome.ok) {
      if (this.deps.env) await finalizeSiteProvisioning(
        this.deps.db, this.deps.env, this.deps.runtime, DEFAULT_SITE_ID,
      ).catch(() => undefined);
      const audit = this.resolveAuditLogger();
      const adminPathHash = await sha256ShortHex(outcome.value.adminPath);
      const base = {
        actorEmail: outcome.value.user.email,
        ip: ctx.ip ?? null,
        userAgent: ctx.userAgent ?? null,
        requestId: ctx.requestId ?? null,
      };

      // The four events are independent + best-effort, so we fire them
      // concurrently rather than serially — `AuditLogger.write` never
      // throws, so `Promise.all` can't reject, and parallelism keeps the
      // post-commit block off the request's critical path.
      await Promise.all([
        audit.write({
          ...base,
          event: 'bootstrap_admin_created',
          targetEmail: outcome.value.user.email,
          metadata: { userId: outcome.value.user.id },
        }),
        audit.write({
          ...base,
          event: 'admin_path_set',
          targetEmail: outcome.value.user.email,
          metadata: { adminPathHash },
        }),
        audit.write({
          ...base,
          event: 'lockout_policy_updated',
          targetEmail: outcome.value.user.email,
          metadata: { policy: policyValue },
        }),
        audit.write({
          ...base,
          event: 'setup_completed',
          targetEmail: outcome.value.user.email,
          metadata: { adminPathHash, policy: policyValue, emailIdentityMode },
        }),
        // One `user_invited` entry per teammate created in this run. Same
        // best-effort guarantees as the events above (never throws).
        ...normalizedInvites.map((invite) =>
          audit.write({
            ...base,
            event: 'user_invited',
            targetEmail: invite.email,
            metadata: { role: invite.role },
          }),
        ),
      ]);
    }

    return outcome;
  }

  // ── helpers ───────────────────────────────────────────────────────────

  /**
   * Resolve the {@link AuditLogger} to use for the post-commit setup
   * events. Honours an injected `audit` dep (tests pass a spy); falls
   * back to a real `new AuditLogger({ db })` bound to the same
   * per-request client — preserving the production behaviour the former
   * `auditWriter ?? makeFallbackAuditWriter()` default provided, now
   * through the secret-masking, budget-bounded, never-throwing logger
   * (task 11.1).
   */
  /** Bindings on Workers; `process.env` on Node, where `deps.env` may be absent. */
  private adminMfaEnv(): Readonly<Record<string, unknown>> {
    const bindings = (this.deps.env ?? {}) as unknown as Record<string, unknown>;
    const proc = typeof process !== 'undefined' ? (process.env as Record<string, unknown>) : {};
    return { ...proc, ...bindings };
  }

  private resolveAuditLogger(): AuditLoggerLike {
    return this.deps.audit ?? new AuditLogger({ db: this.deps.db });
  }


}

// ── internal helpers ────────────────────────────────────────────────────

class SetupAbort extends Error {
  readonly error: SetupServiceError;
  constructor(error: SetupServiceError) {
    super(error.code);
    this.error = error;
  }
}

const EMAIL_REGEX =
  /^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/;

type NormalizeInvitesResult =
  | { ok: true; value: ReadonlyArray<SetupCompleteInvite> }
  | {
      ok: false;
      issues: Array<{ path: Array<string>; message: string }>;
    };

/**
 * Validate + normalise the optional invite list.
 *
 * - lowercases every email so de-duplication and the admin-collision check
 *   are case-insensitive (emails are matched against `users.email` later);
 * - drops exact duplicate emails (first occurrence wins, keeping its role);
 * - rejects any invite whose email equals the bootstrap admin's — that
 *   account is created on its own and owns the only `is_bootstrap` row, so
 *   inviting the same address would create a conflicting second user.
 *
 * Defensive: the route layer already runs Zod (email format + role enum),
 * but the service re-checks so a direct service caller (tests, future
 * internal callers) can't bypass the rules.
 */
function normalizeInvites(
  invites: ReadonlyArray<SetupCompleteInvite> | undefined,
  adminEmail: string,
  mode: EmailIdentityMode = 'exact',
): NormalizeInvitesResult {
  if (!invites || invites.length === 0) {
    return { ok: true, value: [] };
  }

  const issues: Array<{ path: Array<string>; message: string }> = [];
  // Compare on the account key for the chosen mode (#794): under `root`, an
  // alias of the admin or of an earlier invite is the same account.
  const adminKey = canonicalEmail(adminEmail, mode);
  const seen = new Set<string>();
  const value: SetupCompleteInvite[] = [];

  invites.forEach((invite, index) => {
    const email = invite.email.trim().toLowerCase();
    if (!EMAIL_REGEX.test(email)) {
      issues.push({ path: ['invites', String(index), 'email'], message: 'invalid email' });
      return;
    }
    if (!(SETUP_INVITE_ROLES as ReadonlyArray<string>).includes(invite.role)) {
      issues.push({ path: ['invites', String(index), 'role'], message: 'invalid role' });
      return;
    }
    const key = canonicalEmail(email, mode);
    if (key === adminKey) {
      issues.push({
        path: ['invites', String(index), 'email'],
        message: 'cannot invite the admin email',
      });
      return;
    }
    if (seen.has(key)) {
      // Silently drop later duplicates rather than erroring — the wizard may
      // submit the same row twice; first one wins.
      return;
    }
    seen.add(key);
    value.push({ email, role: invite.role });
  });

  if (issues.length > 0) {
    return { ok: false, issues };
  }
  return { ok: true, value };
}

/**
 * Mixed-class character set for the Req 3.3 password rules. The wizard
 * already enforces this client-side via Zod (`apps/studio/src/modules/
 * setup/schemas/account.ts`), but the service re-checks defensively so
 * a misbehaving client can't bypass the rule.
 */
const PASSWORD_SPECIAL_CHARS = /[!@#$%^&*()\-_=+\[\]{};:,.?\/]/;

function validateAccount(
  account: SetupCompleteAccount,
): Array<{ path: Array<string>; message: string }> {
  const issues: Array<{ path: Array<string>; message: string }> = [];
  if (typeof account.email !== 'string' || !EMAIL_REGEX.test(account.email)) {
    issues.push({ path: ['account', 'email'], message: 'invalid email' });
  }
  if (typeof account.password !== 'string' || account.password.length < 12) {
    issues.push({
      path: ['account', 'password'],
      message: 'password must be at least 12 characters',
    });
  } else {
    // Req 3.3 — must contain at least one lowercase, uppercase, digit,
    // and special character.
    const pwd = account.password;
    if (!/[a-z]/.test(pwd)) {
      issues.push({
        path: ['account', 'password'],
        message: 'password must contain a lowercase letter',
      });
    }
    if (!/[A-Z]/.test(pwd)) {
      issues.push({
        path: ['account', 'password'],
        message: 'password must contain an uppercase letter',
      });
    }
    if (!/\d/.test(pwd)) {
      issues.push({
        path: ['account', 'password'],
        message: 'password must contain a digit',
      });
    }
    if (!PASSWORD_SPECIAL_CHARS.test(pwd)) {
      issues.push({
        path: ['account', 'password'],
        message: 'password must contain a special character',
      });
    }
  }
  if (typeof account.firstName !== 'string' || account.firstName.trim().length === 0) {
    issues.push({ path: ['account', 'firstName'], message: 'required' });
  }
  if (typeof account.lastName !== 'string' || account.lastName.trim().length === 0) {
    issues.push({ path: ['account', 'lastName'], message: 'required' });
  }
  return issues;
}

function validateProject(project: SetupCompleteProject | undefined):
  | { ok: true; value: NormalizedProjectConfiguration }
  | {
      ok: false;
      issues: Array<{ path: Array<string>; message: string }>;
    } {
  if (!project) {
    return {
      ok: true,
      value: {
        defaultLanguage: 'en',
        siteUrl: null,
        displayTitle: 'LumiBase',
        theme: null,
      },
    };
  }

  const issues: Array<{ path: Array<string>; message: string }> = [];
  const defaultLanguage = project.defaultLanguage.trim();
  if (!/^[a-z]{2,3}(-[A-Z]{2})?$/.test(defaultLanguage)) {
    issues.push({
      path: ['project', 'defaultLanguage'],
      message: 'invalid language tag',
    });
  }

  let siteUrl = '';
  try {
    const url = new URL(project.siteUrl.trim());
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      issues.push({
        path: ['project', 'siteUrl'],
        message: 'site URL must use http or https',
      });
    }
    url.hash = '';
    if (url.pathname === '/') {
      url.pathname = '';
    } else {
      url.pathname = url.pathname.replace(/\/+$/, '');
    }
    siteUrl = url.toString().replace(/\/$/, '');
  } catch {
    issues.push({ path: ['project', 'siteUrl'], message: 'invalid URL' });
  }

  const displayTitle = project.displayTitle
    .replace(/[\u0000-\u001F\u007F]/g, '')
    .trim();
  if (displayTitle.length < 2 || displayTitle.length > 80) {
    issues.push({
      path: ['project', 'displayTitle'],
      message: 'display title must be 2-80 characters',
    });
  }

  if (issues.length > 0) {
    return { ok: false, issues };
  }

  return {
    ok: true,
    value: {
      defaultLanguage,
      siteUrl,
      displayTitle,
      theme: null,
    },
  };
}

function generateBackupCode(): string {
  // Draw characters from the alphabet using rejection sampling so the
  // distribution is uniform (no modulo bias).
  const alphabetLen = BACKUP_CODE_ALPHABET.length;
  const unbiasedUpperBound = Math.floor(256 / alphabetLen) * alphabetLen;
  let raw = '';

  while (raw.length < 16) {
    const buf = crypto.getRandomValues(new Uint8Array(16));
    for (let i = 0; i < buf.length && raw.length < 16; i++) {
      const byte = buf[i]!;
      if (byte >= unbiasedUpperBound) continue;
      raw += BACKUP_CODE_ALPHABET[byte % alphabetLen];
    }
  }

  return `${raw.slice(0, 8)}-${raw.slice(8, 16)}`;
}

/**
 * Default {@link BackupCodesPersister}: inserts one
 * `admin_backup_codes` row per pre-hashed backup code, all on the
 * supplied transaction handle so the writes are atomic with the rest
 * of `SetupService.complete()`. `id`/`createdAt` use their schema
 * defaults; `usedAt`/`usedFromIp` stay NULL (a freshly minted code is
 * spendable until redeemed — Req 14.2). When the array is empty the
 * insert is skipped so we never issue a zero-row `VALUES ()`.
 *
 * Exported so unit tests can exercise the row shape against a fake `tx`
 * without standing up Postgres.
 */
export const defaultBackupCodesPersister: BackupCodesPersister = async (
  { userId, hashes },
  tx,
) => {
  if (hashes.length === 0) return;
  const rows = hashes.map((codeHash) => ({ userId, codeHash }));
  await tx.insert(adminBackupCodes).values(rows);
};

function defaultGeoipProbe(): boolean {
  try {
    // Lazy require so Cloudflare Workers builds don't drag node:fs in.
    // eslint-disable-next-line @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires
    const fs = require('node:fs') as typeof import('node:fs');
    return fs.existsSync(DEFAULT_GEOIP_PATH);
  } catch {
    return false;
  }
}

function pgErrorCode(err: unknown): string | undefined {
  return pgErrorField(err, 'code');
}

function pgConstraintName(err: unknown): string | undefined {
  return pgErrorField(err, 'constraint_name');
}

/**
 * Read a Postgres error field, following `cause` (drizzle wraps the driver
 * error in a `DrizzleQueryError`, so the SQLSTATE can sit one level down).
 */
function pgErrorField(err: unknown, field: 'code' | 'constraint_name'): string | undefined {
  for (let e: unknown = err, depth = 0; typeof e === 'object' && e !== null && depth < 4; depth += 1) {
    const value = (e as Record<string, unknown>)[field];
    if (typeof value === 'string') return value;
    e = (e as { cause?: unknown }).cause;
  }
  return undefined;
}

async function sha256ShortHex(input: string): Promise<string> {
  const enc = new TextEncoder().encode(input);
  const digest = await crypto.subtle.digest('SHA-256', enc);
  const view = new Uint8Array(digest);
  let hex = '';
  for (let i = 0; i < 8; i++) hex += view[i]!.toString(16).padStart(2, '0');
  return hex;
}
