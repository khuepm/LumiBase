import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { Database } from '@lumibase/database';
import { describe, expect, it } from 'vitest';
import type { FeatureCheckContext } from '../../feature-catalog/types';
import { RELEASE_FLAGS, organizationDefaultable } from '../../release-flags/registry';
import { featureDescriptor } from '../feature.descriptor';

const REPO = resolve(__dirname, '../../../../../..');
const ALL = ['lumibase_api_keys.agent_scope', 'lumibase_agent_goals.owner_agent', 'lumibase_agent_goals.dispatch_key', 'lumibase_agent_runs.principal_agent_scope'];

const run = (id: string, columns: string[], queue = true) =>
  featureDescriptor.checks
    .find((check) => check.id === id)!
    .run({
      db: { execute: async () => columns.map((name) => ({ name })) } as unknown as Database,
      hasProvider: async (name: string) => name === 'queue' && queue,
    } as unknown as FeatureCheckContext);

describe('the agent-runs feature descriptor (#1116)', () => {
  it('names a flag that only a person may switch on', () => {
    const [key] = featureDescriptor.subFlags!;
    const flag = RELEASE_FLAGS.get(key!)!;
    expect(flag).toMatchObject({ stage: 'dark', siteToggle: true, siteDefault: false, humanOnly: true });
    expect(organizationDefaultable(flag)).toBe(false);
  });

  it('names a docs page with a runbook, and a migration that exists', () => {
    expect(readFileSync(resolve(REPO, 'docs/en', featureDescriptor.docs), 'utf8')).toContain('## Agent runbook');
    for (const tag of featureDescriptor.requires.migrations!) {
      expect(existsSync(resolve(REPO, 'packages/database/drizzle', `${tag}.sql`)), tag).toBe(true);
    }
  });

  it('fails when any column of the migration is missing', async () => {
    expect(await run('schemaReady', ALL)).toEqual({ status: 'pass' });
    for (const column of ALL) {
      expect(await run('schemaReady', ALL.filter((name) => name !== column)), column).toMatchObject({ status: 'fail', code: 'MIGRATION_PENDING' });
    }
  });

  it('warns when nothing can execute a submitted goal', async () => {
    expect(await run('queueConfigured', ALL)).toEqual({ status: 'pass' });
    expect(await run('queueConfigured', ALL, false)).toMatchObject({ status: 'warn', code: 'ASYNC_UNAVAILABLE' });
  });
});
