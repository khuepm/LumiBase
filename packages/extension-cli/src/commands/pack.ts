import { CliError, loadManifest, packEntry } from './manifest';

/**
 * Check the manifest and the file its `entry` points at, and print the SHA-256
 * that `sign` and `publish` will use. Build-agnostic: it never builds anything.
 *
 *   lumibase-ext pack [--manifest ./lumibase-extension.json]
 */
export async function pack(
  args: Map<string, string | boolean>,
  out: (line: string) => void = (l) => process.stdout.write(`${l}\n`),
): Promise<void> {
  const manifestArg = args.get('manifest');
  if (manifestArg !== undefined && typeof manifestArg !== 'string') throw new CliError('--manifest needs a path.');
  const manifest = loadManifest(manifestArg ?? './lumibase-extension.json');
  const packed = await packEntry(manifest);
  out(`${manifest.name}@${manifest.version} (${manifest.type})`);
  out(`entry   ${packed.entryPath}`);
  out(`size    ${packed.size} bytes`);
  out(`sha256  ${packed.sha256}`);
}
