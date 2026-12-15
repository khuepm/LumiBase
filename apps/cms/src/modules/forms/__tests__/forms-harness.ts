import { eq, sql } from 'drizzle-orm';
import { nanoid } from 'nanoid';
import { Hono, type MiddlewareHandler } from 'hono';
import { EnvKeyProvider, MemoryCacheProvider, type KeyProvider } from '@lumibase/runtime';
import { permissions, policies, roles, sites, userPolicies, userSites, users, type Database } from '@lumibase/database';
import type { AppEnv, AuthPrincipal } from '../../../env';
import { __resetPermissionProcessCacheForTests } from '../../../services/permission-service';
import { formsRouter } from '../routes';

/** Shared pieces of the forms DB suites: two sites, an admin, limited staff, an app. */

export const A = 'site_forms_a';
export const B = 'site_forms_b';
export const ADMIN = 'usr_forms_admin';
export const EDITOR = 'usr_forms_editor';

export async function cleanForms(db: Database): Promise<void> {
  for (const id of [A, B]) await db.delete(sites).where(eq(sites.id, id));
  for (const id of [ADMIN, EDITOR]) await db.delete(users).where(eq(users.id, id));
}

export async function seedForms(db: Database): Promise<void> {
  await cleanForms(db);
  const org = sql`(SELECT id FROM lumibase_organizations WHERE slug = 'default')`;
  await db.insert(users).values([
    { id: ADMIN, email: 'admin@forms.test', status: 'active' },
    { id: EDITOR, email: 'editor@forms.test', status: 'active' },
  ]);
  for (const siteId of [A, B]) {
    await db.insert(sites).values({ organizationId: org, id: siteId, name: siteId });
    const [role] = await db.insert(roles).values({ siteId, name: 'Admin', adminAccess: true, appAccess: true }).returning({ id: roles.id });
    await db.insert(userSites).values({ siteId, userId: ADMIN, roleId: role!.id });
  }
  await db.insert(userSites).values({ siteId: A, userId: EDITOR });
}

/** Replace the editor's grants on site A. */
export async function grantEditor(db: Database, grants: Array<{ collection: string; action: string; permissions?: unknown }>): Promise<void> {
  __resetPermissionProcessCacheForTests();
  await db.delete(userPolicies).where(eq(userPolicies.userId, EDITOR));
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
}

export function context(db: Database, o: AppOptions): MiddlewareHandler<AppEnv> {
  const cache = o.cache ?? new MemoryCacheProvider();
  return async (c, next) => {
    c.set('siteId', o.siteId ?? A);
    c.set('db', db);
    c.set('runtime', { cache, keys: o.keys } as unknown as AppEnv['Variables']['runtime']);
    const userId = o.userId === undefined ? ADMIN : o.userId;
    c.set('auth', (userId ? { type: 'user', userId, email: `${userId}@forms.test`, roles: [], raw: {} } : { type: 'anonymous' }) as AuthPrincipal);
    await next();
  };
}

export function staffApp(db: Database, o: AppOptions = {}) {
  const app = new Hono<AppEnv>();
  app.use('*', context(db, o));
  app.route('/forms', formsRouter);
  return async (method: string, path: string, body?: unknown) => {
    const res = await app.request(
      `/forms${path === '/' ? '' : path}`,
      { method, headers: { 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) },
      o.env ?? {},
    );
    const text = await res.text();
    return { status: res.status, headers: res.headers, text, json: (text.startsWith('{') ? JSON.parse(text) : {}) as { data?: any; meta?: any; errors?: Array<{ code: string; message: string; field?: string }> } }; // eslint-disable-line @typescript-eslint/no-explicit-any
  };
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
