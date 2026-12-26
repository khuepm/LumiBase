import { eq, inArray, sql } from 'drizzle-orm';
import {
  apiKeyPolicies,
  apiKeys,
  organizations,
  permissions,
  policies,
  rolePolicies,
  roles,
  sites,
  userSites,
  users,
  type Database,
} from '@lumibase/database';
import { MemoryCacheProvider, type RuntimeContext } from '@lumibase/runtime';
import type { AppEnv } from '../../env';
import app from '../../index';
import { setRuntimeFactory } from '../../middleware/runtime';
import { createSessionTokenSigner } from '../../services/auth/session-token';
import { TOKEN_AUDIENCE, type TokenAudience } from '../../services/auth/token-audience';
import { provisionSite } from '../../services/site-provisioning';

/**
 * One site with an administrator and members of chosen rights, for tests that
 * ask the whole app (every middleware, real PostgreSQL) who may do what.
 */

export interface Grant {
  collection: string;
  action: string;
  /** Every field when absent. */
  fields?: string[];
}
/** `studio` is the policy's Studio access; no grants means no permission row at all. */
export type Members = Record<string, { studio: boolean; grants?: Grant[] }>;
export interface Reply {
  status: number;
  code: string | undefined;
  // Response bodies are asserted on, not typed.
  data: any;
}

export function accessFixture(prefix: string, members: Members, runtime: Partial<RuntimeContext> = {}) {
  const site = `site_${prefix}`;
  const org = `org_${prefix}`;
  const secret = `${prefix}-access-fixture-secret-0123456789`;
  const people = ['admin', 'boot', ...Object.keys(members)];
  const uid = (who: string) => `usr_${prefix}_${who}`;
  const env = {
    DATABASE_URL: process.env.DATABASE_URL,
    JWT_SECRET: secret,
    LUMIBASE_ENV: 'development',
    LUMIBASE_RUNTIME: 'docker',
  } as unknown as AppEnv['Bindings'];

  async function clean(db: Database) {
    await db.delete(sites).where(eq(sites.id, site));
    await db.delete(organizations).where(eq(organizations.id, org));
    await db.delete(users).where(inArray(users.id, people.map(uid)));
  }
  async function policy(db: Database, name: string, studio: boolean, grants: Grant[]) {
    const id = `pol_${prefix}_${name}`;
    await db.insert(policies).values({ id, siteId: site, name: id, key: id, adminAccess: false, appAccess: studio });
    if (grants.length > 0) {
      await db.insert(permissions).values(grants.map((g) => ({ siteId: site, policyId: id, fields: ['*'], ...g }) as never));
    }
    return id;
  }
  async function setup(db: Database) {
    const cache = new MemoryCacheProvider();
    setRuntimeFactory(() => ({ runtime: 'docker', cache, ...runtime }) as never);
    await clean(db);
    await db.insert(organizations).values({ id: org, slug: org, name: org });
    // The app refuses everything until setup has created a bootstrap admin.
    const [boot] = await db.select({ n: sql`1` }).from(users).where(eq(users.isBootstrap, true)).limit(1);
    await db.insert(users).values(
      people.map((who) => ({ id: uid(who), email: `${who}@${prefix}.test`, status: 'active', isBootstrap: who === 'boot' && !boot })),
    );
    const { administratorRoleId } = await provisionSite(db, { id: site, name: site, organizationId: org });
    await db.insert(userSites).values({ userId: uid('admin'), siteId: site, roleId: administratorRoleId });
    for (const [who, { studio, grants = [] }] of Object.entries(members)) {
      const roleId = `role_${prefix}_${who}`;
      await db.insert(roles).values({ id: roleId, siteId: site, name: who, adminAccess: false, appAccess: false });
      await db.insert(rolePolicies).values({ roleId, policyId: await policy(db, who, studio, grants) });
      await db.insert(userSites).values({ userId: uid(who), siteId: site, roleId });
    }
  }
  async function teardown(db: Database) {
    setRuntimeFactory(null);
    await clean(db);
  }

  /** A session token of a member; `frontend` is the audience of an end user's session. */
  const session = (who: string, audience: TokenAudience = TOKEN_AUDIENCE.studio) =>
    createSessionTokenSigner({ secret, signingKey: null }).sign(
      { userId: uid(who), siteId: site, tokenVersion: 0, tfaVerified: true },
      audience,
      '30m',
    );
  /** An API key of the site; `null` gives it no policy. */
  async function key(db: Database, name: string, grants: Grant[] | null) {
    const token = `lbk_${prefix}_${name}_${crypto.randomUUID()}`;
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token));
    const [row] = await db
      .insert(apiKeys)
      .values({ siteId: site, name, prefix: 'lbk_', tokenHash: Buffer.from(digest).toString('hex') })
      .returning({ id: apiKeys.id });
    if (grants) {
      const policyId = await policy(db, `key_${name}`, false, grants);
      await db.insert(apiKeyPolicies).values({ siteId: site, apiKeyId: row!.id, policyId, priority: 0 });
    }
    return token;
  }
  function request(token: string | null, method: string, path: string, body?: unknown) {
    return app.request(
      path,
      {
        method,
        headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), 'x-lumi-site': site, 'content-type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      },
      env,
    );
  }
  async function call(token: string | null, method: string, path: string, body?: unknown): Promise<Reply> {
    const res = await request(token, method, `/api/v1${path}`, body);
    const text = await res.text();
    const json = text ? (JSON.parse(text) as { data?: unknown; errors?: Array<{ code: string }> }) : {};
    return { status: res.status, code: json.errors?.[0]?.code, data: json.data };
  }
  return { site, uid, env, setup, teardown, session, key, request, call };
}
