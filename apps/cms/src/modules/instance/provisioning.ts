/**
 * Instance-plane provisioning of an organization with its first site (#1108,
 * ADR-013 §6 amendment).
 *
 * One transaction on the system connection creates (or links) the owner
 * account, the organization, the owner membership, the first site with its
 * roles, the optional free subdomain, the audit row and the idempotency
 * receipt. Either all of it commits or none of it does.
 *
 * Every write goes through the service the rest of the product uses for that
 * table (`findOrCreateInvitedAccount`, `createOrganizationWithOwner`,
 * `provisionSite`, `insertSiteDomain`, `AuditLogger`), so identity rules,
 * role seeding and audit shape stay in one place. Effects that leave the
 * database (cache purge, host mapping, invite email) are the caller's job,
 * after the commit.
 */
import { instanceProvisionings, organizations, siteDomains, sites, type Database } from '@lumibase/database';
import {
  organizationSlugFromName,
  type InstanceOrganizationProvisionInput,
  type InstanceOrganizationProvisionResult,
} from '@lumibase/contracts';
import { and, eq, sql } from 'drizzle-orm';
import { customAlphabet, nanoid } from 'nanoid';
import { AuditLogger } from '../audit/logger';
import { findOrCreateInvitedAccount } from '../email-identity/invite';
import { emailLookup, isEmailIdentityConflict } from '../email-identity/service';
import { DEFAULT_IDENTITY_POOL_ID } from '../../services/auth/identity-pool';
import { createOrganizationWithOwner } from '../../services/organization-operations';
import { provisionSite, SiteProvisioningConflict } from '../../services/site-provisioning';
import { activeSubdomainValues, insertSiteDomain, isSiteDomainTaken } from '../../services/domains/site-domain-rows';
import { isPlatformHost, type PlatformHostEnv } from '../../services/domains/platform-hosts';

export const INSTANCE_PROVISION_AUDIT_EVENT = 'instance_organization_provisioned';

export type ProvisionRefusalCode =
  | 'IDEMPOTENCY_KEY_REUSED'
  | 'ORGANIZATION_SLUG_TAKEN'
  | 'SITE_ID_TAKEN'
  | 'DOMAIN_TAKEN'
  | 'DOMAIN_RESERVED'
  | 'OWNER_NOT_ELIGIBLE'
  | 'CONFLICT';

const REFUSALS: Record<ProvisionRefusalCode, { status: 409 | 422; message: string }> = {
  IDEMPOTENCY_KEY_REUSED: { status: 422, message: 'This Idempotency-Key was already used with a different payload.' },
  ORGANIZATION_SLUG_TAKEN: { status: 409, message: 'An organization with this slug already exists.' },
  SITE_ID_TAKEN: { status: 409, message: 'A site with this id already exists.' },
  DOMAIN_TAKEN: { status: 409, message: 'That subdomain is already in use.' },
  DOMAIN_RESERVED: { status: 409, message: 'That domain is reserved for the platform.' },
  OWNER_NOT_ELIGIBLE: {
    status: 409,
    message: 'An account with this email exists but cannot be made an owner: its mailbox is not verified or the account is not active.',
  },
  CONFLICT: { status: 409, message: 'The request conflicts with a concurrent change. Retry with the same Idempotency-Key.' },
};

class ProvisionRefusal extends Error {
  constructor(readonly code: ProvisionRefusalCode) {
    super(code);
  }
}

/**
 * Which post-commit effects may run for this outcome. On a fresh creation both
 * hold (`hostMapping` only with a subdomain). On a replay they are re-derived
 * from the current rows, not from the receipt: the receipt is a snapshot, and
 * the site may since have been deleted or the hostname released and given to
 * another site. Repairing from a stale snapshot would point the host cache at
 * a site that no longer owns the hostname.
 */
export interface ProvisionEffects {
  /** The site still exists in the organization the receipt names. */
  readonly site: boolean;
  /** The receipt's subdomain row still exists, is active and maps its hostname to that site. */
  readonly hostMapping: boolean;
}

export type ProvisionOutcome =
  | {
      readonly ok: true;
      /** `false` when the receipt of an earlier request with this key was returned. */
      readonly created: boolean;
      readonly status: number;
      readonly result: InstanceOrganizationProvisionResult;
      readonly effects: ProvisionEffects;
    }
  | { readonly ok: false; readonly status: 409 | 422; readonly code: ProvisionRefusalCode; readonly message: string };

export interface ProvisionRequest {
  readonly input: InstanceOrganizationProvisionInput;
  readonly idempotencyKey: string;
  /** Non-secret credential identifier (`instanceCredentialFingerprint`). Never the credential. */
  readonly credentialFingerprint: string;
  /** Suffix a subdomain label expands under (`LUMIBASE_FREE_DOMAIN_SUFFIX`). */
  readonly freeDomainSuffix: string;
  /**
   * The instance's own hosts (`LUMIBASE_PUBLIC_URL`, `LUMIBASE_STUDIO_URL`, the
   * free suffix): a subdomain that lands on one is refused, as in `POST /domains`.
   */
  readonly platformHosts?: PlatformHostEnv;
  readonly ip?: string | null;
  readonly userAgent?: string | null;
  readonly requestId?: string | null;
}

