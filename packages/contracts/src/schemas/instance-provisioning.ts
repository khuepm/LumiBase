import { z } from 'zod';
import { DomainCreateSchema, RESERVED_SUBDOMAIN_LABELS } from './domain';

/**
 * Organization slugs the instance plane refuses (#1108). A provisioned
 * organization is usually named by its owner at signup, and its slug ends up
 * in URLs and in operator tooling, so it may not impersonate the platform:
 * every reserved free-subdomain label, plus the names the product itself
 * uses for organizations and routes. `default` is the bootstrap organization.
 */
export const RESERVED_ORGANIZATION_SLUGS: readonly string[] = Object.freeze([
  ...RESERVED_SUBDOMAIN_LABELS,
  'default', 'instance', 'lumibase', 'new', 'null', 'org', 'orgs', 'organization', 'organizations',
  'owner', 'platform', 'settings', 'setup', 'signup', 'site', 'sites', 'system', 'undefined',
]);

/** True when `slug` is reserved for the platform. */
export function isReservedOrganizationSlug(slug: string): boolean {
  return RESERVED_ORGANIZATION_SLUGS.includes(slug.trim().toLowerCase());
}

/** Same character rule as `POST /orgs`: lowercase letters, digits, `-`, `_`; starts with a letter or digit. */
const ORGANIZATION_SLUG = /^[a-z0-9][a-z0-9_-]*$/;

/**
 * Slug derived from an organization name when the caller sends none:
 * accents folded (`Công ty Đà Lạt` → `cong-ty-da-lat`), anything else that is
 * not a letter or digit becomes one `-`, at most 48 characters so a
 * collision suffix still fits in 64. `null` when nothing usable is left, or
 * the result is reserved; the server then uses `org`, with a suffix.
 */
export function organizationSlugFromName(name: string): string | null {
  const folded = name
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[đĐ]/g, 'd')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .slice(0, 48)
    .replace(/^-+|-+$/g, '');
  return folded && ORGANIZATION_SLUG.test(folded) && !isReservedOrganizationSlug(folded) ? folded : null;
}

/**
 * `POST /api/v1/instance/organizations` (#1108, ADR-013 §6): create one
 * organization with its first site and owner. Strict on purpose — an unknown
 * field is a client bug, and the payload is fingerprinted for idempotency.
 */
export const InstanceOrganizationProvisionSchema = z.strictObject({
  organization: z.strictObject({
    name: z.string().trim().min(1).max(255),
    /**
     * Optional. When omitted the server derives one from `name`
     * ({@link organizationSlugFromName}) and adds a short random suffix if it
     * is taken. When sent it is used exactly, never suffixed: taken → 409.
     */
    slug: z.string().min(1).max(64)
      .regex(ORGANIZATION_SLUG, 'Use lowercase letters, numbers, "-" and "_", starting with a letter or number.')
      .refine((v) => !isReservedOrganizationSlug(v), { message: 'This slug is reserved. Choose another one.' })
      .optional(),
  }),
  site: z.strictObject({
    /** Site id; generated when omitted. */
    id: z.string().min(1).max(64).regex(/^[A-Za-z0-9_-]+$/).optional(),
    name: z.string().trim().min(1).max(255),
  }),
  owner: z.strictObject({
    email: z.email().max(254).transform((v) => v.toLowerCase()),
  }),
  /** Bare DNS label for a free subdomain of the first site (same rule as `POST /domains`). */
  subdomain: z.string().trim().toLowerCase().min(1).max(63)
    .refine((v) => DomainCreateSchema.safeParse({ kind: 'subdomain', hostname: v }).success,
      'Enter a single label like "acme" (letters, numbers, hyphens).')
    .optional(),
  /**
   * Studio origin for the owner's accept-invite link. Used only when it is an
   * origin the instance already trusts; otherwise no invite email is sent.
   */
  inviteOrigin: z.url().max(2048).optional(),
});
export type InstanceOrganizationProvisionInput = z.infer<typeof InstanceOrganizationProvisionSchema>;

/** Result of a provisioning; identical on replay. Ids and names only. */
export interface InstanceOrganizationProvisionResult {
  organization: { id: string; slug: string; name: string };
  site: { id: string; name: string };
  owner: { userId: string; email: string; role: 'owner'; created: boolean };
  subdomain: { id: string; hostname: string } | null;
}
