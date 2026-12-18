import fc from 'fast-check';
import type { PolicyRule, RealtimeEvent } from '@lumibase/contracts';
import { describe, expect, it } from 'vitest';
import { applyFieldMask, type MagicContext } from '../../services/permission-dsl';
import { resolveDelivery, type FanoutSession } from '../fan-out';
import {
  ADMIN_GROUP,
  buildMaskedVariants,
  fingerprintGroup,
  freezeRule,
  groupCanSeeRow,
  groupPermissionsOf,
  maskRealtimeItem,
  type CollectionGroup,
  type RealtimeItemImage,
} from '../permission-groups';

const SITE = 'site-1';

function ctx(over: Partial<MagicContext> = {}): MagicContext {
  return { userId: 'u-1', siteId: SITE, roleId: 'r-1', ip: '10.0.0.1', headers: {}, ...over };
}

function image(over: Partial<RealtimeItemImage> & { data?: Record<string, unknown> } = {}): RealtimeItemImage {
  return { id: 'it-1', status: 'published', data: { title: 'T', salary: 100, owner: 'u-1' }, ...over };
}

function session(group: string | undefined, permVersion: number | undefined, over: Partial<FanoutSession> = {}): FanoutSession {
  return {
    plane: 'studio',
    userId: 'viewer',
    subscriptions: new Set(['staff']),
    channels: new Set(),
    group,
    permVersion,
    ...over,
  };
}

function eventOf(masked: RealtimeEvent['masked'], over: Partial<RealtimeEvent> = {}): RealtimeEvent {
  return {
    type: 'event',
    plane: 'studio',
    collection: 'staff',
    action: 'update',
    itemId: 'it-1',
    payload: null,
    actorUserId: 'actor',
    masked,
    ...over,
  };
}

const KNOWN = ['title', 'salary', 'owner', 'ssn'];

describe('freezeRule', () => {
  it('resolves principal-bound magic variables and keeps $NOW dynamic', () => {
    const rule = {
      _and: [
        { owner: { _eq: '$CURRENT_USER' } },
        { role: { _in: ['$CURRENT_ROLE', 'x'] } },
        { publish_at: { _lte: '$NOW' } },
        { _not: { site: { _eq: '$CURRENT_SITE' } } },
      ],
    } as unknown as PolicyRule;
    expect(freezeRule(rule, ctx())).toEqual({
      _and: [
        { owner: { _eq: 'u-1' } },
        { role: { _in: ['r-1', 'x'] } },
        { publish_at: { _lte: '$NOW' } },
        { _not: { site: { _eq: SITE } } },
      ],
    });
  });

  it('turns an unresolvable variable into a condition that fails closed', () => {
    const frozen = freezeRule({ dept: { _eq: '$CURRENT_USER.dept' } } as unknown as PolicyRule, ctx({ user: {} }));
    expect(groupCanSeeRow({ rule: frozen }, image({ data: { dept: undefined } }), SITE)).toBe(false);
    expect(groupCanSeeRow({ rule: frozen }, image({ data: { dept: '$__UNRESOLVED__' } }), SITE)).toBe(false);
  });

  it('does not let a resolved value be re-resolved as a magic variable later', () => {
    // A user attribute that is itself a magic-variable name must not turn into
    // "the publisher's site" when the frozen rule is evaluated.
    const frozen = freezeRule(
      { tenant: { _eq: '$CURRENT_USER.tenant' } } as unknown as PolicyRule,
      ctx({ user: { tenant: '$CURRENT_SITE' } }),
    );
    expect(groupCanSeeRow({ rule: frozen }, image({ data: { tenant: SITE } }), SITE)).toBe(false);
  });

  it('a null rule stays null (every row)', () => {
    expect(freezeRule(null, ctx())).toBeNull();
    expect(groupCanSeeRow({ rule: null }, image(), SITE)).toBe(true);
  });
});

