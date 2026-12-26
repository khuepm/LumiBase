import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { eq } from 'drizzle-orm';
import { SignJWT, exportJWK, generateKeyPair } from 'jose';
import { apiKeys, authExternalIssuers, organizations, users, type Database } from '@lumibase/database';
import app from '../index';
import { createPlaintextToken } from '../services/api-key-token';
import { TOKEN_AUDIENCE } from '../services/auth/token-audience';
import { accessFixture } from './helpers/access-fixture';
import { connectDbIntegration, hasDbIntegrationUrl } from './helpers/db-harness';
import { ALL, OPEN_ROUTES, type Principal } from './route-authz-allowlist';

/**
 * Every mounted route, asked by five callers who were given nothing: a member
 * with Studio access and no permission, an end user, an API key without a
 * policy, a key of another organization, and an MCP connector (OAuth) token of
 * a member without permission. A route that answers any of them with something other than 401 or 403
 * has to be listed in `route-authz-allowlist.ts` with the reason.
 *
 * Red here means one of:
 * - "not refused": a new route has no access check, or checks after it reads the
 *   request. Add the check first; list the route only when it is open on purpose.
 * - "listed, but refused or gone": delete the line, so that the list stays true.
 */

const CONCURRENCY = 12;
/** Streams answer with headers at once; anything slower than this has let the caller in. */
const TIMEOUT_MS = 10_000;
/** Upload routes refuse a file type before they look at the caller, so these get an allowed one. */
const COLLECTION = 'posts';
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const UPLOADS = new Set(['POST /api/v1/media/:key{.+}', 'PUT /api/v1/files/:id/content']);
/** Requests that pass validation, for routes that validate before they look at the caller. */
const BODIES: Record<string, unknown> = {
  'POST /api/v1/files': { filenameDisk: 'missing.png', filenameDownload: 'missing.png', mime: 'image/png' },
  'POST /api/v1/imports': [{ data: { title: 'x' } }],
  'POST /api/v1/releases': { name: 'x' },
  'POST /api/v1/shares': { collection: COLLECTION, itemId: 'missing', roleId: 'role_ras_member' },
  'POST /api/v1/preview/token': { collection: COLLECTION, itemId: 'missing' },
};
const QUERIES: Record<string, string> = { 'POST /api/v1/imports': `?collection=${COLLECTION}&format=json` };

const OTHER_ORG = 'org_ras_other';
const CONNECTOR = 'ras-connector';
const fx = accessFixture('ras', { member: { studio: true } });

