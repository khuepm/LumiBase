import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';
import { sha256Hex } from '@lumibase/contracts/extensions';

/** Marketplace-listing block of `lumibase-extension.json` (`marketplace`). */
export interface MarketplaceBlock {
  slug?: string;
  publisherName?: string;
  description?: string;
  category?: string;
  tags?: string[];
  licenseType?: string;
  repositoryUrl?: string;
  documentationUrl?: string;
  readme?: string;
  pricing?: Record<string, unknown>;
}

export interface LoadedManifest {
  path: string;
  dir: string;
  name: string;
  version: string;
  type: string;
  entry: string;
  capabilities: string[];
  description?: string;
  license?: string;
  authorName?: string;
  marketplace: MarketplaceBlock;
}

export const EXTENSION_TYPES = ['hook', 'endpoint', 'operation', 'interface', 'display', 'layout', 'panel', 'module'] as const;
const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

/** A CLI failure with a message meant for the terminal (no stack). */
export class CliError extends Error {}

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() ? v.trim() : undefined;
}

/** Read and validate the fields `pack`/`publish` need from `lumibase-extension.json`. */
export function loadManifest(manifestPath: string): LoadedManifest {
  const path = resolve(manifestPath);
  if (!existsSync(path)) throw new CliError(`Manifest not found: ${path}`);
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'));
  } catch (err) {
    throw new CliError(`Manifest is not valid JSON: ${(err as Error).message}`);
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new CliError('Manifest must be a JSON object.');
  const m = raw as Record<string, unknown>;

  const name = str(m.name);
  const version = str(m.version);
  const type = str(m.type);
  const entry = str(m.entry);
  const problems: string[] = [];
  if (!name) problems.push('name');
  if (!version) problems.push('version');
  if (!type) problems.push('type');
  if (!entry) problems.push('entry');
  if (problems.length) throw new CliError(`Manifest is missing required field(s): ${problems.join(', ')}.`);
  if (!SEMVER.test(version!)) throw new CliError(`Manifest version "${version}" is not valid SemVer.`);
  if (!(EXTENSION_TYPES as readonly string[]).includes(type!)) {
    throw new CliError(`Manifest type "${type}" must be one of: ${EXTENSION_TYPES.join(', ')}.`);
  }

  const marketplace = (m.marketplace && typeof m.marketplace === 'object' && !Array.isArray(m.marketplace)
    ? (m.marketplace as MarketplaceBlock)
    : {}) as MarketplaceBlock;
  const author = m.author && typeof m.author === 'object' ? str((m.author as Record<string, unknown>).name) : undefined;

  return {
    path,
    dir: dirname(path),
    name: name!,
    version: version!,
    type: type!,
    entry: entry!,
    capabilities: Array.isArray(m.capabilities) ? m.capabilities.filter((c): c is string => typeof c === 'string') : [],
    description: str(m.description),
    license: str(m.license),
    authorName: author,
    marketplace,
  };
}

/** Marketplace slug: explicit `marketplace.slug`, else the name with `/` and `_` folded to `-`. */
export function slugFor(manifest: LoadedManifest): string {
  const slug = str(manifest.marketplace.slug) ?? manifest.name.replace(/[/_]+/g, '-');
  if (!/^[a-z0-9-]+$/.test(slug) || slug.length > 100) {
    throw new CliError(`Marketplace slug "${slug}" must match ^[a-z0-9-]+$ (set marketplace.slug in the manifest).`);
  }
  return slug;
}

export interface PackResult {
  entryPath: string;
  size: number;
  sha256: string;
}

/** Resolve the manifest `entry` to a real file and digest it. */
export async function packEntry(manifest: LoadedManifest, entryOverride?: string): Promise<PackResult> {
  const target = entryOverride ?? manifest.entry;
  const entryPath = isAbsolute(target) ? target : resolve(manifest.dir, target);
  if (!existsSync(entryPath) || !statSync(entryPath).isFile()) {
    throw new CliError(
      `Manifest entry "${target}" does not point to a file (looked for ${entryPath}). Build your extension first, or point "entry" at the built bundle.`,
    );
  }
  const bytes = readFileSync(entryPath);
  return { entryPath, size: bytes.byteLength, sha256: await sha256Hex(new Uint8Array(bytes)) };
}
