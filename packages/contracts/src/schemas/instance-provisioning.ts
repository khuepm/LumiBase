import { z } from 'zod';
import { DomainCreateSchema } from './domain';
import { OrganizationCreateSchema } from './organizations';

/**
 * `POST /api/v1/instance/organizations` (#1108, ADR-013 §6): create one
 * organization with its first site and owner. Strict on purpose — an unknown
 * field is a client bug, and the payload is fingerprinted for idempotency.
 */
export const InstanceOrganizationProvisionSchema = z.strictObject({
  organization: OrganizationCreateSchema,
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
