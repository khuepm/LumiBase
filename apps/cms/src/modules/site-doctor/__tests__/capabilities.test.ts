import type { Database } from '@lumibase/database';
import { describe, expect, it } from 'vitest';
import { capabilityFacts } from '../capabilities';
import { testRuntime } from './doctor-harness';

const facts = async (env: Record<string, unknown>, runtime = testRuntime()) => {
  const all = await capabilityFacts({ db: {} as Database, siteId: 'site', env, runtime });
  return Object.fromEntries(all.map(({ status, findings }) => [status.capability, [status.evidence, findings.map((f) => f.code)]]));
};
const OFF_WORKERS = { search: ['not_configured', ['PROVIDER_MISSING']], queue: ['not_configured', ['PROVIDER_MISSING']], storage: ['not_configured', ['PROVIDER_MISSING']], cache: ['not_configured', ['PROVIDER_MISSING']] };

describe('capabilityFacts', () => {
  it('Docker without any configuration', async () => {
    expect(await facts({})).toEqual({
      llm: ['not_configured', ['LLM_ECHO_ONLY']],
      email: ['not_configured', ['EMAIL_TRANSPORT_MISSING']],
      search: ['unknown', ['PROVIDER_STATE_UNKNOWN']],
      queue: ['configured', ['PROVIDER_UNVERIFIED']],
      storage: ['configured', ['PROVIDER_UNVERIFIED']],
      cache: ['configured', ['PROVIDER_UNVERIFIED']],
    });
  });

  it('never calls a configured provider verified', async () => {
    expect(await facts({ LLM_PROVIDER: 'openai', OPENAI_API_KEY: 'sk-canary', LUMIBASE_SMTP_URL: 'smtp://localhost:1', LUMIBASE_MAIL_FROM: 'a@b.example', MEILISEARCH_HOST: 'http://m' })).toMatchObject({
      llm: ['configured', ['PROVIDER_UNVERIFIED']], email: ['configured', ['PROVIDER_UNVERIFIED']], search: ['configured', ['PROVIDER_UNVERIFIED']],
    });
  });

  it('Workers without bindings: MailChannels, which nobody configured, is unknown', async () => {
    expect(await facts({ LUMIBASE_RUNTIME: 'cloudflare' }, testRuntime({ runtime: 'cloudflare' } as never))).toMatchObject({
      ...OFF_WORKERS, email: ['unknown', ['PROVIDER_STATE_UNKNOWN', 'EMAIL_FROM_DEFAULT']],
    });
  });

  it('names no provider, model or host', async () => {
    const all = await capabilityFacts({ db: {} as Database, siteId: 'site', runtime: testRuntime(), env: { LLM_PROVIDER: 'openai', LLM_MODEL: 'canary-model', OPENAI_API_KEY: 'sk-canary', LUMIBASE_SMTP_URL: 'smtp://u:canary@canary-host:1' } });
    expect(JSON.stringify(all)).not.toMatch(/openai|canary|smtp/i);
  });
});