describe('groups and fingerprints', () => {
  const bundle = (rule: unknown, fields: string[]) => ({
    byKey: {
      'staff::read': { collection: 'staff', action: 'read', rule, fields, presets: {}, validation: {}, sources: [] },
      'staff::update': { collection: 'staff', action: 'update', rule: null, fields: ['*'], presets: {}, validation: {}, sources: [] },
    },
  }) as unknown as Parameters<typeof groupPermissionsOf>[0];

  it('only read permissions define a group', () => {
    expect(groupPermissionsOf(bundle(null, ['title']), ctx())).toEqual([{ collection: 'staff', rule: null, fields: ['title'] }]);
  });

  it('equal permissions share a fingerprint; any difference separates them', async () => {
    const a = await fingerprintGroup(groupPermissionsOf(bundle(null, ['title', 'owner']), ctx()));
    const sameOtherOrder = await fingerprintGroup(groupPermissionsOf(bundle(null, ['owner', 'title']), ctx({ userId: 'u-2' })));
    const otherFields = await fingerprintGroup(groupPermissionsOf(bundle(null, ['title']), ctx()));
    expect(a).toMatch(/^[0-9a-f]{32}$/);
    expect(sameOtherOrder).toBe(a);
    expect(otherFields).not.toBe(a);
  });

  it('a $CURRENT_USER rule puts each user in their own group', async () => {
    const rule = { owner: { _eq: '$CURRENT_USER' } };
    const u1 = await fingerprintGroup(groupPermissionsOf(bundle(rule, ['*']), ctx({ userId: 'u-1' })));
    const u2 = await fingerprintGroup(groupPermissionsOf(bundle(rule, ['*']), ctx({ userId: 'u-2' })));
    expect(u1).not.toBe(u2);
  });
});

describe('maskRealtimeItem', () => {
  it('applies the whitelist, exclusions and withheld fields without mutating the image', () => {
    const img = image({ data: { title: 'T', salary: 100, owner: 'u-1', ssn: 'x' } });
    expect(maskRealtimeItem({ fields: ['title', 'salary'] }, img, KNOWN).data).toEqual({ title: 'T', salary: 100 });
    expect(maskRealtimeItem({ fields: ['*', '-salary'] }, img, KNOWN).data).toEqual({ title: 'T', owner: 'u-1', ssn: 'x' });
    expect(maskRealtimeItem({ fields: ['*'] }, img, KNOWN, new Set(['ssn'])).data).toEqual({ title: 'T', salary: 100, owner: 'u-1' });
    expect(maskRealtimeItem({ fields: [] }, img, KNOWN).data).toEqual({});
    expect(img.data).toEqual({ title: 'T', salary: 100, owner: 'u-1', ssn: 'x' });
  });
});

describe('buildMaskedVariants', () => {
  const editors: CollectionGroup = { groupKey: 'g-editors', rule: null, fields: ['title', 'owner'] };
  const owners: CollectionGroup = { groupKey: 'g-owner-u1', rule: { owner: { _eq: 'u-1' } } as unknown as PolicyRule, fields: ['*'] };
  const base = { siteId: SITE, permVersion: 3, knownFields: KNOWN };

  it('create: masked per group; a group whose rule rejects the row gets nothing', () => {
    const out = buildMaskedVariants({
      ...base,
      action: 'create',
      after: image({ data: { title: 'T', salary: 100, owner: 'u-2' } }),
      groups: [editors, owners],
    });
    expect(out.pv).toBe(3);
    expect(out.variants[out.groups[ADMIN_GROUP]!]).toEqual({
      action: 'create',
      payload: { id: 'it-1', status: 'published', data: { title: 'T', salary: 100, owner: 'u-2' } },
    });
    expect(out.variants[out.groups['g-editors']!]).toEqual({
      action: 'create',
      payload: { id: 'it-1', status: 'published', data: { title: 'T', owner: 'u-2' } },
    });
    expect('g-owner-u1' in out.groups).toBe(false);
  });

  it('update: a row leaving a group\'s view becomes a data-free delete; entering becomes a create', () => {
    const leaving = buildMaskedVariants({
      ...base,
      action: 'update',
      before: image({ data: { title: 'T', salary: 1, owner: 'u-1' } }),
      after: image({ data: { title: 'T2', salary: 2, owner: 'u-2' } }),
      groups: [owners],
    });
    expect(leaving.variants[leaving.groups['g-owner-u1']!]).toEqual({ action: 'delete', payload: null });

    const entering = buildMaskedVariants({
      ...base,
      action: 'update',
      before: image({ data: { title: 'T', owner: 'u-2' } }),
      after: image({ data: { title: 'T2', owner: 'u-1' } }),
      groups: [owners],
    });
    expect(entering.variants[entering.groups['g-owner-u1']!]?.action).toBe('create');

    const neither = buildMaskedVariants({
      ...base,
      action: 'update',
      before: image({ data: { owner: 'u-2' } }),
      after: image({ data: { owner: 'u-3' } }),
      groups: [owners],
    });
    expect('g-owner-u1' in neither.groups).toBe(false);
  });

  it('delete: only groups that could see the row hear about it, and never with data', () => {
    const out = buildMaskedVariants({
      ...base,
      action: 'delete',
      before: image({ data: { title: 'secret', owner: 'u-2' } }),
      groups: [editors, owners],
    });
    expect(out.variants.every((v) => v.payload === null)).toBe(true);
    expect(out.variants[out.groups['g-editors']!]).toEqual({ action: 'delete', payload: null });
    expect('g-owner-u1' in out.groups).toBe(false);
    expect(JSON.stringify(out)).not.toContain('secret');
  });

  it('without the image a decision needs, row-restricted groups get nothing', () => {
    const out = buildMaskedVariants({ ...base, action: 'delete', groups: [editors, owners] });
    expect(out.variants[out.groups['g-editors']!]).toEqual({ action: 'delete', payload: null });
    expect('g-owner-u1' in out.groups).toBe(false);
  });

  it('withheld (encrypted) fields are stripped even for the admin group', () => {
    const out = buildMaskedVariants({
      ...base,
      action: 'create',
      after: image({ data: { title: 'T', ssn: '123-45' } }),
      withheldFields: new Set(['ssn']),
      groups: [],
    });
    expect(JSON.stringify(out)).not.toContain('123-45');
  });

  it('a stored row claiming the admin group is ignored', () => {
    const out = buildMaskedVariants({
      ...base,
      action: 'create',
      after: image(),
      groups: [{ groupKey: ADMIN_GROUP, rule: { owner: { _eq: 'nobody' } } as unknown as PolicyRule, fields: [] }],
    });
    expect(out.variants[out.groups[ADMIN_GROUP]!]?.payload?.data).toEqual(image().data);
  });

  it('equal outcomes share one variant', () => {
    const out = buildMaskedVariants({
      ...base,
      action: 'create',
      after: image(),
      groups: [editors, { ...editors, groupKey: 'g-editors-2' }],
    });
    expect(out.groups['g-editors']).toBe(out.groups['g-editors-2']);
  });
});

