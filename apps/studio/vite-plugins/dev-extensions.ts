import { existsSync } from 'node:fs';
import path from 'node:path';
import type { Plugin, ViteDevServer } from 'vite';

// NOTE: `@lumibase/extensions` is never imported by Node here — neither at the
// top level nor with a dynamic `import()`. The package ships as `.ts` source
// with `"type": "module"`, and so does `@lumibase/contracts` behind it; their
// relative imports carry no file extension (`./discovery`). Vite externalizes
// every bare import of this config, so any `import('@lumibase/extensions')`
// written in this file is run by Node's own ESM loader, which strips types but
// does not resolve extensionless specifiers: ERR_MODULE_NOT_FOUND. A static
// import breaks config loading (and `vite build`); a dynamic one in `load()`
// turns every request for the virtual module into an internal server error and
// puts Vite's error overlay over the app.
//
// The package is loaded through the dev server's own module pipeline instead
// (`server.ssrLoadModule`), which transpiles workspace source and resolves it
// the way Studio's own code is resolved. Only the type is imported here.
import type * as ExtensionsModule from '@lumibase/extensions';

/**
 * Dev-only Vite plugin: auto-detect UI extensions from the source `extensions/`
 * folder (a local checkout of `lumibase-ai/extensions`, see
 * `LUMIBASE_DEV_EXTENSIONS_ROOT` in `vite.config.ts`) and expose them to Studio
 * through a virtual module.
 *
 * This is LumiBase's answer to Directus's filesystem extension auto-loading.
 * In production, Studio loads extensions from the CMS API (DB-backed, served
 * from R2). In dev, we want to iterate on extension SOURCE without publishing a
 * bundle — so this plugin scans the folder, validates manifests via the shared
 * discovery util, and generates a module that statically imports each UI
 * extension's source entrypoint. Vite then HMR-compiles that source like any
 * other app code.
 *
 * The virtual module shape (consumed by `extension-loader.tsx`):
 *   export const devExtensions: Array<{
 *     name: string; type: UiExtensionType; load: () => Promise<unknown>;
 *   }>;
 *
 * When the folder is missing or empty (e.g. no extensions checkout next to this repo), the
 * module resolves to an empty array — a harmless no-op.
 */

const VIRTUAL_ID = 'virtual:lumibase-extensions';
const RESOLVED_ID = `\0${VIRTUAL_ID}`;

const UNSAFE_JS_CHAR_MAP: Record<string, string> = {
  '<': '\\u003C',
  '>': '\\u003E',
  '/': '\\u002F',
  '\u2028': '\\u2028',
  '\u2029': '\\u2029',
};

function escapeUnsafeJsChars(str: string): string {
  return str.replace(/[<>/\u2028\u2029]/g, (ch) => UNSAFE_JS_CHAR_MAP[ch] ?? ch);
}

export interface DevExtensionsPluginOptions {
  /** Absolute path to the extensions root folder. */
  extensionsRoot: string;
}

export function devExtensionsPlugin(options: DevExtensionsPluginOptions): Plugin {
  const { extensionsRoot } = options;
  let isDev = false;
  let server: ViteDevServer | undefined;

  return {
    name: 'lumibase:dev-extensions',
    // Registered in BOTH serve and build (no `apply: 'serve'`): the production
    // build must still RESOLVE the `virtual:lumibase-extensions` module that
    // `extension-loader.tsx` dynamically imports — otherwise Rollup fails with
    // "failed to resolve import virtual:lumibase-extensions". The dev-only
    // BEHAVIOUR is preserved by the `isDev` guard in `load()` below: under
    // `build` the virtual module resolves to an empty `devExtensions` array
    // (production loads extensions from the CMS API instead), and
    // `@lumibase/extensions` is never loaded.
    configResolved(config) {
      isDev = config.command === 'serve';
    },
    configureServer(devServer) {
      server = devServer;
    },
    resolveId(id) {
      if (id === VIRTUAL_ID) return RESOLVED_ID;
      return null;
    },
    async load(id) {
      if (id !== RESOLVED_ID) return null;
      if (!isDev) return `export const devExtensions = [];`;

      // `vite preview` also runs with `command === 'serve'` but has no dev
      // server; there is nothing to discover from in that case.
      if (!server) return `export const devExtensions = [];`;

      if (!existsSync(extensionsRoot)) {
        this.info(
          `[dev-extensions] no extensions root at ${extensionsRoot} — set LUMIBASE_DEV_EXTENSIONS_ROOT to load local extensions`,
        );
        return `export const devExtensions = [];`;
      }

      // Through Vite's pipeline, not Node's loader (see top-of-file note).
      const { discoverExtensions, UI_EXTENSION_TYPES } = (await server.ssrLoadModule(
        '@lumibase/extensions',
      )) as typeof ExtensionsModule;

      const { extensions, errors } = await discoverExtensions(extensionsRoot, {
        types: [...UI_EXTENSION_TYPES],
      });

      for (const err of errors) {
        this.warn(`[dev-extensions] skipped ${err.sourceDir}: ${err.reason}`);
      }

      // Build static dynamic-import entries. Posix-normalize paths so the
      // generated import specifiers work on every platform.
      const entries = extensions
        .map((ext) => {
          const spec = escapeUnsafeJsChars(
            JSON.stringify(ext.entryPath.split(path.sep).join('/')),
          );
          return `  { name: ${JSON.stringify(ext.name)}, type: ${JSON.stringify(
            ext.type,
          )}, load: () => import(/* @vite-ignore */ ${spec}) }`;
        })
        .join(',\n');

      return `export const devExtensions = [\n${entries}\n];`;
    },
  };
}