describe.skipIf(!hasDbIntegrationUrl)('route access sweep — DB integration', () => {
  let db: Database;
  let idp: Server | undefined;

  const cleanOthers = async () => {
    await db.delete(organizations).where(eq(organizations.id, OTHER_ORG));
    await db.delete(users).where(eq(users.externalId, CONNECTOR));
  };

  /** What an authorization server issues to an MCP client for a member without permission. */
  async function connectorToken(): Promise<string> {
    const { publicKey, privateKey } = await generateKeyPair('ES256');
    const jwks = JSON.stringify({ keys: [{ ...(await exportJWK(publicKey)), kid: 'k', alg: 'ES256' }] });
    idp = createServer((_req, res) => res.setHeader('content-type', 'application/json').end(jwks));
    await new Promise<void>((resolve) => idp!.listen(0, '127.0.0.1', resolve));
    const issuer = `http://127.0.0.1:${(idp.address() as AddressInfo).port}`;
    const resource = 'http://localhost/api/v1/mcp';
    await db.insert(authExternalIssuers).values({
      siteId: fx.site,
      issuer,
      jwksUri: `${issuer}/jwks`,
      audience: [resource],
      algorithms: ['ES256'],
      claimMapping: { email: 'email', roles: 'roles', externalId: 'sub' },
      roleMapping: {},
      defaultRoleId: 'role_ras_member',
      jitProvisioning: true,
      enabled: true,
    });
    return new SignJWT({ email: 'connector@ras.test', scope: 'mcp:read mcp:write' })
      .setProtectedHeader({ alg: 'ES256', kid: 'k' })
      .setIssuer(issuer)
      .setAudience(resource)
      .setSubject(CONNECTOR)
      .setIssuedAt()
      .setExpirationTime('30m')
      .sign(privateKey);
  }
  /** An organization key administers every site of its organization, so this one belongs to another. */
  async function organizationKey(): Promise<string> {
    await db.insert(organizations).values({ id: OTHER_ORG, slug: OTHER_ORG, name: OTHER_ORG });
    const { token, prefix, tokenHash } = await createPlaintextToken({ scope: 'organization' });
    await db.insert(apiKeys).values({ name: 'sweep', scope: 'organization', organizationId: OTHER_ORG, prefix, tokenHash });
    return token;
  }

  beforeAll(async () => {
    db = await connectDbIntegration('route-authz-sweep');
    // Most of these requests fail on purpose.
    for (const method of ['error', 'warn', 'log', 'info'] as const) vi.spyOn(console, method).mockImplementation(() => {});
    await cleanOthers();
    await fx.setup(db);
  });
  afterAll(async () => {
    vi.restoreAllMocks();
    idp?.close();
    if (!db) return;
    await fx.teardown(db);
    await cleanOthers();
  });

  async function refused(token: string, route: string): Promise<boolean> {
    const [method, pattern] = route.split(' ') as [string, string];
    const path = pattern.replace(/\/:[^/]+\{\.\+\}/, '/missing.png').replace(/\/:[^/]+/g, '/missing').replace(/\*/g, 'x');
    const upload = UPLOADS.has(route);
    const body = ['GET', 'HEAD', 'OPTIONS'].includes(method) ? undefined : upload ? PNG : JSON.stringify(BODIES[route] ?? {});
    const response = app.request(
      path + (QUERIES[route] ?? ''),
      {
        method,
        headers: { authorization: `Bearer ${token}`, 'x-lumi-site': fx.site, 'content-type': upload ? 'image/png' : 'application/json' },
        body,
      },
      fx.env,
    );
    let timer: ReturnType<typeof setTimeout>;
    const timeout = new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), TIMEOUT_MS); });
    const res = await Promise.race([Promise.resolve(response), timeout]).finally(() => clearTimeout(timer));
    void res?.body?.cancel().catch(() => {});
    return res?.status === 401 || res?.status === 403;
  }

  it('only listed routes answer a caller who was given nothing', { timeout: 180_000 }, async () => {
    const tokens: Record<Principal, string> = {
      member: await fx.session('member'),
      'end user': await fx.session('member', TOKEN_AUDIENCE.frontend),
      'API key': await fx.key(db, 'sweep', null),
      'organization key': await organizationKey(),
      'connector token': await connectorToken(),
    };
    const routes = [...new Set(app.routes.filter((r) => r.method !== 'ALL').map((r) => `${r.method} ${r.path}`))];
    expect(routes.length).toBeGreaterThan(500);

    const open: string[] = [];
    const queue = [...routes];
    await Promise.all(
      Array.from({ length: CONCURRENCY }, async () => {
        for (let route = queue.shift(); route; route = queue.shift()) {
          for (const who of ALL) if (!(await refused(tokens[who], route))) open.push(`${route} — ${who}`);
        }
      }),
    );

    const listed = OPEN_ROUTES.flatMap(({ who = ALL, routes: group }) => group.flatMap((route) => who.map((w) => `${route} — ${w}`)));
    expect(listed.length, 'a route is listed twice').toBe(new Set(listed).size);
    expect(
      {
        'not refused, and not listed': open.filter((entry) => !listed.includes(entry)).sort(),
        'listed, but refused or gone': listed.filter((entry) => !open.includes(entry)).sort(),
      },
      'see the comment at the top of this file',
    ).toEqual({ 'not refused, and not listed': [], 'listed, but refused or gone': [] });
  });
});
