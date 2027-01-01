import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { and, eq, inArray, like } from 'drizzle-orm';
import { SignJWT, decodeJwt } from 'jose';
import {
  apiKeyPolicies,
  apiKeys,
  auditLog,
  collections,
  contentReviews,
  fields,
  items,
  organizations,
  permissions,
  policies,
  releaseItems,
  releases,
  revisions,
  rolePolicies,
  roles,
  sites,
  userSites,
  users,
  type Database,
  pageviewDaily,
} from '@lumibase/database';
import { MemoryCacheProvider } from '@lumibase/runtime';
import type { AppEnv } from '../env';
import app from '../index';
import { setRuntimeFactory } from '../middleware/runtime';
import { createPlaintextToken } from '../services/api-key-token';
import { createSessionTokenSigner } from '../services/auth/session-token';
import { TOKEN_AUDIENCE, type TokenAudience } from '../services/auth/token-audience';
import { provisionSite } from '../services/site-provisioning';
import { EditorialService } from '../services/editorial-service';
import { sweepDueReleases } from '../services/release-service';
import { sweepDuePublish } from '../services/scheduler-worker';
import { itemServiceForPrincipal } from '../services/item-service-factory';
import { connectDbIntegration, hasDbIntegrationUrl } from './helpers/db-harness';
import { unlimitedCaller } from './helpers/workflow-caller';

/**
 * Who may use the editorial workflow, content releases and pageview stats,
 * through the whole app: real sessions and API keys, every middleware, real
 * PostgreSQL. A route here changes items, so it asks for what an item update
 * asks for.
 */

const ORG = 'org_era';
const A = 'site_era_a';
const B = 'site_era_b';
const SECRET = 'editorial-releases-access-secret-0123456789';
const POSTS = 'posts';
const GATED = 'gated';
const SECRETS = 'secrets';

/** Every person is a member of both sites, with the role of the same name. */
const PEOPLE = ['admin', 'editor', 'reviewer', 'nostatus', 'reader', 'nopolicy', 'noapp', 'own', 'draftonly', 'boot'] as const;
type Person = (typeof PEOPLE)[number];
const uid = (who: Person) => `usr_era_${who}`;

type Grant = { collection: string; action: string; fields?: string[]; permissions?: unknown; validation?: unknown };
const both = (action: string, over: Partial<Grant> = {}): Grant[] =>
  [POSTS, GATED].map((collection) => ({ collection, action, ...over }));
/** Permission rows per role; a role that is absent has no permission at all. */
const GRANTS: Partial<Record<Person, Grant[]>> = {
  editor: [...both('read'), ...both('update')],
  reviewer: [...both('read'), ...both('update')],
  nostatus: [...both('read'), ...both('update', { fields: ['title'] })],
  reader: both('read'),
  noapp: [...both('read'), ...both('update')],
  // Only the items whose title is `own`.
  own: [...both('read', { permissions: { title: { _eq: 'own' } } }), ...both('update', { permissions: { title: { _eq: 'own' } } })],
  // May write `status`, but the item it leaves must be a draft.
  draftonly: [...both('read'), ...both('update', { validation: { status: { _eq: 'draft' } } })],
};

interface Caller {
  token: string;
  site: string;
}
interface Reply {
  status: number;
  code: string | undefined;
  // Response bodies are asserted on, not typed.
  data: any;
}