describe('resolveDelivery with masked variants', () => {
  const masked = buildMaskedVariants({
    siteId: SITE,
    permVersion: 3,
    action: 'update',
    before: image({ data: { title: 'T', salary: 1, owner: 'u-1' } }),
    after: image({ data: { title: 'T2', salary: 2, owner: 'u-1' } }),
    knownFields: KNOWN,
    groups: [{ groupKey: 'g-editors', rule: null, fields: ['title'] }],
  });

  it('two subscribers of one collection each get their own view', () => {
    const admin = resolveDelivery(eventOf(masked), session(ADMIN_GROUP, 3));
    const editor = resolveDelivery(eventOf(masked), session('g-editors', 3));
    expect(admin).toMatchObject({ kind: 'send', message: { action: 'update', payload: { data: { title: 'T2', salary: 2, owner: 'u-1' } } } });
    expect(editor).toEqual({
      kind: 'send',
      message: { type: 'event', collection: 'staff', action: 'update', itemId: 'it-1', channel: undefined, payload: { id: 'it-1', status: 'published', data: { title: 'T2' } } },
    });
  });

  it('fails closed: no group, unknown group, legacy ticket, forged index', () => {
    expect(resolveDelivery(eventOf(masked), session(undefined, 3)).kind).toBe('skip');
    expect(resolveDelivery(eventOf(masked), session('g-unknown', 3)).kind).toBe('skip');
    expect(resolveDelivery(eventOf(masked), session('toString', 3)).kind).toBe('skip');
    expect(resolveDelivery(eventOf({ ...masked!, groups: { 'g-editors': 99 } }), session('g-editors', 3)).kind).toBe('skip');
  });

  it('a session on an older permission version is stale, not served', () => {
    expect(resolveDelivery(eventOf(masked), session('g-editors', 2)).kind).toBe('stale');
    expect(resolveDelivery(eventOf(masked), session('g-editors', undefined)).kind).toBe('stale');
    // …but only when the event concerns it at all.
    expect(resolveDelivery(eventOf(masked), session('g-editors', 2, { subscriptions: new Set() })).kind).toBe('skip');
    // A session ahead of a lagging publisher is served normally.
    expect(resolveDelivery(eventOf(masked), session('g-editors', 4)).kind).toBe('send');
  });

  it('keeps plane isolation, skip-echo and subscribe filters', () => {
    expect(resolveDelivery(eventOf(masked), session(ADMIN_GROUP, 3, { plane: 'public' })).kind).toBe('skip');
    expect(resolveDelivery(eventOf(masked), session(ADMIN_GROUP, 3, { userId: 'actor' })).kind).toBe('skip');
    const filters = new Map([['staff', { action: { _eq: 'delete' } }]]);
    expect(resolveDelivery(eventOf(masked), session(ADMIN_GROUP, 3, { filters })).kind).toBe('skip');
  });

  it('never falls back to the envelope payload', () => {
    const forged = eventOf(masked, { payload: { data: { salary: 999 } } });
    const got = resolveDelivery(forged, session('g-editors', 3));
    expect(JSON.stringify(got)).not.toContain('999');
  });
});

