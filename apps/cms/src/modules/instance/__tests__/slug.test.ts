/**
 * Organization slug rules of the instance plane (#1108): optional,
 * validated, and never one the platform reserves.
 */
import {
  InstanceOrganizationProvisionSchema,
  RESERVED_ORGANIZATION_SLUGS,
  RESERVED_SUBDOMAIN_LABELS,
  isReservedOrganizationSlug,
  organizationSlugFromName,
} from '@lumibase/contracts';
import { describe, expect, it } from 'vitest';

const base = { site: { name: 'Acme' }, owner: { email: 'owner@example.test' } };
const parse = (organization: Record<string, unknown>) =>
  InstanceOrganizationProvisionSchema.safeParse({ ...base, organization });

describe('instance plane — organization slug', () => {
  it('is optional: a payload with only a name is valid', () => {
    const parsed = parse({ name: 'Acme' });
    expect(parsed.success).toBe(true);
    expect(parsed.data?.organization.slug).toBeUndefined();
  });

  it('accepts a caller-chosen slug that follows the rule', () => {
    for (const slug of ['acme', 'acme-2', 'a_b', '9lives']) expect(parse({ name: 'A', slug }).success, slug).toBe(true);
  });

  it('rejects a slug that breaks the character rule or is too long', () => {
    for (const slug of ['', 'Acme', '-acme', '_acme', 'ac me', 'acmé', 'a.b', 'a'.repeat(65)]) {
      expect(parse({ name: 'A', slug }).success, slug).toBe(false);
    }
  });

  it('rejects every reserved slug, including all reserved subdomain labels', () => {
    for (const slug of RESERVED_SUBDOMAIN_LABELS) expect(isReservedOrganizationSlug(slug), slug).toBe(true);
    for (const slug of RESERVED_ORGANIZATION_SLUGS) {
      const parsed = parse({ name: 'A', slug });
      expect(parsed.success, slug).toBe(false);
      expect(parsed.error?.issues[0]?.message).toMatch(/reserved/);
    }
    expect(isReservedOrganizationSlug('default')).toBe(true);
    expect(isReservedOrganizationSlug('acme')).toBe(false);
  });

  it('derives a slug from the name: accents folded, separators collapsed, capped at 48', () => {
    expect(organizationSlugFromName('Acme Inc.')).toBe('acme-inc');
    expect(organizationSlugFromName('  Công ty Đà Lạt  ')).toBe('cong-ty-da-lat');
    expect(organizationSlugFromName('Müller & Söhne GmbH')).toBe('muller-sohne-gmbh');
    expect(organizationSlugFromName('x'.repeat(80))).toHaveLength(48);
    expect(organizationSlugFromName(`${'a'.repeat(47)} b`)).toBe('a'.repeat(47));
  });

  it('derives nothing when no usable character is left or the result is reserved', () => {
    for (const name of ['株式会社', '!!!', 'API', 'Default']) expect(organizationSlugFromName(name), name).toBeNull();
  });
});
