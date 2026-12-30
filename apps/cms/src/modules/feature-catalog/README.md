# Feature catalog — adding a descriptor

A feature that can be switched, configured or checked per site describes itself in **one new
file**, `feature.descriptor.ts`, in the folder of the module that owns it. It must export
`featureDescriptor`. Spec: `.kiro/specs/feature-lifecycle/`.

Rules:

- Import only `defineFeature` (`../feature-catalog/define`), `zod`, types, and light readers of
  your own module. No router, no harness, no catalog registry: that would create an import cycle.
- Do not edit a shared list. `registry.ts` (owned by E01) imports the descriptors; a test fails
  when one is missing.
- A release flag the descriptor names must exist in `modules/release-flags/registry.ts`, and
  belongs to one feature only.
- Never declare a config field for a secret. Name the environment variable in `requires.env`.
- A config field is one top-level field of a settings object. `null` is a value, stored only if
  the schema accepts it; an absent field means `default`.
- Checks only read. They run in a `READ ONLY` transaction with a 2 second limit and must filter
  every query on `ctx.siteId`.
- Switching a feature off must keep its data (`disable.retainsData: true`).

Example (`__tests__/example-descriptor.ts`, compiled and tested):

```ts
import { z } from 'zod';
import { defineFeature } from '../feature-catalog/define';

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
```

A feature without a `flag` has no single "on". If a config field is what switches it on (like
`enabled` of `ai-decisions`), an unmet `requires` is only a warning; return a `fail` from a check of
your own where it must block.

`defineFeature` throws on a malformed descriptor, so importing the file in a unit test is enough
to validate it. Then run:

```bash
pnpm -F @lumibase/cms typecheck
pnpm -F @lumibase/cms exec vitest run src/modules/<your-module> src/modules/feature-catalog
```
