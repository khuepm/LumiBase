// Bundle the CLI into one self-contained ESM file for npm. The workspace
// packages (@lumibase/contracts, @lumibase/extensions) are private source
// packages, so they are inlined; esbuild stays an external runtime dependency
// (it ships its own prebuilt binaries — no native build step on install).
import { chmodSync, mkdirSync, rmSync } from 'node:fs';
import { build } from 'esbuild';

rmSync('dist', { recursive: true, force: true });
mkdirSync('dist', { recursive: true });

await build({
  entryPoints: ['src/cli.ts'],
  outfile: 'dist/cli.js',
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node22',
  external: ['esbuild'],
  legalComments: 'none',
  // The source's own `#!/usr/bin/env node` line is preserved by esbuild; the
  // banner gives bundled CJS deps a `require` under ESM.
  banner: { js: "import { createRequire as __lbCreateRequire } from 'node:module'; const require = __lbCreateRequire(import.meta.url);" },
});
chmodSync('dist/cli.js', 0o755);
