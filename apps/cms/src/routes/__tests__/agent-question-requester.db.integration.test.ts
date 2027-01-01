import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { and, eq, inArray } from 'drizzle-orm';
import { Hono } from 'hono';
import { agentApprovals, permissions, policies, rolePolicies, roles, userSites, users, type Database } from '@lumibase/database';
import type { RuntimeContext } from '@lumibase/runtime';
import { approvalFixture } from '../../__tests__/helpers/approval-fixture';
import { connectDbIntegration, hasDbIntegrationUrl } from '../../__tests__/helpers/db-harness';
import type { AppEnv, AuthPrincipal } from '../../env';
import app from '../../index';
import { withControlPlaneAccessGuard } from '../../middleware/control-plane-access-guard';
import { AISecureHarness } from '../../services/ai-harness';
import { createSessionTokenSigner } from '../../services/auth/session-token';
import { TOKEN_AUDIENCE } from '../../services/auth/token-audience';
import { agentRouter } from '../agent';

/**
 * The person whose run asked a question reads and answers it without being an
 * administrator (B207), and nothing else under `/agent` opens with it.
 */
describe.skipIf(!hasDbIntegrationUrl)('questions answered by their requester — DB integration', () => {
  let db: Database;
  const f = approvalFixture(() => db, 'question_req');
  const EDITOR = 'usr_question_editor';
  const COLLEAGUE = 'usr_question_colleague';
  const BOOTSTRAP = 'usr_question_bootstrap';
  const people = [EDITOR, COLLEAGUE, BOOTSTRAP];
  const SECRET = 'question-requester-test-secret-0123456789';

  const removePeople = () => db.delete(users).where(inArray(users.id, people));

  beforeAll(async () => {
    db = await connectDbIntegration('agent-question-requester');
  });
  beforeEach(async () => {
    await f.setup();
    await removePeople();
    // The full app refuses everything until setup has created a bootstrap admin.
    const [bootstrap] = await db.select({ id: users.id }).from(users).where(eq(users.isBootstrap, true)).limit(1);
    if (!bootstrap) await db.insert(users).values({ id: BOOTSTRAP, email: 'question-boot@example.dev', isBootstrap: true });
    await db.insert(users).values([EDITOR, COLLEAGUE].map((id) => ({ id, email: `${id}@example.dev` })));
    await db.insert(roles).values({ id: 'role_question_editor', siteId: f.SITE, name: 'Question editor', adminAccess: false, appAccess: true });
    await db.insert(policies).values({ id: 'pol_question', siteId: f.SITE, name: 'Question editor', key: 'question-editor', adminAccess: false, appAccess: true });
    await db.insert(permissions).values({ siteId: f.SITE, policyId: 'pol_question', collection: 'posts', action: 'read', fields: ['*'] });
    await db.insert(rolePolicies).values({ roleId: 'role_question_editor', policyId: 'pol_question' });
    await db.insert(userSites).values([EDITOR, COLLEAGUE].map((userId) => ({ userId, siteId: f.SITE, roleId: 'role_question_editor' })));
  });
  afterAll(async () => {
    if (!db) return;
    await f.cleanup();
    await removePeople();
  });

  async function ask(siteId = f.SITE, userId = EDITOR) {
    const result = await new AISecureHarness({ db, siteId, enableAgentHarnessAudit: true }).execute(
      'askUser',
      { question: 'Formal or casual?' },
      ['items:read'],
      undefined,
      { agentName: 'writer', requestedByPrincipal: { kind: 'principal', ref: { type: 'user', siteId, userId } } },
    );
    expect(result.status).toBe('waiting_user');
    return { id: result.questionId!, runId: result.runId! };
  }

  type Reply = { status: number; code: string | undefined };
  const reply = async (res: Response): Promise<Reply> => ({
    status: res.status,
    code: ((await res.json().catch(() => ({}))) as { errors?: Array<{ code: string }> }).errors?.[0]?.code,
  });
  const init = (method: string, body?: unknown, headers: Record<string, string> = {}): RequestInit => ({
    method,
    headers: { 'content-type': 'application/json', ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

  /** The guard and the router with a principal already resolved. */
  async function as(auth: AuthPrincipal, method: string, path: string, body?: unknown): Promise<Reply> {
    const guarded = new Hono<AppEnv>();
    guarded.use('*', async (c, next) => {
      c.set('db', db);
      c.set('siteId', f.SITE);
      c.set('auth', auth);
      c.set('runtime', {} as RuntimeContext);
      await next();
    });
    guarded.use('*', withControlPlaneAccessGuard());
    guarded.route('/api/v1/agent', agentRouter);
    return reply(await guarded.request(`/api/v1/agent${path}`, init(method, body), {}));
  }
  const session = (userId: string, over: Partial<AuthPrincipal> = {}): AuthPrincipal => ({
    type: 'user',
    userId,
    roles: ['role_question_editor'],
    raw: { aud: TOKEN_AUDIENCE.studio },
    ...over,
  });
  const REFUSED: Reply = { status: 403, code: 'CONTROL_PLANE_FORBIDDEN' };

  it('through the whole app, with a real session: the requester answers and the run resumes', async () => {
    const env = { DATABASE_URL: process.env.DATABASE_URL, JWT_SECRET: SECRET, LUMIBASE_ENV: 'development' };
    const token = await createSessionTokenSigner({ secret: SECRET, signingKey: null }).sign(
      { userId: EDITOR, siteId: f.SITE, tokenVersion: 0, tfaVerified: true },
      TOKEN_AUDIENCE.studio,
      '5m',
    );
    const call = async (method: string, path: string, body?: unknown) =>
      reply(await app.request(`/api/v1/agent${path}`, init(method, body, { authorization: `Bearer ${token}`, 'x-lumi-site': f.SITE }), env));

    const { id, runId } = await ask();
    expect(await call('GET', '/questions')).toEqual(REFUSED);
    expect(await call('GET', '/approvals')).toEqual(REFUSED);
    expect(await call('GET', `/questions/${id}`)).toEqual({ status: 200, code: undefined });
    expect(await call('POST', `/questions/${id}/answer`, { answer: 'casual' })).toEqual({ status: 200, code: undefined });
    expect((await f.run(runId)).status).toBe('succeeded');
  });

  it('a colleague cannot see it or answer it', async () => {
    const { id } = await ask();
    expect(await as(session(COLLEAGUE), 'GET', `/questions/${id}`)).toEqual({ status: 404, code: 'NOT_FOUND' });
    expect(await as(session(COLLEAGUE), 'GET', '/questions/no-such-question')).toEqual({ status: 404, code: 'NOT_FOUND' });
    expect(await as(session(COLLEAGUE), 'POST', `/questions/${id}/answer`, { answer: 'x' })).toEqual({ status: 403, code: 'FORBIDDEN' });
    expect((await f.approval(id)).status).toBe('pending');
  });

  it('an administrator still reads and answers any question', async () => {
    const { id } = await ask();
    const admin = session(f.ADMIN, { roles: ['admin'] });
    expect((await as(admin, 'GET', `/questions/${id}`)).status).toBe(200);
    expect((await as(admin, 'POST', `/questions/${id}/answer`, { answer: 'x' })).status).toBe(200);
  });

  it('nothing else under /agent opens for the requester', async () => {
    const { id } = await ask();
    const { agentId } = await f.park({}, 'deleteCollection', { name: 'posts' });
    const closed: Array<[string, string]> = [
      ['GET', '/questions'],
      ['GET', '/questions/'],
      ['GET', '/approvals'],
      ['GET', '/approvals/policy'],
      ['POST', `/approvals/${agentId}/decide`],
      ['GET', '/runs'],
      ['POST', `/questions/${id}`],
      ['PUT', `/questions/${id}/answer`],
      ['GET', `/questions/${id}/answer`],
      ['POST', `/questions/${id}/answer/extra`],
      ['POST', '/questions//answer'],
      ['DELETE', `/questions/${id}`],
    ];
    for (const [method, path] of closed) {
      expect(await as(session(EDITOR), method, path, method === 'GET' ? undefined : { answer: 'x', decision: 'approved' }), `${method} ${path}`).toEqual(REFUSED);
    }
  });

  it('only a person acting for themselves: credentials an agent could hold stop at the guard', async () => {
    const { id } = await ask();
    const principals: Record<string, AuthPrincipal> = {
      'API key': session(EDITOR, { type: 'api_key', apiKeyId: 'key_1' }),
      'key id on a session': session(EDITOR, { apiKeyId: 'key_1' }),
      'OAuth client': session(EDITOR, { oauth: {} } as Partial<AuthPrincipal>),
      delegated: session(EDITOR, { delegatedBy: f.ADMIN } as Partial<AuthPrincipal>),
      impersonation: session(EDITOR, { raw: { aud: TOKEN_AUDIENCE.studio, act: { sub: f.ADMIN } } }),
      'frontend session': session(EDITOR, { raw: { aud: TOKEN_AUDIENCE.frontend }, isFrontendUser: true }),
      anonymous: { type: 'anonymous', roles: [], raw: {} },
    };
    for (const [label, auth] of Object.entries(principals)) {
      expect(await as(auth, 'GET', `/questions/${id}`), label).toEqual(REFUSED);
      expect(await as(auth, 'POST', `/questions/${id}/answer`, { answer: 'x' }), label).toEqual(REFUSED);
    }
    expect((await f.approval(id)).status).toBe('pending');
  });

  it('a question of another site does not exist here', async () => {
    const { id } = await ask(f.OTHER, f.ADMIN);
    expect((await as(session(f.ADMIN, { roles: ['admin'] }), 'GET', `/questions/${id}`)).status).toBe(404);
    expect((await as(session(EDITOR), 'POST', `/questions/${id}/answer`, { answer: 'x' })).status).toBe(404);
  });

  it('a requester removed from the site can no longer answer', async () => {
    const { id } = await ask();
    await db.delete(userSites).where(and(eq(userSites.userId, EDITOR), eq(userSites.siteId, f.SITE)));
    expect([403, 404]).toContain((await as(session(EDITOR), 'GET', `/questions/${id}`)).status);
    expect([403, 409]).toContain((await as(session(EDITOR), 'POST', `/questions/${id}/answer`, { answer: 'x' })).status);
    const [row] = await db.select().from(agentApprovals).where(eq(agentApprovals.id, id));
    expect(row!.status).toBe('pending');
  });
});