describe.skipIf(!hasDbIntegrationUrl)('editorial, releases and pageview stats: access — DB integration', { timeout: 60_000 }, () => {
  let db: Database;
  let cache = new MemoryCacheProvider();
  const env = {
    DATABASE_URL: process.env.DATABASE_URL,
    JWT_SECRET: SECRET,
    LUMIBASE_ENV: 'development',
    LUMIBASE_RUNTIME: 'docker',
  } as unknown as AppEnv['Bindings'];
  const collectionIds = new Map<string, string>();

  const clean = async () => {
    await db.delete(auditLog).where(inArray(auditLog.siteId, [A, B]));
    await db.delete(sites).where(inArray(sites.id, [A, B]));
    await db.delete(organizations).where(eq(organizations.id, ORG));
    await db.delete(users).where(inArray(users.id, PEOPLE.map(uid)));
  };

  beforeAll(async () => {
    db = await connectDbIntegration('editorial-releases-access');
    setRuntimeFactory(() => ({ runtime: 'docker', cache }) as never);
  });
  afterAll(async () => {
    setRuntimeFactory(null);
    if (db) await clean();
  });

  beforeEach(async () => {
    cache = new MemoryCacheProvider();
    setRuntimeFactory(() => ({ runtime: 'docker', cache }) as never);
    await clean();
    await db.insert(organizations).values({ id: ORG, slug: ORG, name: ORG });
    // The app refuses everything until setup has created a bootstrap admin.
    const [boot] = await db.select({ id: users.id }).from(users).where(eq(users.isBootstrap, true)).limit(1);
    await db.insert(users).values(
      PEOPLE.map((who) => ({ id: uid(who), email: `${who}@era.test`, status: 'active', isBootstrap: who === 'boot' && !boot })),
    );
    for (const site of [A, B]) {
      const { administratorRoleId } = await provisionSite(db, { id: site, name: site, organizationId: ORG });
      for (const name of [POSTS, GATED, SECRETS]) {
        const [row] = await db
          .insert(collections)
          .values({
            siteId: site,
            name,
            label: name,
            meta: name === GATED ? { editorialWorkflow: true, requireSeparateReviewer: true } : {},
          })
          .returning({ id: collections.id });
        collectionIds.set(`${site}:${name}`, row!.id);
        await db.insert(fields).values(
          ['title', 'body'].map((field) => ({ siteId: site, collectionId: row!.id, name: field, type: 'string', interface: 'input' })),
        );
      }
      for (const who of PEOPLE) {
        if (who === 'boot') continue;
        let roleId = administratorRoleId;
        if (who !== 'admin') {
          roleId = `role_${site}_${who}`;
          await db.insert(roles).values({ id: roleId, siteId: site, name: who, adminAccess: false, appAccess: false });
          await db.insert(rolePolicies).values({ roleId, policyId: await policy(site, who, GRANTS[who] ?? [], who !== 'noapp') });
        }
        await db.insert(userSites).values({ userId: uid(who), siteId: site, roleId });
      }
    }
  });

  // ---------- callers ----------

  async function policy(site: string, name: string, grants: Grant[], appAccess = false): Promise<string> {
    const id = `pol_${site}_${name}`;
    await db.insert(policies).values({ id, siteId: site, name: id, key: id, adminAccess: false, appAccess });
    if (grants.length > 0) {
      await db.insert(permissions).values(grants.map((g) => ({ siteId: site, policyId: id, fields: ['*'], ...g }) as never));
    }
    return id;
  }
  async function as(who: Person, over: { site?: string; audience?: TokenAudience; claims?: Record<string, unknown> } = {}): Promise<Caller> {
    const site = over.site ?? A;
    const token = await createSessionTokenSigner({ secret: SECRET, signingKey: null }).sign(
      { userId: uid(who), siteId: site, tokenVersion: 0, tfaVerified: true, ...over.claims },
      over.audience ?? TOKEN_AUDIENCE.studio,
      '5m',
    );
    return { token, site };
  }
  let keys = 0;
  async function key(grants: Grant[] | null, over: { agentScope?: string; prefix?: string } = {}): Promise<Caller & { id: string }> {
    keys += 1;
    const token = `${over.prefix ?? 'lbk_'}era_${keys}_${crypto.randomUUID()}`;
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token));
    const [row] = await db
      .insert(apiKeys)
      .values({ siteId: A, name: `key ${keys}`, prefix: 'lbk_', tokenHash: Buffer.from(digest).toString('hex'), ...over })
      .returning({ id: apiKeys.id });
    if (grants) {
      const policyId = await policy(A, `key${keys}`, grants);
      await db.insert(apiKeyPolicies).values({ siteId: A, apiKeyId: row!.id, policyId, priority: 0 });
    }
    return { token, site: A, id: row!.id };
  }
  async function call(caller: Caller, method: string, path: string, body?: unknown): Promise<Reply> {
    const res = await app.request(
      `/api/v1${path}`,
      {
        method,
        headers: { authorization: `Bearer ${caller.token}`, 'x-lumi-site': caller.site, 'content-type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      },
      env,
    );
    const text = await res.text();
    const json = text ? (JSON.parse(text) as { data?: unknown; errors?: Array<{ code: string }> }) : {};
    return { status: res.status, code: json.errors?.[0]?.code, data: json.data };
  }

  /** An editor's session whose token names no audience, or one that is not Studio's. */
  async function withAudience(aud: string | undefined): Promise<Caller> {
    const { aud: _studio, ...claims } = decodeJwt((await as('editor')).token);
    const token = await new SignJWT({ ...claims, ...(aud ? { aud } : {}) }).setProtectedHeader({ alg: 'HS256' }).sign(new TextEncoder().encode(SECRET));
    return { token, site: A };
  }
  /** Callers that are no staff though they were granted everything an editor is. */
  const visitors = async (): Promise<Array<[string, Caller]>> => [
    ['an end user', await as('editor', { audience: TOKEN_AUDIENCE.frontend })],
    ['a publishable key', await key(GRANTS.editor!, { prefix: 'lbk_pub_' })],
    ['a member without Studio access', await as('noapp')],
  ];

  /** The principals that hold no write on any item: all of them signed in to the site. */
  const powerless = async (): Promise<Array<[string, Caller]>> => [
    ['a member whose role has no permission', await as('nopolicy')],
    ['a member who may only read', await as('reader')],
    ['an end user', await as('editor', { audience: TOKEN_AUDIENCE.frontend })],
    ['an API key without a policy', await key(null)],
    ['an agent-scoped key', await key(null, { agentScope: 'orchestra' })],
  ];

  // ---------- data ----------

  async function item(over: { site?: string; collection?: string; title?: string; status?: string; editorialState?: string } = {}) {
    const { site = A, collection = POSTS, title = 'First', ...rest } = over;
    const [row] = await db
      .insert(items)
      .values({ siteId: site, collectionId: collectionIds.get(`${site}:${collection}`)!, data: { title }, ...rest })
      .returning({ id: items.id });
    return row!.id;
  }
  const itemRow = async (id: string) => (await db.select().from(items).where(eq(items.id, id)))[0]!;
  async function review(itemId: string, requestedBy: Person | null = 'editor', site = A) {
    await db.update(items).set({ editorialState: 'in_review' }).where(eq(items.id, itemId));
    const [row] = await db
      .insert(contentReviews)
      .values({ siteId: site, itemId, status: 'pending', requestedBy: requestedBy ? uid(requestedBy) : null })
      .returning();
    return row!;
  }
  /** A release as an administrator would leave it. */
  async function release(
    contents: Array<{ id: string; collection?: string; revisionId?: string }>,
    over: Partial<typeof releases.$inferInsert> = {},
  ) {
    const siteId = over.siteId ?? A;
    const [row] = await db.insert(releases).values({ siteId, name: 'R', createdBy: uid('admin'), ...over }).returning();
    if (contents.length > 0) {
      await db.insert(releaseItems).values(
        contents.map(({ id, collection = POSTS, revisionId }) => ({ siteId, releaseId: row!.id, collection, itemId: id, revisionId })),
      );
    }
    return row!.id;
  }
  const releaseRow = async (id: string) => (await db.select().from(releases).where(eq(releases.id, id)))[0];
  const contentsOf = (id: string) => db.select().from(releaseItems).where(eq(releaseItems.releaseId, id));

  // ---------- editorial ----------

  describe('editorial', () => {
    it('refuses every transition to a caller who cannot update the item', async () => {
      const waiting = await item({ collection: GATED });
      const draft = await item({ collection: GATED });
      await review(waiting);
      for (const [who, caller] of await powerless()) {
        for (const [id, action] of [[draft, 'submit-review'], [waiting, 'approve'], [waiting, 'reject']] as const) {
          expect((await call(caller, 'POST', `/editorial/${GATED}/${id}/${action}`, {})).status, `${who}: ${action}`).toBe(403);
        }
      }
      expect((await itemRow(waiting)).editorialState).toBe('in_review');
      expect((await itemRow(draft)).editorialState).toBeNull();
      expect(await db.select().from(contentReviews).where(eq(contentReviews.siteId, A))).toHaveLength(1);
    });

    it('answers as an item update would', async () => {
      const id = await item({ collection: GATED });
      expect(await call(await as('reader'), 'POST', `/editorial/${GATED}/${id}/submit-review`, {})).toMatchObject({ status: 403, code: 'FORBIDDEN' });
      // A row rule that does not match reads as a missing item.
      expect(await call(await as('own'), 'POST', `/editorial/${GATED}/${id}/submit-review`, {})).toMatchObject({ status: 404, code: 'NOT_FOUND' });
    });

    it('is for staff: no end user, no member without Studio access', async () => {
      const id = await item({ collection: GATED });
      for (const [who, caller] of await visitors()) {
        expect(await call(caller, 'GET', '/editorial/reviews'), who).toMatchObject({ status: 403, code: 'APP_ACCESS_DENIED' });
        for (const action of ['submit-review', 'approve', 'reject']) {
          expect(await call(caller, 'POST', `/editorial/${GATED}/${id}/${action}`, {}), `${who}: ${action}`).toMatchObject({ status: 403, code: 'APP_ACCESS_DENIED' });
        }
      }
      expect((await itemRow(id)).editorialState).toBeNull();
    });

    it('lets an API key with update permission submit, never decide', async () => {
      const ci = await key([{ collection: GATED, action: 'read' }, { collection: GATED, action: 'update' }]);
      const id = await item({ collection: GATED });
      expect((await call(ci, 'POST', `/editorial/${GATED}/${id}/submit-review`, {})).status).toBe(200);
      expect((await call(ci, 'GET', '/editorial/reviews')).data).toHaveLength(1);
      for (const action of ['approve', 'reject']) {
        expect(await call(ci, 'POST', `/editorial/${GATED}/${id}/${action}`, {}), action).toMatchObject({ status: 403, code: 'HUMAN_REVIEWER_REQUIRED' });
      }
      // Nobody can tell that the reviewer is not whoever holds the key.
      expect(await call(await as('reviewer'), 'POST', `/editorial/${GATED}/${id}/approve`, {})).toMatchObject({ status: 409, code: 'SEPARATE_REVIEWER_REQUIRED' });
    });

    it('lets an editor submit and another one approve or reject', async () => {
      for (const [action, state] of [['approve', 'approved'], ['reject', 'rejected']] as const) {
        const id = await item({ collection: GATED });
        expect((await call(await as('editor'), 'POST', `/editorial/${GATED}/${id}/submit-review`, {})).status).toBe(200);
        expect(await call(await as('editor'), 'POST', `/editorial/${GATED}/${id}/${action}`, {})).toMatchObject({ status: 409, code: 'SEPARATE_REVIEWER_REQUIRED' });
        expect((await call(await as('reviewer'), 'POST', `/editorial/${GATED}/${id}/${action}`, {})).status).toBe(200);
        expect((await itemRow(id)).editorialState).toBe(state);
      }
    });

    it('takes a decision only from a person acting as themselves', async () => {
      const id = await item({ collection: GATED });
      await review(id);
      const impersonating = await as('reviewer', { claims: { act: { sub: uid('editor') } } });
      for (const action of ['approve', 'reject']) {
        expect(await call(impersonating, 'POST', `/editorial/${GATED}/${id}/${action}`, {}), action).toMatchObject({ status: 403, code: 'HUMAN_REVIEWER_REQUIRED' });
      }
      expect((await itemRow(id)).editorialState).toBe('in_review');
    });

    it('does not approve a review whose requester is unknown when a separate reviewer is required', async () => {
      const id = await item({ collection: GATED });
      await review(id, null);
      expect(await call(await as('reviewer'), 'POST', `/editorial/${GATED}/${id}/approve`, {})).toMatchObject({ status: 409, code: 'SEPARATE_REVIEWER_REQUIRED' });
      expect((await call(await as('reviewer'), 'POST', `/editorial/${GATED}/${id}/reject`, {})).status).toBe(200);
    });

    it('needs the `status` field when the transition changes the status', async () => {
      // Already a draft: the status stays, so editing the item is enough.
      const draft = await item({ collection: GATED });
      expect((await call(await as('nostatus'), 'POST', `/editorial/${GATED}/${draft}/submit-review`, {})).status).toBe(200);

      const live = await item({ status: 'published', editorialState: 'draft' });
      const path = `/editorial/${POSTS}/${live}/submit-review`;
      expect(await call(await as('nostatus'), 'POST', path, {})).toMatchObject({ status: 403, code: 'FORBIDDEN' });
      expect((await itemRow(live)).status).toBe('published');
      expect((await call(await as('editor'), 'POST', path, {})).status).toBe(200);
      expect((await itemRow(live)).status).toBe('draft');
    });

    it('needs the `status` field to approve an item that a publish time then publishes', async () => {
      for (const [publishAt, status] of [[new Date(Date.now() + 86_400_000), 403], [null, 200]] as const) {
        const id = await item({ collection: GATED });
        await review(id);
        await db.update(items).set({ publishAt }).where(eq(items.id, id));
        expect((await call(await as('nostatus'), 'POST', `/editorial/${GATED}/${id}/approve`, {})).status).toBe(status);
        expect((await itemRow(id)).editorialState).toBe(status === 200 ? 'approved' : 'in_review');
        if (status === 200) continue;
        expect((await call(await as('draftonly'), 'POST', `/editorial/${GATED}/${id}/approve`, {})).status).toBe(403);
        // Rejecting publishes nothing.
        expect((await call(await as('nostatus'), 'POST', `/editorial/${GATED}/${id}/reject`, {})).status).toBe(200);
      }
    });

    it('lists only the reviews whose item the caller may read, before the limit', async () => {
      const mine = await item({ collection: GATED, title: 'own' });
      await review(mine);
      for (const over of [{ collection: GATED }, { collection: SECRETS }]) await review(await item(over));
      const elsewhere = await item({ site: B, collection: GATED, title: 'own' });
      await review(elsewhere, 'editor', B);

      const seen = async (who: Person, query = '') => {
        const res = await call(await as(who), 'GET', `/editorial/reviews${query}`);
        expect(res.status, who).toBe(200);
        return (res.data as Array<{ itemId: string }>).map((r) => r.itemId);
      };
      expect(await seen('own', '?limit=1')).toEqual([mine]);
      expect(await seen('nopolicy')).toEqual([]);
      expect(await seen('reader')).toHaveLength(2);
      expect(await seen('admin')).toHaveLength(3);
    });

    it('does not write over an item that changed after the caller was checked', async () => {
      const id = await item({ collection: GATED });
      const caller = unlimitedCaller(db, A, uid('editor'));
      // The item is published by somebody else right after the check.
      caller.items.assertMayPatch = async () => undefined;
      const svc = new EditorialService({ db, siteId: A, caller });
      const real = db.update.bind(db);
      const racing = new Proxy(db, {
        get: (target, prop) =>
          prop === 'update'
            ? (table: never) => ({
                set: (values: never) => ({
                  where: (where: never) => ({
                    returning: async (cols: never) => {
                      await real(items).set({ status: 'published', version: 99 }).where(eq(items.id, id));
                      return (real(table) as any).set(values).where(where).returning(cols);
                    },
                  }),
                }),
              })
            : Reflect.get(target, prop),
      });
      (svc as unknown as { deps: { db: Database } }).deps.db = racing;
      await expect(svc.submitReview(GATED, id)).rejects.toMatchObject({ code: 'ITEM_CHANGED', status: 409 });
      expect(await itemRow(id)).toMatchObject({ status: 'published', editorialState: null });
    });

    it('does not reach an item of another site', async () => {
      const id = await item({ site: B, collection: GATED });
      expect((await call(await as('admin'), 'POST', `/editorial/${GATED}/${id}/submit-review`, {})).status).toBe(404);
      expect((await itemRow(id)).editorialState).toBeNull();
    });
  });

  // ---------- releases ----------

  describe('releases', () => {
    const add = (id: string, over: Record<string, unknown> = {}) => ({ addItems: [{ collection: POSTS, itemId: id, ...over }] });
    const soon = () => new Date(Date.now() + 3_600_000).toISOString();

    it('does nothing for a caller who cannot update the items', async () => {
      const inside = await item();
      const outside = await item();
      const id = await release([{ id: inside }]);
      for (const [who, caller] of await powerless()) {
        const refused = async (method: string, path: string, body?: unknown) => {
          const { status } = await call(caller, method, path, body);
          expect([403, 404], `${who}: ${method} ${path} → ${status}`).toContain(status);
        };
        await refused('PATCH', `/releases/${id}`, { name: 'taken' });
        await refused('PATCH', `/releases/${id}`, add(outside));
        await refused('PATCH', `/releases/${id}`, { publishAt: soon() });
        await refused('PATCH', `/releases/${id}`, { removeItems: [{ collection: POSTS, itemId: inside }] });
        await refused('POST', `/releases/${id}/publish`);
        await refused('DELETE', `/releases/${id}`);
        // Its own release takes no item it cannot update either.
        const own = await call(caller, 'POST', '/releases', { name: 'mine' });
        if (own.status === 201) await refused('PATCH', `/releases/${own.data.id}`, add(outside));
      }
      expect(await releaseRow(id)).toMatchObject({ name: 'R', status: 'draft', publishAt: null });
      expect(await contentsOf(id)).toHaveLength(1);
      expect((await itemRow(inside)).status).toBe('draft');
    });

    it('refuses an end user and a member without Studio access every route, whatever their role grants', async () => {
      const id = await release([{ id: await item() }]);
      for (const [who, caller] of await visitors()) for (const [method, path, body] of [
        ['GET', '/releases'], ['POST', '/releases', { name: 'x' }], ['GET', `/releases/${id}`], ['GET', `/releases/${id}/validate`],
        ['PATCH', `/releases/${id}`, { name: 'x' }], ['POST', `/releases/${id}/publish`], ['DELETE', `/releases/${id}`],
      ] as const) {
        expect(await call(caller, method, path, body), `${who}: ${method} ${path}`).toMatchObject({ status: 403, code: 'APP_ACCESS_DENIED' });
      }
    });

    it('refuses a session token that names neither realm before any route sees it', async () => {
      for (const caller of [await withAudience(undefined), await withAudience('mobile')]) {
        for (const path of ['/releases', '/editorial/reviews']) expect((await call(caller, 'GET', path)).status).toBe(401);
      }
      expect((await call(await withAudience(TOKEN_AUDIENCE.studio), 'GET', '/releases')).status).toBe(200);
    });

    it('needs the `status` field and the permission validation of an item update', async () => {
      const target = await item();
      for (const who of ['nostatus', 'draftonly'] as const) {
        const own = await call(await as(who), 'POST', '/releases', { name: who });
        expect(own.status).toBe(201);
        expect(await call(await as(who), 'PATCH', `/releases/${own.data.id}`, add(target)), who).toMatchObject({ status: 403, code: 'FORBIDDEN' });
        const id = await release([{ id: target }]);
        expect(await call(await as(who), 'POST', `/releases/${id}/publish`), who).toMatchObject({ status: 403, code: 'FORBIDDEN' });
      }
      expect((await itemRow(target)).status).toBe('draft');
    });

    it('does not reach a release or an item of another site', async () => {
      const admin = await as('admin');
      const foreign = await item({ site: B });
      const id = await release([{ id: foreign }], { siteId: B });
      const before = await releaseRow(id);
      for (const [method, path, body] of [
        ['GET', `/releases/${id}`], ['GET', `/releases/${id}/validate`], ['PATCH', `/releases/${id}`, { name: 'x' }],
        ['POST', `/releases/${id}/publish`], ['DELETE', `/releases/${id}`],
      ] as const) {
        expect((await call(admin, method, path, body)).status, `${method} ${path}`).toBe(404);
      }
      expect(await releaseRow(id)).toEqual(before);
      const own = await release([]);
      expect((await call(admin, 'PATCH', `/releases/${own}`, add(foreign))).status).toBe(404);
      expect((await call(admin, 'GET', `/releases/${own}`)).data.items).toEqual([]);
      expect((await itemRow(foreign)).status).toBe('draft');
    });

    it('needs the right on every item of the release, not only on the ones named', async () => {
      const mine = await item({ title: 'own' });
      const other = await item();
      const id = await release([{ id: mine }, { id: other }]);
      const caller = await as('own');
      for (const [method, path, body] of [
        ['PATCH', `/releases/${id}`, { name: 'x' }],
        ['PATCH', `/releases/${id}`, { publishAt: soon() }],
        ['PATCH', `/releases/${id}`, { removeItems: [{ collection: POSTS, itemId: other }] }],
        ['POST', `/releases/${id}/publish`], ['DELETE', `/releases/${id}`],
      ] as const) {
        expect(await call(caller, method, path, body), `${method} ${path}`).toMatchObject({ status: 403, code: 'FORBIDDEN' });
      }
      expect(await contentsOf(id)).toHaveLength(2);
      expect((await itemRow(mine)).status).toBe('draft');
    });

    it('does not add part of a list when one item is refused', async () => {
      const mine = await item({ title: 'own' });
      const other = await item();
      const own = await call(await as('own'), 'POST', '/releases', { name: 'mine' });
      const body = { addItems: [mine, other].map((itemId) => ({ collection: POSTS, itemId })) };
      expect((await call(await as('own'), 'PATCH', `/releases/${own.data.id}`, body)).status).toBe(404);
      expect(await contentsOf(own.data.id)).toEqual([]);
    });

    it('does not pin a revision that writes a field the caller may not write', async () => {
      const target = await item();
      const [rev] = await db
        .insert(revisions)
        .values({ siteId: A, collectionId: collectionIds.get(`${A}:${POSTS}`)!, itemId: target, delta: { after: { title: 'x', body: 'y' } } })
        .returning({ id: revisions.id });
      const caller = await key([
        { collection: POSTS, action: 'read' },
        { collection: POSTS, action: 'update', fields: ['title', 'status'] },
      ]);
      const own = await call(caller, 'POST', '/releases', { name: 'mine' });
      expect(await call(caller, 'PATCH', `/releases/${own.data.id}`, add(target, { revisionId: rev!.id }))).toMatchObject({ status: 403, code: 'FORBIDDEN' });
      expect((await call(caller, 'PATCH', `/releases/${own.data.id}`, add(target))).status).toBe(200);
    });

    it('checks an item under the collection it belongs to', async () => {
      const secret = await item({ collection: SECRETS });
      const own = await call(await as('editor'), 'POST', '/releases', { name: 'mine' });
      expect((await call(await as('editor'), 'PATCH', `/releases/${own.data.id}`, add(secret))).status).toBe(404);
    });

    it('shows only the readable items, and no release without one', async () => {
      const mine = await item({ title: 'own' });
      const other = await item();
      const mixed = await release([{ id: mine }, { id: other }]);
      const hidden = await release([{ id: other }]);
      const empty = await release([]);
      const mineEmpty = await release([], { createdBy: uid('own') });
      const mineHidden = await release([{ id: other }], { createdBy: uid('own') });
      const elsewhere = await release([{ id: await item({ site: B, title: 'own' }) }], { siteId: B });

      const list = async (who: Person) => {
        const res = await call(await as(who), 'GET', '/releases');
        expect(res.status, who).toBe(200);
        return (res.data as Array<{ id: string }>).map((r) => r.id).sort();
      };
      expect(await list('own')).toEqual([mixed, mineEmpty].sort());
      expect(await list('nopolicy')).toEqual([]);
      expect(await list('admin')).toEqual([mixed, hidden, empty, mineEmpty, mineHidden].sort());

      const caller = await as('own');
      for (const id of [hidden, empty, mineHidden, elsewhere]) {
        for (const path of [`/releases/${id}`, `/releases/${id}/validate`]) {
          expect(await call(caller, 'GET', path), path).toMatchObject({ status: 404, code: 'NOT_FOUND' });
        }
        expect((await call(caller, 'POST', `/releases/${id}/publish`)).status).toBe(404);
        expect((await call(caller, 'DELETE', `/releases/${id}`)).status).toBe(404);
      }
      const detail = await call(caller, 'GET', `/releases/${mixed}`);
      expect(detail.data.items.map((i: { itemId: string }) => i.itemId)).toEqual([mine]);
      expect((await call(caller, 'GET', `/releases/${mixed}/validate`)).data).toEqual({ valid: true, checked: 1, items: [] });
      expect((await call(caller, 'GET', `/releases/${mineEmpty}`)).data.items).toEqual([]);
    });

    it('lets an editor and an API key with permission create, fill, publish and delete', async () => {
      const ci = await key([{ collection: POSTS, action: 'read' }, { collection: POSTS, action: 'update' }]);
      for (const caller of [await as('editor'), await as('admin'), ci]) {
        const target = await item();
        const made = await call(caller, 'POST', '/releases', { name: 'ok' });
        expect(made.status).toBe(201);
        const path = `/releases/${made.data.id}`;
        expect((await call(caller, 'GET', path)).status).toBe(200);
        expect((await call(caller, 'PATCH', path, add(target))).status).toBe(200);
        expect(await call(caller, 'POST', `${path}/publish`)).toMatchObject({ status: 200, data: { status: 'published' } });
        expect((await itemRow(target)).status).toBe('published');
        expect((await call(caller, 'DELETE', path)).status).toBe(204);
      }
    });

    it('lets an organization key work on a site of its organization', async () => {
      const { token, prefix, tokenHash } = await createPlaintextToken({ scope: 'organization' });
      await db.insert(apiKeys).values({ name: 'org', scope: 'organization', organizationId: ORG, prefix, tokenHash });
      const org = { token, site: A };
      const made = await call(org, 'POST', '/releases', { name: 'O' });
      expect((await call(org, 'PATCH', `/releases/${made.data.id}`, add(await item()))).status).toBe(200);
      expect((await call(org, 'POST', `/releases/${made.data.id}/publish`)).data).toMatchObject({ status: 'published' });
      expect((await call(org, 'POST', `/editorial/${GATED}/${await item({ collection: GATED })}/submit-review`, {})).status).toBe(200);
    });

    it('does not show one API key the empty release of another', async () => {
      const grants = [{ collection: POSTS, action: 'read' }, { collection: POSTS, action: 'update' }];
      const made = await call(await key(grants), 'POST', '/releases', { name: 'one' });
      expect((await call(await key(grants), 'GET', `/releases/${made.data.id}`)).status).toBe(404);
    });

    it('still opens a release that holds a deleted item, to remove it', async () => {
      const gone = await item();
      const id = await release([{ id: gone }]);
      await db.update(items).set({ deletedAt: new Date() }).where(eq(items.id, gone));
      const caller = await as('editor');
      expect((await call(caller, 'GET', `/releases/${id}`)).data.items).toHaveLength(1);
      expect((await call(caller, 'PATCH', `/releases/${id}`, { removeItems: [{ collection: POSTS, itemId: gone }] })).status).toBe(200);
    });

    it('lets an administrator open and delete any release', async () => {
      const wrong = await release([{ id: await item(), collection: SECRETS }]);
      for (const id of [await release([], { createdBy: null }), wrong]) {
        expect((await call(await as('admin'), 'GET', `/releases/${id}`)).status).toBe(200);
        expect((await call(await as('admin'), 'DELETE', `/releases/${id}`)).status).toBe(204);
      }
    });

    it('records an outcome only on the release that was published', async () => {
      const shared = await item();
      const [one, two] = [await release([{ id: shared }]), await release([{ id: shared }])];
      expect((await call(await as('editor'), 'POST', `/releases/${one}/publish`)).status).toBe(200);
      expect((await contentsOf(one))[0]!.outcome).toBe('published');
      expect((await contentsOf(two))[0]!.outcome).toBeNull();
    });
  });

  // ---------- scheduled publish ----------

  describe('scheduled publish', () => {
    const at = Date.now() + 3_600_000;
    const sweep = () => sweepDueReleases({ db, scope: { include: [A, B] } }, new Date(at + 60_000));

    /** A release `caller` creates, fills and schedules over the API. */
    async function schedule(caller: Caller, contents: string[], over: Record<string, unknown> = {}) {
      const made = await call(caller, 'POST', '/releases', { name: 'S', ...over });
      const res = await call(caller, 'PATCH', `/releases/${made.data.id}`, {
        addItems: contents.map((itemId) => ({ collection: POSTS, itemId })),
        publishAt: new Date(at).toISOString(),
      });
      expect(res).toMatchObject({ status: 200, data: { status: 'scheduled' } });
      return made.data.id as string;
    }
    const revoke = (who: Person, action: string) =>
      db.delete(permissions).where(and(eq(permissions.policyId, `pol_${A}_${who}`), eq(permissions.action, action)));

    it('publishes for an editor, an administrator and an API key that still hold the rights', async () => {
      const ci = await key([{ collection: POSTS, action: 'read' }, { collection: POSTS, action: 'update' }]);
      for (const caller of [await as('editor'), await as('admin'), ci]) {
        const target = await item();
        const id = await schedule(caller, [target]);
        await sweep();
        expect(await releaseRow(id)).toMatchObject({ status: 'published', statusReason: null });
        expect((await itemRow(target)).status).toBe('published');
      }
    });

    it('does not publish once the scheduler lost the permission', async () => {
      for (const atomicityMode of ['all_or_nothing', 'best_effort']) {
        await db.delete(permissions).where(eq(permissions.policyId, `pol_${A}_editor`));
        await db.insert(permissions).values(
          GRANTS.editor!.map((g) => ({ siteId: A, policyId: `pol_${A}_editor`, fields: ['*'], ...g }) as never),
        );
        cache = new MemoryCacheProvider();
        setRuntimeFactory(() => ({ runtime: 'docker', cache }) as never);
        const target = await item();
        const id = await schedule(await as('editor'), [target], { atomicityMode });
        await revoke('editor', 'update');
        await sweep();
        const row = await releaseRow(id);
        expect(row, atomicityMode).toMatchObject({ status: 'failed' });
        expect(row!.statusReason).toContain('FORBIDDEN');
        expect((await contentsOf(id))[0]).toMatchObject({ outcome: 'failed', outcomeReason: 'FORBIDDEN' });
        expect((await itemRow(target)).status).toBe('draft');
      }
    });

    it('publishes the items the scheduler may still update, in best effort', async () => {
      const [kept, lost] = [await item({ title: 'own' }), await item({ title: 'own' })];
      const id = await schedule(await as('own'), [kept, lost], { atomicityMode: 'best_effort' });
      await db.update(items).set({ data: { title: 'moved' } }).where(eq(items.id, lost));
      await sweep();
      expect((await releaseRow(id))!.status).toBe('partially_failed');
      expect((await itemRow(kept)).status).toBe('published');
      expect((await itemRow(lost)).status).toBe('draft');
      const outcomes = Object.fromEntries((await contentsOf(id)).map((r) => [r.itemId, [r.outcome, r.outcomeReason]]));
      expect(outcomes).toEqual({ [kept]: ['published', null], [lost]: ['failed', 'FORBIDDEN'] });
    });

    it('publishes nothing in all-or-nothing when the scheduler lost one item', async () => {
      const [kept, lost] = [await item({ title: 'own' }), await item({ title: 'own' })];
      const id = await schedule(await as('own'), [kept, lost]);
      await db.update(items).set({ data: { title: 'moved' } }).where(eq(items.id, lost));
      await sweep();
      expect((await releaseRow(id))!.status).toBe('failed');
      expect((await itemRow(kept)).status).toBe('draft');
      expect((await contentsOf(id)).find((r) => r.itemId === lost)).toMatchObject({ outcome: 'failed', outcomeReason: 'FORBIDDEN' });
    });

    it('does not publish for a scheduler who left, was suspended, or whose key was revoked', async () => {
      const ci = await key([{ collection: POSTS, action: 'read' }, { collection: POSTS, action: 'update' }]);
      const cases: Array<[Caller, () => Promise<unknown>, string]> = [
        [await as('editor'), () => db.delete(userSites).where(and(eq(userSites.userId, uid('editor')), eq(userSites.siteId, A))), 'PRINCIPAL_NOT_MEMBER'],
        [await as('reviewer'), () => db.update(users).set({ status: 'suspended' }).where(eq(users.id, uid('reviewer'))), 'PRINCIPAL_INACTIVE'],
        [await as('own'), () => db.update(policies).set({ appAccess: false }).where(eq(policies.id, `pol_${A}_own`)), 'APP_ACCESS_DENIED'],
        [ci, () => db.update(apiKeys).set({ revokedAt: new Date() }).where(eq(apiKeys.id, ci.id)), 'API_KEY_REVOKED'],
      ];
      for (const [caller, lose, reason] of cases) {
        const target = await item({ title: 'own' });
        const id = await schedule(caller, [target]);
        await lose();
        await sweep();
        const row = await releaseRow(id);
        expect(row, reason).toMatchObject({ status: 'failed' });
        expect(row!.statusReason).toContain(reason);
        expect((await itemRow(target)).status).toBe('draft');
      }
    });

    it('publishes nothing in either mode once the key that scheduled it was revoked', async () => {
      for (const atomicityMode of ['all_or_nothing', 'best_effort']) {
        const ci = await key([{ collection: POSTS, action: 'read' }, { collection: POSTS, action: 'update' }]);
        const targets = [await item(), await item()];
        const id = await schedule(ci, targets, { atomicityMode });
        await db.update(apiKeys).set({ revokedAt: new Date() }).where(eq(apiKeys.id, ci.id));
        await sweep();
        expect((await releaseRow(id))!.statusReason, atomicityMode).toContain('API_KEY_REVOKED');
        for (const target of targets) expect((await itemRow(target)).status).toBe('draft');
      }
    });

    it('never publishes an unapproved item of an editorial collection, by hand or on schedule', async () => {
      for (const how of ['by hand', 'on schedule']) {
        for (const atomicityMode of ['all_or_nothing', 'best_effort']) {
          const label = `${how}, ${atomicityMode}`;
          const [free, waiting, approved] = [await item(), await item({ collection: GATED, editorialState: 'in_review' }), await item({ collection: GATED, editorialState: 'approved' })];
          const caller = await as('admin');
          const made = await call(caller, 'POST', '/releases', { name: label, atomicityMode });
          const path = `/releases/${made.data.id}`;
          const addItems = [{ collection: POSTS, itemId: free }, ...[waiting, approved].map((itemId) => ({ collection: GATED, itemId }))];
          const filled = await call(caller, 'PATCH', path, { addItems, ...(how === 'on schedule' ? { publishAt: new Date(at).toISOString() } : {}) });
          expect(filled.status, label).toBe(200);
          if (how === 'by hand') await call(caller, 'POST', `${path}/publish`, {});
          else await sweep();

          expect(await itemRow(waiting), label).toMatchObject({ status: 'draft', editorialState: 'in_review' });
          const rest = atomicityMode === 'best_effort' ? 'published' : 'draft';
          expect([(await itemRow(free)).status, (await itemRow(approved)).status], label).toEqual([rest, rest]);
          expect((await contentsOf(made.data.id)).find((r) => r.itemId === waiting), label)
            .toMatchObject({ outcome: 'failed', outcomeReason: 'EDITORIAL_GATE_REQUIRED' });
        }
      }
    });

    it('leaves a release alone that changed after the sweep read it', async () => {
      const editor = await as('editor');
      const soon = new Date(at + 7_200_000).toISOString();
      const changes: Array<[string, (id: string) => Promise<unknown>, string]> = [
        ['unscheduled', (id) => call(editor, 'PATCH', `/releases/${id}`, { publishAt: null }), 'draft'],
        ['moved', (id) => call(editor, 'PATCH', `/releases/${id}`, { publishAt: soon }), 'scheduled'],
      ];
      for (const known of [true, false]) for (const [name, change, status] of changes) {
        const target = await item();
        const id = await schedule(await as('admin'), [target]);
        // Without a scheduler the sweep would mark the release failed instead.
        if (!known) await db.update(releases).set({ scheduledByPrincipal: null }).where(eq(releases.id, id));
        // The change lands between the sweep's list of due releases and the publish.
        let listed = false;
        const racing = new Proxy(db, {
          get: (target, prop) => {
            if (prop !== 'select' || listed) return Reflect.get(target, prop);
            listed = true;
            return (cols: never) => ({ from: (table: never) => ({ where: (where: never) => ({ orderBy: (order: never) => ({
              limit: async (n: number) => {
                const rows = await (target.select(cols) as any).from(table).where(where).orderBy(order).limit(n);
                expect(rows).toHaveLength(1);
                await change(id);
                return rows;
              },
            }) }) }) });
          },
        });
        expect(await sweepDueReleases({ db: racing, scope: { include: [A] } }, new Date(at + 60_000)), name).toBe(0);
        expect(await releaseRow(id), `${name}, scheduler known: ${known}`).toMatchObject({ status, statusReason: null });
        expect((await itemRow(target)).status).toBe('draft');
        await db.delete(releases).where(eq(releases.id, id));
      }
    });

    it('fails a schedule nobody is recorded for, and takes a new one', async () => {
      const target = await item();
      // As a release scheduled before the upgrade: a creator, no scheduler.
      const id = await release([{ id: target }], { status: 'scheduled', publishAt: new Date(at) });
      await sweep();
      const row = await releaseRow(id);
      expect(row).toMatchObject({ status: 'failed' });
      expect(row!.statusReason).toContain('SCHEDULER_UNKNOWN');
      expect((await itemRow(target)).status).toBe('draft');
      const audits = await db.select().from(auditLog).where(and(eq(auditLog.siteId, A), like(auditLog.event, 'release_%')));
      expect(audits.map((a) => a.event)).toEqual(['release_publish_failed']);

      const again = await call(await as('editor'), 'PATCH', `/releases/${id}`, { publishAt: new Date(at).toISOString() });
      expect(again.data).toMatchObject({ status: 'scheduled', statusReason: null });
      await sweep();
      expect((await itemRow(target)).status).toBe('published');
    });

    it('runs as whoever scheduled it last, not as its creator', async () => {
      const target = await item();
      const id = await release([{ id: target }]);
      const patched = await call(await as('editor'), 'PATCH', `/releases/${id}`, { publishAt: new Date(at).toISOString() });
      expect(patched.status).toBe(200);
      await revoke('editor', 'update');
      await sweep();
      expect((await releaseRow(id))!.status).toBe('failed');
      expect((await itemRow(target)).status).toBe('draft');
    });

    it('runs as whoever last changed what a scheduled release holds', async () => {
      const id = await schedule(await as('admin'), [await item()]);
      const added = await item();
      expect((await call(await as('editor'), 'PATCH', `/releases/${id}`, { addItems: [{ collection: POSTS, itemId: added }] })).status).toBe(200);
      await revoke('editor', 'update');
      await sweep();
      expect((await releaseRow(id))!.status).toBe('failed');
      expect((await itemRow(added)).status).toBe('draft');
    });
  });

  // ---------- publish window of an item ----------

  describe('publish window', () => {
    const past = () => new Date(Date.now() - 60_000).toISOString();
    const later = new Date(Date.now() + 86_400_000);
    const sweep = () => sweepDuePublish({ db, scope: { include: [A, B] } });
    const patch = async (who: Person, id: string, body: unknown, collection = POSTS) =>
      call(await as(who), 'PATCH', `/items/${collection}/${id}`, body);

    it('needs the right to write `status` to set, move or clear it', async () => {
      const id = await item();
      for (const body of [{ publishAt: past() }, { unpublishAt: later.toISOString() }]) {
        expect(await patch('nostatus', id, body), JSON.stringify(body)).toMatchObject({ status: 403, code: 'FORBIDDEN' });
      }
      await db.update(items).set({ publishAt: later, unpublishAt: new Date(later.getTime() + 1000) }).where(eq(items.id, id));
      for (const body of [{ publishAt: null }, { unpublishAt: null }, { publishAt: past() }]) {
        expect(await patch('nostatus', id, body), JSON.stringify(body)).toMatchObject({ status: 403, code: 'FORBIDDEN' });
      }
      expect(await itemRow(id)).toMatchObject({ publishAt: later });
      expect((await patch('editor', id, { publishAt: null, unpublishAt: null })).status).toBe(200);
      expect(await itemRow(id)).toMatchObject({ publishAt: null, unpublishAt: null });
    });

    it('leaves a caller without `status` free to edit and to send the window back as read', async () => {
      const id = await item();
      await db.update(items).set({ publishAt: later }).where(eq(items.id, id));
      expect((await patch('nostatus', id, { data: { title: 'new' }, publishAt: later.toISOString(), unpublishAt: null })).status).toBe(200);
      expect(await itemRow(id)).toMatchObject({ publishAt: later, data: { title: 'new' } });
    });

    it('holds a publish time to the validation of the permission', async () => {
      const id = await item();
      // `draftonly` may write `status`, as long as the item stays a draft.
      expect(await patch('draftonly', id, { publishAt: past() })).toMatchObject({ status: 403, code: 'FORBIDDEN' });
      expect((await patch('draftonly', id, { status: 'draft' })).status).toBe(200);
      await sweep();
      expect((await itemRow(id)).status).toBe('draft');
    });

    it('needs the same right on create', async () => {
      const make = (fieldsOf: string[]) => key([{ collection: POSTS, action: 'read' }, { collection: POSTS, action: 'create', fields: fieldsOf }]);
      const body = { data: { title: 'n' }, publishAt: past() };
      expect(await call(await make(['title']), 'POST', `/items/${POSTS}`, body)).toMatchObject({ status: 403, code: 'FORBIDDEN' });
      expect((await call(await make(['title']), 'POST', `/items/${POSTS}`, { data: { title: 'n' } })).status).toBe(201);
      expect((await call(await make(['title', 'status']), 'POST', `/items/${POSTS}`, body)).status).toBe(201);
    });

    it('is out of reach of bulk writes, a full replace and a revision restore', async () => {
      const id = await item();
      await db.update(items).set({ publishAt: later }).where(eq(items.id, id));
      const [rev] = await db
        .insert(revisions)
        .values({ siteId: A, collectionId: collectionIds.get(`${A}:${POSTS}`)!, itemId: id, delta: { after: { title: 'old', publishAt: past() } } })
        .returning({ id: revisions.id });
      const svc = itemServiceForPrincipal({ db, siteId: A, userId: uid('nostatus') }, { userId: uid('nostatus'), siteId: A, roleId: null, ip: null, headers: {} });
      await svc.bulk(POSTS, 'update', [{ id, title: 'x', publishAt: past() }]).catch(() => undefined);
      await svc.replace(POSTS, id, { data: { title: 'y' } }).catch(() => undefined);
      await svc.revertRevision(POSTS, id, rev!.id).catch(() => undefined);
      await svc.restoreRevisionFields(POSTS, id, rev!.id).catch(() => undefined);
      const [made] = (await itemServiceForPrincipal({ db, siteId: A, userId: uid('admin') }, { userId: uid('admin'), siteId: A, roleId: null, ip: null, headers: {} })
        .bulk(POSTS, 'create', [{ title: 'made' }])) as Array<{ id: string }>;
      expect(await itemRow(id)).toMatchObject({ publishAt: later, unpublishAt: null, status: 'draft' });
      expect(await itemRow(made!.id)).toMatchObject({ publishAt: null, unpublishAt: null, status: 'draft' });
    });

    it('does not publish an unapproved item of an editorial collection, says why, and publishes it once approved', async () => {
      const states = { draft: null, in_review: 'in_review', rejected: 'rejected' };
      const blocked = await Promise.all(Object.values(states).map(() => item({ collection: GATED })));
      const ids = [...blocked, await item({ collection: GATED }), await item()];
      await db.update(items).set({ publishAt: new Date(Date.now() - 60_000) }).where(inArray(items.id, ids));
      for (const [i, state] of Object.values(states).entries()) {
        await db.update(items).set({ editorialState: state }).where(eq(items.id, blocked[i]!));
      }
      await db.update(items).set({ editorialState: 'approved' }).where(eq(items.id, ids[3]!));

      expect(await sweep()).toBe(2);
      for (const id of blocked) {
        expect((await itemRow(id)).status).toBe('draft');
        expect((await call(await as('editor'), 'GET', `/items/${GATED}/${id}`)).data).toMatchObject({ publishBlockedReason: 'EDITORIAL_GATE_REQUIRED' });
      }
      expect((await itemRow(ids[3]!)).status).toBe('published');
      expect((await itemRow(ids[4]!)).status).toBe('published');
      expect((await call(await as('editor'), 'GET', `/items/${GATED}/${ids[3]}`)).data).not.toHaveProperty('publishBlockedReason');

      await db.update(items).set({ editorialState: 'approved' }).where(eq(items.id, blocked[0]!));
      expect(await sweep()).toBe(1);
      expect((await itemRow(blocked[0]!)).status).toBe('published');
    });

    it('does not publish an item whose approval is withdrawn while the sweep runs', async () => {
      const id = await item({ collection: GATED, editorialState: 'approved' });
      await db.update(items).set({ publishAt: new Date(Date.now() - 60_000) }).where(eq(items.id, id));
      // Withdrawn after the sweep listed the item, before it writes.
      let listed = false;
      const racing = new Proxy(db, {
        get: (target, prop) =>
          prop === 'update'
            ? (table: never) => ({
                set: (values: never) => ({
                  where: (where: never) => ({
                    returning: async (columns: never) => {
                      listed = true;
                      await target.update(items).set({ editorialState: 'draft' }).where(eq(items.id, id));
                      return target.update(table).set(values).where(where).returning(columns);
                    },
                  }),
                }),
              })
            : Reflect.get(target, prop),
      });
      await sweepDuePublish({ db: racing, scope: { include: [A, B] } });
      expect(listed).toBe(true);
      expect(await itemRow(id)).toMatchObject({ status: 'draft', editorialState: 'draft' });
    });
  });

  // ---------- pageview stats ----------

  describe('pageview stats', () => {
    const stats = (from: string, to: string) => `/pageviews/stats?from=${from}&to=${to}`;

    it('answers site administrators only', async () => {
      const path = stats('2026-01-01', '2026-01-31');
      for (const [who, caller] of [...(await powerless()), ['an editor', await as('editor')] as [string, Caller]]) {
        expect(await call(caller, 'GET', path), who).toMatchObject({ status: 403, code: 'FORBIDDEN' });
      }
      expect((await call(await as('admin'), 'GET', path)).status).toBe(200);
    });

    it('counts the views of its own site, for the days asked', async () => {
      const day = (siteId: string, date: string, views: number) => ({ siteId, day: date, path: '/', views, uniques: 1 });
      await db.insert(pageviewDaily).values([day(A, '2026-01-01', 3), day(A, '2026-02-01', 5), day(B, '2026-01-01', 70)]);
      const { data } = await call(await as('admin'), 'GET', stats('2026-01-01', '2026-01-31'));
      expect(data).toMatchObject({ totalViews: 3 });
      expect((await call(await as('admin'), 'GET', '/pageviews/stats')).status).toBe(400);
    });

    it('takes a range of at most 366 days', async () => {
      const admin = await as('admin');
      expect((await call(admin, 'GET', stats('2024-01-01', '2024-12-31'))).status).toBe(200);
      for (const [from, to] of [['2024-01-01', '2025-01-01'], ['2024-02-01', '2024-01-01'], ['2024-13-01', '2024-13-02']] as const) {
        expect(await call(admin, 'GET', stats(from, to)), `${from}..${to}`).toMatchObject({ status: 400, code: 'INVALID_QUERY' });
      }
    });
  });
});
