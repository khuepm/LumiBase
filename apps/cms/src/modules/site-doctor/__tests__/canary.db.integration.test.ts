import type { Database } from '@lumibase/database';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { connectDbIntegration, hasDbIntegrationUrl } from '../../../__tests__/helpers/db-harness';
import { breakSite, cleanSites, doctorFor, dropDoctorSites, switchOn, testRuntime } from './doctor-harness';

const A = 'site_doctor_canary';
const CANARY = 'c4n4ry';

/** What the deployment is configured with, and what its providers say when they fail, stays on the server. */
describe.skipIf(!hasDbIntegrationUrl)('site doctor canary', () => {
  let db: Database;
  beforeAll(async () => {
    db = await connectDbIntegration('site-doctor-canary');
  });
  beforeEach(async () => cleanSites(db, [A]));
  afterAll(async () => dropDoctorSites(db, [A]));

  const SECRETS = {
    LUMIBASE_SMTP_URL: `smtp://u:${CANARY}@${CANARY}.example:25`, MEILISEARCH_HOST: `http://${CANARY}.example`, MEILISEARCH_API_KEY: CANARY,
    REDIS_URL: `redis://:${CANARY}@${CANARY}`, DATABASE_URL: `postgres://u:${CANARY}@${CANARY}/db`, OPENAI_API_KEY: `sk-${CANARY}`,
    ANTHROPIC_API_KEY: `sk-ant-${CANARY}`, LLM_MODEL: `${CANARY}-model`, LLM_PROVIDER: 'openai', LUMIBASE_MAIL_FROM: `${CANARY}@x.example`,
  };

  it.each(['docker', 'cloudflare'])('no secret, host, model or site text in the report on %s', async (kind) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const fail = async () => { throw new Error(`refused by ${CANARY}`); };
    const runtime = testRuntime({
      runtime: kind, cache: { get: fail, getEntry: fail, set: fail, delete: fail }, storage: { list: fail }, search: { getIndex: fail }, queue: { getStatus: fail },
      keys: { listKeys: fail }, rateLimiter: { consume: fail, limit: fail },
    } as never);
    await breakSite(db, A, CANARY);
    const flags = await switchOn(db, A, 'forms', 'flows.mail');
    const env = { ...flags, ...SECRETS, LUMIBASE_RUNTIME: kind, QUEUES: {}, MEDIA: {}, CONFIG_CACHE: {} };
    const report = await doctorFor(db, A, { env, runtime }).report();
    expect(report.findings.map((f) => f.code)).toEqual(expect.arrayContaining(['PROVIDER_UNREACHABLE', 'CONDITION_LEGACY']));
    // The SLO rows name intents on purpose: whoever reads the report may read them.
    expect(JSON.stringify({ ...report, slo: null })).not.toContain(CANARY);
    expect(JSON.stringify(report)).not.toMatch(/openai|smtp:/i);
    warn.mockRestore();
  });
});
