// "Was this module the script node was started with?"
//
// Comparing `path.resolve(process.argv[1])` with `fileURLToPath(import.meta.url)`
// is not enough: node resolves symlinks for the module URL but leaves argv[1] as
// typed. Under a symlinked directory (macOS: os.tmpdir() is /var/folders/… →
// /private/var/…) the two differ, the guard is false and the CLI exits 0
// without doing anything. Compare real paths instead.

import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const real = (file) => {
  try {
    return fs.realpathSync(file);
  } catch {
    return null;
  }
};

/** @param {string} importMetaUrl the caller's `import.meta.url` */
export function isMainModule(importMetaUrl, argv1 = process.argv[1]) {
  if (!argv1) return false;
  const entry = real(argv1);
  return entry !== null && entry === real(fileURLToPath(importMetaUrl));
}
