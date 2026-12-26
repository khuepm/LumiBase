import { eq, sql } from 'drizzle-orm';
import { nanoid } from 'nanoid';
import { Hono, type MiddlewareHandler } from 'hono';
import { EnvKeyProvider, MemoryCacheProvider, MemoryRateLimiter, type EdgeCacheProvider, type KeyProvider } from '@lumibase/runtime';
import { permissions, policies, roles, sites, userPolicies, userSites, users, type Database } from '@lumibase/database';
import type { AppEnv, AuthPrincipal } from '../../../env';
import { __resetPermissionProcessCacheForTests } from '../../../services/permission-service';
import { getPublicForm, postSubmission } from '../public-routes';
import { formsRouter } from '../routes';

/** Shared pieces of the forms DB suites: two sites, an admin, limited staff, an app. */

export const A = 'site_forms_a';
export const B = 'site_forms_b';
export const ADMIN = 'usr_forms_admin';
export const EDITOR = 'usr_forms_editor';
/** Staff of both sites: may sign in to Studio, so forms may write to them. */
export const OPS = 'usr_forms_ops';
export const OPS_EMAIL = 'ops@example.com';

export async function cleanForms(db: Database): Promise<void> {
  for (const id of [A, B]) await db.delete(sites).where(eq(sites.id, id));
  for (const id of [ADMIN, EDITOR, OPS]) await db.delete(users).where(eq(users.id, id));
}

export async function seedForms(db: Database): Promise<void> {
  await cleanForms(db);
  const org = sql`(SELECT id FROM lumibase_organizations WHERE slug = 'default')`;
  await db.insert(users).values([
    { id: ADMIN, email: 'admin@forms.test', status: 'active' },
    { id: EDITOR, email: 'editor@forms.test', status: 'active' },
    { id: OPS, email: OPS_EMAIL, status: 'active' },
  ]);
  for (const siteId of [A, B]) {
    await db.insert(sites).values({ organizationId: org, id: siteId, name: siteId });
    const [role] = await db.insert(roles).values({ siteId, name: 'Admin', adminAccess: true, appAccess: true }).returning({ id: roles.id });
    await db.insert(userSites).values({ siteId, userId: ADMIN, roleId: role!.id });
    await db.insert(userSites).values({ siteId, userId: OPS });
    await db.insert(policies).values({ id: studioPolicy(siteId), siteId, name: 'Studio', appAccess: true });
    await db.insert(userPolicies).values([ADMIN, OPS].map((userId) => ({ siteId, userId, policyId: studioPolicy(siteId) })));
  }
  await db.insert(userSites).values({ siteId: A, userId: EDITOR });
  await db.insert(userPolicies).values({ siteId: A, userId: EDITOR, policyId: studioPolicy(A) });
}

/** The policy that lets a user of the site sign in to Studio, and nothing else. */
export const studioPolicy = (siteId: string) => `pol_forms_studio_${siteId}`;

/** Replace the editor's grants on site A. */
export async function grantEditor(db: Database, grants: Array<{ collection: string; action: string; permissions?: unknown; fields?: string[] }>): Promise<void> {
  __resetPermissionProcessCacheForTests();
  await db.delete(userPolicies).where(eq(userPolicies.userId, EDITOR));
  await db.insert(userPolicies).values({ siteId: A, userId: EDITOR, policyId: studioPolicy(A) });
  if (grants.length === 0) return;
  const policyId = nanoid();
  await db.insert(policies).values({ id: policyId, siteId: A, name: 'Editor' });
  await db.insert(permissions).values(grants.map((g) => ({ siteId: A, policyId, fields: ['*'], permissions: {}, ...g })) as (typeof permissions.$inferInsert)[]);
  await db.insert(userPolicies).values({ siteId: A, userId: EDITOR, policyId });
}

export function testKeys(active = 'k1', entries: Array<[string, string]> = [['k1', Buffer.alloc(32, 7).toString('base64')]]): KeyProvider {
  return new EnvKeyProvider(new Map(entries), active);
}

export interface AppOptions {
  siteId?: string;
  userId?: string | null;
  keys?: KeyProvider;
  env?: Record<string, string>;
  cache?: MemoryCacheProvider;
  edgeCache?: EdgeCacheProvider;
  /** Default: a working one, new for each app. `null` = the deployment has none. */
  rateLimiter?: unknown;
  /** Serve as Node does: the request arrives over a socket from this address. Absent = as a Worker. */
  peer?: string;
}

export function context(db: Database, o: AppOptions): MiddlewareHandler<AppEnv> {
  const cache = o.cache ?? new MemoryCacheProvider();
  const rateLimiter = o.rateLimiter === null ? undefined : (o.rateLimiter ?? new MemoryRateLimiter());
  return async (c, next) => {
    c.set('siteId', o.siteId ?? A);
    c.set('db', db);
    c.set('runtime', { cache, edgeCache: o.edgeCache, keys: o.keys, rateLimiter } as unknown as AppEnv['Variables']['runtime']);
    const userId = o.userId === undefined ? ADMIN : o.userId;
    c.set('auth', (userId ? { type: 'user', userId, email: `${userId}@forms.test`, roles: [], raw: {} } : { type: 'anonymous' }) as AuthPrincipal);
    await next();
  };
}

function caller(app: Hono<AppEnv>, o: AppOptions) {
  return async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const res = await app.request(
      `http://localhost/forms${path === '/' ? '' : path}`,
      { method, headers: { 'content-type': 'application/json', host: 'localhost', ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) },
      { ...o.env, ...(o.peer ? { incoming: { socket: { remoteAddress: o.peer } } } : {}) },
    );
    const text = await res.text();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const json = (text.startsWith('{') ? JSON.parse(text) : {}) as { data?: any; meta?: any; errors?: Array<{ code: string; message: string; field?: string }> };
    return { status: res.status, headers: res.headers, text, json };
  };
}

export function staffApp(db: Database, o: AppOptions = {}) {
  const app = new Hono<AppEnv>();
  app.use('*', context(db, o));
  app.route('/forms', formsRouter);
  return caller(app, o);
}

/** The public plane: no principal at all. */
export function publicApp(db: Database, o: AppOptions = {}) {
  const app = new Hono<AppEnv>();
  app.use('*', context(db, { ...o, userId: null }));
  app.get('/forms/:formId/public', getPublicForm);
  app.post('/forms/:formId/submissions', postSubmission);
  return caller(app, o);
}

export const CONTACT = {
  key: 'contact',
  name: 'Contact us',
  status: 'active',
  fields: [
    { name: 'name', type: 'string', interface: 'input', label: 'Name', required: true },
    { name: 'email', type: 'string', interface: 'input', label: 'Email', required: true, validation: { rules: [{ rule: 'email' }] } },
    { name: 'message', type: 'text', interface: 'textarea', label: 'Message' },
  ],
};
