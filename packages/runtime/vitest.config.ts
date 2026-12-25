import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globals: true,
    include: ['src/**/*.{test,spec}.ts'],
    // `pinned-fetch-round3.test.ts` forces garbage collections (and fails
    // without `globalThis.gc`, rather than skipping).
    execArgv: ['--expose-gc'],
  },
});
