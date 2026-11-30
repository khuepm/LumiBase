import path from 'node:path';
import react from '@vitejs/plugin-react';
import { defineConfig, type Plugin } from 'vite';
import docsConfig from './docs.config.json';
import pkg from './package.json';
import vitePluginDocsLoader from './src/plugins/vite-plugin-docs-loader';
// Relative path, not the package name: Vite bundles relative imports into the
// config, while the package entry is extensionless TypeScript Node cannot load.
import { injectCfBeacon } from '../../packages/analytics-consent/src/cf-beacon';

// Cloudflare Web Analytics (#1045). Production builds only, and only when the
// deploy sets VITE_CF_BEACON_TOKEN; prerender copies dist/index.html, so every
// prerendered page carries the tag.
const cfBeacon: Plugin = {
  name: 'lumibase-cf-beacon',
  apply: 'build',
  transformIndexHtml: (html) => injectCfBeacon(html, process.env.VITE_CF_BEACON_TOKEN),
};

export default defineConfig({
  // `__APP_VERSION__` is inlined at build time from the package version, which
  // `pnpm version:sync` keeps aligned with the root release version.
  define: {
    __APP_VERSION__: JSON.stringify(pkg.version),
  },
  plugins: [
    react(),
    cfBeacon,
    vitePluginDocsLoader({
      docsDir: path.resolve(__dirname, '../../docs'),
      config: { i18n: docsConfig.i18n },
    }),
  ],
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './src'),
    },
  },
  build:{
    chunkSizeWarningLimit: 1000
  },
  server: {
    port: 5174,
  },
});