// ─── Property: a hidden field or row never reaches a principal that cannot read it ───

const FIELDS = ['f0', 'f1', 'f2', 'f3', 'f4'];
const SECRET = (field: string, n: number) => `secret:${field}:${n}`;

const whitelistArb = fc.oneof(
  fc.subarray(FIELDS),
  fc.subarray(FIELDS).map((ex) => ['*', ...ex.map((f) => `-${f}`)]),
);
const ruleArb = fc.oneof(
  fc.constant(null),
  fc.record({ field: fc.constantFrom(...FIELDS), owner: fc.constantFrom('a', 'b') }).map(
    ({ field, owner }) => ({ [field]: { _eq: owner } }) as unknown as PolicyRule,
  ),
  fc.constant({ status: { _eq: 'published' } } as unknown as PolicyRule),
);
const groupArb = fc.record({ rule: ruleArb, fields: whitelistArb });
// Values are either an "owner" a rule may test, or a per-field marker we can search for.
const dataArb = (n: number) =>
  fc.record(Object.fromEntries(FIELDS.map((f) => [f, fc.constantFrom('a', 'b', SECRET(f, n))])) as Record<string, fc.Arbitrary<string>>);
const imageArb = (n: number) =>
  fc.record({ data: dataArb(n), status: fc.constantFrom('draft', 'published') }).map(
    ({ data, status }): RealtimeItemImage => ({ id: 'it-1', status, data }),
  );

describe('property: masked fan-out never over-delivers', () => {
  it('holds for arbitrary groups, rows and actions', () => {
    fc.assert(
      fc.property(
        fc.array(groupArb, { minLength: 1, maxLength: 6 }),
        fc.constantFrom<'create' | 'update' | 'delete'>('create', 'update', 'delete'),
        imageArb(1),
        imageArb(2),
        fc.subarray(FIELDS, { maxLength: 2 }),
        (rawGroups, action, before, after, withheld) => {
          const groups: CollectionGroup[] = rawGroups.map((g, i) => ({ groupKey: `g${i}`, ...g }));
          const masked = buildMaskedVariants({
            siteId: SITE,
            permVersion: 1,
            action,
            before: action === 'create' ? null : before,
            after: action === 'delete' ? null : after,
            knownFields: FIELDS,
            withheldFields: new Set(withheld),
            groups,
          });
          const event = eventOf(masked, { action });

          for (const group of groups) {
            const delivery = resolveDelivery(event, session(group.groupKey, 1));
            const wire = delivery.kind === 'send' ? JSON.stringify(delivery.message) : '';
            const sawBefore = action !== 'create' && groupCanSeeRow(group, before, SITE);
            const seesAfter = action !== 'delete' && groupCanSeeRow(group, after, SITE);

            // Row level: no view of the row before or after → nothing at all.
            if (!sawBefore && !seesAfter) expect(delivery.kind).toBe('skip');
            // The "before" image never reaches the wire.
            for (const f of FIELDS) expect(wire).not.toContain(SECRET(f, 1));
            // A row that left the view is a bare delete.
            if (sawBefore && !seesAfter) {
              expect(delivery).toMatchObject({ kind: 'send', message: { action: 'delete', payload: null } });
            }
            // Field level: only whitelisted, non-withheld fields of the "after" image.
            const readable = new Set(applyFieldMask(FIELDS, group.fields).filter((f) => !withheld.includes(f)));
            for (const f of FIELDS) {
              if (!readable.has(f) || !seesAfter) expect(wire).not.toContain(SECRET(f, 2));
            }
            if (delivery.kind === 'send' && delivery.message.payload) {
              const data = (delivery.message.payload as { data: Record<string, unknown> }).data;
              for (const key of Object.keys(data)) expect(readable.has(key)).toBe(true);
            }
          }
        },
      ),
      { numRuns: 500 },
    );
  });
});
