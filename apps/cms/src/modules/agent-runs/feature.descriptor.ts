import { defineFeature } from '../feature-catalog/define';
import { agentRunSchemaReady } from './schema-check';

export const featureDescriptor = defineFeature({
  key: 'agent-runs',
  title: 'Agent run contract',
  description:
    'Orchestrators outside LumiBase submit agent goals, follow their runs and read versioned results. API keys bound to one external agent are a separate switch.',
  owner: '#1116',
  schemaVersion: 1,
  docs: 'features/agent-run-contract.md',
  // No main switch: administrators use the contract without it.
  subFlags: ['agent-runs.scoped-credentials'],
  config: [],
  dependsOn: [],
  requires: { migrations: ['0096_agent_run_contract'] },
  checks: [
    {
      id: 'schemaReady',
      title: 'The database has the columns of the run contract',
      phases: ['preflight', 'verify'],
      run: async ({ db }) =>
        (await agentRunSchemaReady(db))
          ? { status: 'pass' }
          : {
              status: 'fail',
              code: 'MIGRATION_PENDING',
              message: 'Migration 0096_agent_run_contract has not been applied to this database.',
              remediation: { actor: 'operator', hint: 'Apply the pending database migrations.' },
            },
    },
    {
      id: 'queueConfigured',
      title: 'The deployment can execute submitted goals',
      phases: ['preflight', 'verify'],
      run: async ({ hasProvider }) =>
        (await hasProvider('queue'))
          ? { status: 'pass' }
          : {
              status: 'warn',
              code: 'ASYNC_UNAVAILABLE',
              message: 'The deployment has no queue, so goals with execution "async" are refused.',
              remediation: { actor: 'operator', hint: 'Configure the queue that serves agent runs.' },
            },
    },
  ],
  disable: {
    effect: 'Agent-scoped API keys are refused on every agent route.',
    retainsData: true,
    stillRuns: 'Runs that were already submitted; cancel them or revoke the key to stop them.',
  },
});