/**
 * sha256 over the validated payload in a fixed field order: the same logical
 * request always yields the same fingerprint, whatever the key order or
 * whitespace of the JSON the client sent.
 *
 * `inviteOrigin` is deliberately left out: it changes nothing that is stored,
 * only where the post-commit invite link points. A client may replay the key
 * with another (or no) origin, e.g. to resend the invite, without a 422.
 */
export async function provisioningFingerprint(input: InstanceOrganizationProvisionInput): Promise<string> {
  const canonical = JSON.stringify([
    input.organization.slug ?? null, input.organization.name,
    input.site.id ?? null, input.site.name,
    input.owner.email,
    input.subdomain ?? null,
  ]);
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonical));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

function pgField(err: unknown, field: 'code' | 'constraint_name' | 'table_name'): string | undefined {
  for (let e: unknown = err, depth = 0; e && typeof e === 'object' && depth < 4; depth += 1) {
    const value = (e as Record<string, unknown>)[field];
    if (value !== undefined) return String(value);
    e = (e as { cause?: unknown }).cause;
  }
  return undefined;
}

type Attempt = { created: boolean; status: number; result: InstanceOrganizationProvisionResult; effects: ProvisionEffects };

type ReadDb = Pick<Database, 'select'>;

/** Lowercase so a suffixed slug still matches the slug rule. */
const slugSuffix = customAlphabet('abcdefghijklmnopqrstuvwxyz0123456789', 6);

/**
 * Slug for a request that sent none: the one derived from the name when it
 * is free, else that base with a random suffix (`acme-k3x9q2`). A name with
 * nothing usable, or one whose slug is reserved, gets `org-<suffix>`. The read
 * is only a hint: two requests can still pick the same free base, and the
 * unique index then lets one commit while the other is retried with a fresh
 * suffix ({@link provisionOrganization}).
 */
async function derivedSlug(db: ReadDb, name: string): Promise<string> {
  const base = organizationSlugFromName(name);
  if (base) {
    const [taken] = await db.select({ id: organizations.id }).from(organizations)
      .where(eq(organizations.slug, base)).limit(1);
    if (!taken) return base;
  }
  return `${base ?? 'org'}-${slugSuffix()}`;
}

/** Re-derive, from the current rows, which repairs a replay of `result` may still perform. */
async function replayEffects(db: ReadDb, result: InstanceOrganizationProvisionResult): Promise<ProvisionEffects> {
  const [site] = await db.select({ id: sites.id }).from(sites)
    .where(and(eq(sites.id, result.site.id), eq(sites.organizationId, result.organization.id))).limit(1);
  if (!site) return { site: false, hostMapping: false };
  if (!result.subdomain) return { site: true, hostMapping: false };
  const [domain] = await db.select({ id: siteDomains.id }).from(siteDomains).where(and(
    eq(siteDomains.id, result.subdomain.id),
    eq(siteDomains.siteId, result.site.id),
    eq(siteDomains.hostname, result.subdomain.hostname),
    eq(siteDomains.status, 'active'),
  )).limit(1);
  return { site: true, hostMapping: domain !== undefined };
}

