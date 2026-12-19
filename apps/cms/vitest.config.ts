import { defineConfig } from 'vitest/config';

/**
 * When `DATABASE_URL` is set, the suite's `*.integration.test.ts` /
 * `*.db.integration.test.ts` files run against ONE shared Postgres and each
 * resets shared tables (`users`, `audit_log`, `sites`, …) in `beforeEach`.
 * Running those files in parallel lets one file's TRUNCATE wipe another
 * file's fixtures mid-test, so we serialize file execution whenever a
 * database is configured. Without `DATABASE_URL` those suites self-skip and
 * the remaining pure/property tests run in parallel with a bounded worker pool.
 */
const hasDatabase = Boolean(process.env.DATABASE_URL);

export default defineConfig({
  test: {
    globals: true,
    // Keep isolated file workers bounded when Turbo runs package suites together.
    // Hundreds of concurrent imports can otherwise exhaust memory/worker startup.
    maxWorkers: 4,
    testTimeout: 15_000,
    // `eval/` holds the Jev benchmark harness (#513); it is outside `src/`
    // so it never reaches the Worker bundle, but its tests still run here.
    include: ['src/**/*.{test,spec}.ts', 'src/**/*.property.test.ts', 'eval/**/*.test.ts'],
    // One file at a time only when a real DB is shared across suites.
    fileParallelism: !hasDatabase,
    // GraphQL Yoga and envelop must load the same `graphql` module instance
    // as our schema builder; externalised, Node picks the CJS build while Vite
    // gives our code the ESM one, and Yoga then refuses the schema as "from
    // another module or realm". A bundle has one copy, so this is test-only.
    server: { deps: { inline: [/graphql-yoga/, /@graphql-yoga\//, /@envelop\//, /@graphql-tools\//] } },
  },
});
