import { z } from 'zod';
import { defineFeature } from '../define';

export const featureDescriptor = defineFeature({
  key: 'greeter',
  title: 'Greeter',
  description: 'Greets visitors of the site.',
  owner: '.kiro/specs/greeter',
  schemaVersion: 1,
  docs: 'features/greeter.md',
  // Main switch: a key declared in modules/release-flags/registry.ts.
  // Leave it out when the feature is always on.
  flag: 'greeter',
  config: [
    {
      id: 'pauseMinutes',
      settingsKey: 'greeter',
      field: 'pauseMinutes',
      // `.nullable()` because here `null` means something: never greet twice.
      schema: z.number().int().min(1).max(1440).nullable(),
      default: 60,
      description: 'Minutes before the same visitor is greeted again; null for never.',
      agentProposable: true,
    },
  ],
  dependsOn: [],
  requires: { env: [{ name: 'GREETER_URL', when: 'enabled', reason: 'Where greetings are sent.' }] },
  checks: [
    {
      id: 'pauseIsShort',
      title: 'Visitors are not greeted too often',
      phases: ['preflight', 'verify'],
      run: async (ctx) =>
        typeof ctx.config.pauseMinutes === 'number' && ctx.config.pauseMinutes < 5
          ? { status: 'warn', code: 'GREETER_PAUSE_SHORT', message: 'Visitors may be greeted very often.', target: 'pauseMinutes' }
          : { status: 'pass' },
    },
  ],
  disable: { effect: 'Visitors are no longer greeted.', retainsData: true },
});