async function attempt(db: Database, req: ProvisionRequest, fingerprint: string): Promise<Attempt> {
  const { input } = req;
  return db.transaction(async (tx) => {
    // Serialize requests that carry the same key: the second one waits here
    // until the first commits or rolls back, then sees its receipt (or none).
    // Transaction-scoped, so it is released with the transaction and works
    // behind a transaction pooler.
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`lumibase:instance-provisioning:${req.idempotencyKey}`}, 0))`);
    const [receipt] = await tx.select().from(instanceProvisionings)
      .where(eq(instanceProvisionings.idempotencyKey, req.idempotencyKey)).limit(1);
    if (receipt) {
      if (receipt.fingerprint !== fingerprint) throw new ProvisionRefusal('IDEMPOTENCY_KEY_REUSED');
      const result = receipt.response as InstanceOrganizationProvisionResult;
      return { created: false, status: receipt.responseStatus, result, effects: await replayEffects(tx, result) };
    }

    // Same rule as `POST /domains`: a site never claims a host the platform
    // serves itself (a self-hosted `cms.<suffix>` is not a reserved label).
    if (input.subdomain && isPlatformHost(`${input.subdomain}.${req.freeDomainSuffix}`, req.platformHosts)) {
      throw new ProvisionRefusal('DOMAIN_RESERVED');
    }

    // An organization owner is staff: the instance's default identity pool
    // (#1202), never a site's end-user pool.
    const { where } = await emailLookup(tx, input.owner.email, DEFAULT_IDENTITY_POOL_ID);
    const account = await findOrCreateInvitedAccount(tx, input.owner.email, where, DEFAULT_IDENTITY_POOL_ID);
    // A linked account must be one that can actually act as an owner. The
    // mailbox rule is #856 (never bind an address nobody proved); a suspended
    // account would hold an owner role it cannot exercise.
    if (!account.ok || (account.user.status !== 'active' && account.user.status !== 'invited')) {
      throw new ProvisionRefusal('OWNER_NOT_ELIGIBLE');
    }
    const owner = account.user;

    const slug = input.organization.slug ?? await derivedSlug(tx, input.organization.name);
    const organization = await createOrganizationWithOwner(tx, { name: input.organization.name, slug }, owner.id);
    const { site } = await provisionSite(tx, {
      id: input.site.id, name: input.site.name, organizationId: organization.id, creatorUserId: owner.id,
    });
    const domain = input.subdomain
      ? await insertSiteDomain(tx, activeSubdomainValues(site.id, `${input.subdomain}.${req.freeDomainSuffix}`))
      : undefined;
    if (input.subdomain && !domain) throw new Error('instance provisioning: subdomain insert returned no row');

    const result: InstanceOrganizationProvisionResult = {
      organization: { id: organization.id, slug: organization.slug, name: organization.name },
      site: { id: site.id, name: site.name },
      owner: { userId: owner.id, email: owner.email, role: 'owner', created: account.created },
      subdomain: domain ? { id: domain.id, hostname: domain.hostname } : null,
    };
    const provisioningId = nanoid();

    // Audited in the same transaction: a provisioning that committed always
    // has its audit row. `AuditLogger.write` never throws, so a failed insert
    // leaves the transaction aborted and the receipt insert below — the last
    // statement — fails, rolling everything back. `siteId: null` because the
    // actor is the instance, not a tenant (same as `organization_mutation`).
    await new AuditLogger({ db: tx, siteId: null }).write({
      event: INSTANCE_PROVISION_AUDIT_EVENT,
      targetEmail: owner.email,
      ip: req.ip ?? null,
      userAgent: req.userAgent ?? null,
      requestId: req.requestId ?? null,
      metadata: {
        organizationId: organization.id,
        organizationSlug: organization.slug,
        siteId: site.id,
        ownerUserId: owner.id,
        ownerCreated: account.created,
        subdomain: domain?.hostname ?? null,
        provisioningId,
        via: 'instance',
        credential: 'instance_token',
        credentialFingerprint: req.credentialFingerprint,
      },
    });

    await tx.insert(instanceProvisionings).values({
      id: provisioningId,
      idempotencyKey: req.idempotencyKey,
      fingerprint,
      organizationId: organization.id,
      siteId: site.id,
      ownerUserId: owner.id,
      credentialFingerprint: req.credentialFingerprint,
      responseStatus: 201,
      response: result,
    });
    return { created: true, status: 201, result, effects: { site: true, hostMapping: domain !== undefined } };
  });
}

function refusalFor(err: unknown, slugDerived: boolean): ProvisionRefusalCode | 'retry' | null {
  if (err instanceof ProvisionRefusal) return err.code;
  if (err instanceof SiteProvisioningConflict) return 'SITE_ID_TAKEN';
  if (isSiteDomainTaken(err)) return 'DOMAIN_TAKEN';
  // Another request created the owner account, or took this key, between our
  // read and our insert. A second attempt finds the row.
  if (isEmailIdentityConflict(err)) return 'retry';
  if (pgField(err, 'code') !== '23505') return null;
  if (pgField(err, 'constraint_name') === 'instance_provisionings_key_unique') return 'retry';
  // A slug the caller chose is used exactly; one the server derived lost a
  // race for its base and is retried with a suffix.
  if (pgField(err, 'table_name') === 'lumibase_organizations') return slugDerived ? 'retry' : 'ORGANIZATION_SLUG_TAKEN';
  return 'CONFLICT';
}

/** Second and third attempts; each re-reads, so a lost race resolves on the next try. */
const MAX_RETRIES = 2;

/**
 * Create the organization, or return the receipt of the request that already
 * did. Concurrent requests for one slug: the unique index on
 * `organizations.slug` lets exactly one transaction commit; the others roll
 * back completely and get `ORGANIZATION_SLUG_TAKEN`. Without a caller-chosen
 * slug, the loser is retried with a suffixed slug instead.
 */
export async function provisionOrganization(db: Database, req: ProvisionRequest): Promise<ProvisionOutcome> {
  const fingerprint = await provisioningFingerprint(req.input);
  for (let tries = 0; ; tries += 1) {
    try {
      return { ok: true, ...(await attempt(db, req, fingerprint)) };
    } catch (err) {
      const refusal = refusalFor(err, req.input.organization.slug === undefined);
      if (refusal === null) throw err;
      if (refusal === 'retry' && tries < MAX_RETRIES) continue;
      const code = refusal === 'retry' ? 'CONFLICT' : refusal;
      return { ok: false, code, ...REFUSALS[code] };
    }
  }
}
