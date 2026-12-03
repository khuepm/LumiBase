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
import { instanceProvisionings, type Database } from '@lumibase/database';
import type {
  InstanceOrganizationProvisionInput,
  InstanceOrganizationProvisionResult,
} from '@lumibase/contracts';
import { eq, sql } from 'drizzle-orm';
import { nanoid } from 'nanoid';
import { AuditLogger } from '../audit/logger';
import { findOrCreateInvitedAccount } from '../email-identity/invite';
import { emailLookup, isEmailIdentityConflict } from '../email-identity/service';
import { createOrganizationWithOwner } from '../../services/organization-operations';
import { provisionSite, SiteProvisioningConflict } from '../../services/site-provisioning';
import { activeSubdomainValues, insertSiteDomain, isSiteDomainTaken } from '../../services/domains/site-domain-rows';

export const INSTANCE_PROVISION_AUDIT_EVENT = 'instance_organization_provisioned';

export type ProvisionRefusalCode =
  | 'IDEMPOTENCY_KEY_REUSED'
  | 'ORGANIZATION_SLUG_TAKEN'
  | 'SITE_ID_TAKEN'
  | 'DOMAIN_TAKEN'
  | 'OWNER_NOT_ELIGIBLE'
  | 'CONFLICT';

const REFUSALS: Record<ProvisionRefusalCode, { status: 409 | 422; message: string }> = {
  IDEMPOTENCY_KEY_REUSED: { status: 422, message: 'This Idempotency-Key was already used with a different payload.' },
  ORGANIZATION_SLUG_TAKEN: { status: 409, message: 'An organization with this slug already exists.' },
  SITE_ID_TAKEN: { status: 409, message: 'A site with this id already exists.' },
  DOMAIN_TAKEN: { status: 409, message: 'That subdomain is already in use.' },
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

export type ProvisionOutcome =
  | {
      readonly ok: true;
      /** `false` when the receipt of an earlier request with this key was returned. */
      readonly created: boolean;
      readonly status: number;
      readonly result: InstanceOrganizationProvisionResult;
    }
  | { readonly ok: false; readonly status: 409 | 422; readonly code: ProvisionRefusalCode; readonly message: string };

export interface ProvisionRequest {
  readonly input: InstanceOrganizationProvisionInput;
  readonly idempotencyKey: string;
  /** Non-secret credential identifier (`instanceCredentialFingerprint`). Never the credential. */
  readonly credentialFingerprint: string;
  /** Suffix a subdomain label expands under (`LUMIBASE_FREE_DOMAIN_SUFFIX`). */
  readonly freeDomainSuffix: string;
  readonly ip?: string | null;
  readonly userAgent?: string | null;
  readonly requestId?: string | null;
}

/**
 * sha256 over the validated payload in a fixed field order: the same logical
 * request always yields the same fingerprint, whatever the key order or
 * whitespace of the JSON the client sent.
 */
export async function provisioningFingerprint(input: InstanceOrganizationProvisionInput): Promise<string> {
  const canonical = JSON.stringify([
    input.organization.slug, input.organization.name,
    input.site.id ?? null, input.site.name,
    input.owner.email,
    input.subdomain ?? null,
    input.inviteOrigin ?? null,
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

type Attempt = { created: boolean; status: number; result: InstanceOrganizationProvisionResult };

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
      return {
        created: false,
        status: receipt.responseStatus,
        result: receipt.response as InstanceOrganizationProvisionResult,
      };
    }

    const { where } = await emailLookup(tx, input.owner.email);
    const account = await findOrCreateInvitedAccount(tx, input.owner.email, where);
    // A linked account must be one that can actually act as an owner. The
    // mailbox rule is #856 (never bind an address nobody proved); a suspended
    // account would hold an owner role it cannot exercise.
    if (!account.ok || (account.user.status !== 'active' && account.user.status !== 'invited')) {
      throw new ProvisionRefusal('OWNER_NOT_ELIGIBLE');
    }
    const owner = account.user;

    const organization = await createOrganizationWithOwner(tx, input.organization, owner.id);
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
    await new AuditLogger({ db: tx as never, siteId: null }).write({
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
    return { created: true, status: 201, result };
  });
}

function refusalFor(err: unknown): ProvisionRefusalCode | 'retry' | null {
  if (err instanceof ProvisionRefusal) return err.code;
  if (err instanceof SiteProvisioningConflict) return 'SITE_ID_TAKEN';
  if (isSiteDomainTaken(err)) return 'DOMAIN_TAKEN';
  // Another request created the owner account, or took this key, between our
  // read and our insert. A second attempt finds the row.
  if (isEmailIdentityConflict(err)) return 'retry';
  if (pgField(err, 'code') !== '23505') return null;
  if (pgField(err, 'constraint_name') === 'instance_provisionings_key_unique') return 'retry';
  if (pgField(err, 'table_name') === 'lumibase_organizations') return 'ORGANIZATION_SLUG_TAKEN';
  return 'CONFLICT';
}

/**
 * Create the organization, or return the receipt of the request that already
 * did. Concurrent requests for one slug: the unique index on
 * `organizations.slug` lets exactly one transaction commit; the others roll
 * back completely and get `ORGANIZATION_SLUG_TAKEN`.
 */
export async function provisionOrganization(db: Database, req: ProvisionRequest): Promise<ProvisionOutcome> {
  const fingerprint = await provisioningFingerprint(req.input);
  for (let tries = 0; ; tries += 1) {
    try {
      return { ok: true, ...(await attempt(db, req, fingerprint)) };
    } catch (err) {
      const refusal = refusalFor(err);
      if (refusal === null) throw err;
      if (refusal === 'retry' && tries < 1) continue;
      const code = refusal === 'retry' ? 'CONFLICT' : refusal;
      return { ok: false, code, ...REFUSALS[code] };
    }
  }
}
