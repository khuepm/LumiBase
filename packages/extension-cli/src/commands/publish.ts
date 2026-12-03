import { createPrivateKey, sign as nodeSign } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { isExtensionDevServerType, sha256Hex } from '@lumibase/contracts/extensions';
import { CliError, loadManifest, packEntry, slugFor, type LoadedManifest } from './manifest';

/**
 * Publish a signed extension bundle to a LumiBase CMS marketplace:
 *
 *   lumibase-ext publish --api <url> --token <staff token> --site <siteId>
 *     --bundle-url <https url of the hosted bundle>
 *     ( --sig ./dist/index.js.sig.json | --key <private.pem> --key-id <id> )
 *     [--manifest ./lumibase-extension.json] [--build] [--publisher <name>]
 *     [--pricing-json '<json>' | <file>] [--tag v1.2.3] [--strict] [--dry-run] [--no-fetch]
 *
 * Steps: read the manifest -> (optionally build) -> digest + signature
 * (sidecar from `sign`, or signed here) -> fetch the bundle from --bundle-url
 * and compare its SHA-256 BEFORE calling the API -> POST /marketplace/publish.
 * Publishing is idempotent server-side, so re-running after a network error is
 * safe. `--dry-run` does everything except the POST and prints the request.
 */

export interface PublishDeps {
  fetch: typeof fetch;
  out: (line: string) => void;
  err: (line: string) => void;
}

const defaultDeps = (): PublishDeps => ({
  fetch: globalThis.fetch,
  out: (l) => process.stdout.write(`${l}\n`),
  err: (l) => process.stderr.write(`${l}\n`),
});

interface Sidecar {
  bundleSha256: string;
  signature: string;
  publisherKeyId: string;
  signatureAlg: 'ed25519';
}

function flag(args: Map<string, string | boolean>, name: string): string | undefined {
  const v = args.get(name);
  if (v === undefined) return undefined;
  if (typeof v !== 'string') throw new CliError(`--${name} needs a value.`);
  return v;
}

function required(args: Map<string, string | boolean>, name: string, hint = ''): string {
  const v = flag(args, name);
  if (!v) throw new CliError(`publish requires --${name}${hint}.`);
  return v;
}

function isLocal(host: string): boolean {
  return host === 'localhost' || host === '127.0.0.1' || host === '[::1]';
}

function normalizeApi(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new CliError(`--api "${raw}" is not a valid URL.`);
  }
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLocal(url.hostname))) {
    throw new CliError('--api must be an https URL (http is only allowed for localhost).');
  }
  return url.origin + url.pathname.replace(/\/+$/, '');
}

function checkBundleUrl(raw: string): void {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new CliError(`--bundle-url "${raw}" is not a valid URL.`);
  }
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLocal(url.hostname))) {
    throw new CliError('--bundle-url must be an https URL.');
  }
}

async function buildBundle(manifest: LoadedManifest, outArg: string | undefined): Promise<string> {
  // esbuild is a regular dependency, but load it lazily: pack/publish without
  // --build never pay for it.
  const { build } = await import('esbuild');
  const outfile = resolve(manifest.dir, outArg ?? 'dist/index.js');
  const server = isExtensionDevServerType(manifest.type as never);
  await build({
    entryPoints: [resolve(manifest.dir, manifest.entry)],
    outfile,
    bundle: true,
    format: 'esm',
    platform: server ? 'neutral' : 'browser',
    target: 'es2022',
    logLevel: 'silent',
  });
  return outfile;
}

async function loadSignature(
  args: Map<string, string | boolean>,
  bundleBytes: Uint8Array | null,
  sha: string,
): Promise<Sidecar> {
  const sigPath = flag(args, 'sig');
  const keyPath = flag(args, 'key');
  if (sigPath) {
    if (!existsSync(sigPath)) throw new CliError(`Signature sidecar not found: ${sigPath}. Run "lumibase-ext sign" first.`);
    let side: Partial<Sidecar>;
    try {
      side = JSON.parse(readFileSync(sigPath, 'utf8')) as Partial<Sidecar>;
    } catch {
      throw new CliError(`Signature sidecar ${sigPath} is not valid JSON.`);
    }
    if (!side.bundleSha256 || !side.signature || !side.publisherKeyId) {
      throw new CliError(`Signature sidecar ${sigPath} must contain bundleSha256, signature and publisherKeyId.`);
    }
    return { ...side, signatureAlg: 'ed25519' } as Sidecar;
  }
  if (keyPath) {
    const keyId = required(args, 'key-id', ' when signing with --key');
    if (!bundleBytes) throw new CliError('Signing with --key needs the local bundle.');
    const signature = nodeSign(null, bundleBytes, createPrivateKey(readFileSync(keyPath, 'utf8'))).toString('base64');
    return { bundleSha256: sha, signature, publisherKeyId: keyId, signatureAlg: 'ed25519' };
  }
  throw new CliError('publish requires --sig <sidecar> (from "lumibase-ext sign") or --key <private.pem> --key-id <id>.');
}

async function pricing(raw: string | undefined): Promise<Record<string, unknown> | undefined> {
  if (!raw) return undefined;
  const text = existsSync(raw) ? readFileSync(raw, 'utf8') : raw;
  try {
    const v = JSON.parse(text) as unknown;
    if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error('not an object');
    return v as Record<string, unknown>;
  } catch (e) {
    throw new CliError(`--pricing-json must be a JSON object (inline or a file path): ${(e as Error).message}`);
  }
}

const HINTS: Record<string, string> = {
  RESERVED_NAMESPACE:
    'The "lumibase-" namespace is reserved for official extensions signed by an official key. Pick another name/slug, or sign with the official key.',
  SLUG_OWNED: 'This slug already belongs to another publisher. Choose a different marketplace.slug in the manifest.',
  VERSION_IMMUTABLE: 'A published version is immutable. Bump "version" in the manifest, rebuild, re-sign and publish again.',
  VERSION_YANKED: 'This version was yanked and its number cannot be reused. Bump "version" and publish again.',
  LISTING_UNPUBLISHED: 'This listing was unpublished and accepts no new versions.',
  SIGNATURE_INVALID: 'The server could not verify the signature. Check --key-id is registered on that CMS and the bundle at --bundle-url is the one you signed.',
  FORBIDDEN: 'Publishing needs a staff user with the "extensions:configure" permission on that site.',
  VALIDATION: 'The server rejected the request body; fix the field named above.',
};

/** Map an error response to a terminal message. */
function describeFailure(status: number, body: unknown, token: string): string {
  const first = (body as { errors?: Array<{ code?: string; message?: string }> } | null)?.errors?.[0];
  const code = first?.code ?? `HTTP_${status}`;
  const lines = [`Publish failed: ${code}${first?.message ? ` — ${first.message}` : ''}`];
  const hint = HINTS[code];
  if (hint) lines.push(hint);
  if ((status === 401 || status === 403) && token.startsWith('lbk_')) {
    lines.push('API keys (lbk_…) cannot publish. Use a staff user token (log in to Studio / POST /auth/login) with extensions:configure.');
  } else if (status === 401) {
    lines.push('The token was not accepted. Use a current staff user token.');
  }
  return lines.join('\n');
}

export async function publish(args: Map<string, string | boolean>, deps: PublishDeps = defaultDeps()): Promise<void> {
  const api = normalizeApi(required(args, 'api'));
  const token = required(args, 'token');
  const site = required(args, 'site');
  const bundleUrl = required(args, 'bundle-url');
  checkBundleUrl(bundleUrl);
  const dryRun = args.get('dry-run') === true;
  const strict = args.get('strict') === true;

  if (token.startsWith('lbk_')) {
    throw new CliError('--token is an API key (lbk_…). Publishing needs a staff user token with extensions:configure; API keys are refused (403).');
  }

  const manifest = loadManifest(flag(args, 'manifest') ?? './lumibase-extension.json');

  // Version consistency: manifest vs package.json next to it, and vs --tag.
  const warnings: string[] = [];
  const pkgPath = resolve(manifest.dir, 'package.json');
  if (existsSync(pkgPath)) {
    try {
      const pv = (JSON.parse(readFileSync(pkgPath, 'utf8')) as { version?: string }).version;
      if (pv && pv !== manifest.version) warnings.push(`manifest version ${manifest.version} differs from package.json version ${pv}`);
    } catch {
      /* an unreadable package.json is not our concern */
    }
  }
  const tag = flag(args, 'tag');
  if (tag && tag.replace(/^v/, '') !== manifest.version) {
    warnings.push(`manifest version ${manifest.version} differs from tag ${tag}`);
  }
  for (const w of warnings) deps.err(`warning: ${w}`);
  if (strict && warnings.length) throw new CliError('Version mismatch (--strict): fix the versions above, then publish again.');

  const bundlePath = args.get('build') === true ? await buildBundle(manifest, flag(args, 'out')) : undefined;
  const packed = await packEntry(manifest, bundlePath);
  const bundleBytes = new Uint8Array(readFileSync(packed.entryPath));
  const slug = slugFor(manifest);

  const sig = await loadSignature(args, bundleBytes, packed.sha256);
  if (sig.bundleSha256 !== packed.sha256) {
    throw new CliError(
      `The signature sidecar is for a different bundle (sidecar ${sig.bundleSha256.slice(0, 12)}…, ${packed.entryPath} ${packed.sha256.slice(0, 12)}…). Re-run "lumibase-ext sign" after building.`,
    );
  }

  // Fail early when the hosted bundle is not the signed one.
  if (args.get('no-fetch') !== true) {
    let res: Response;
    try {
      res = await deps.fetch(bundleUrl);
    } catch (e) {
      throw new CliError(`Could not fetch --bundle-url (${(e as Error).message}). Upload the bundle first, or pass --no-fetch to skip this check.`);
    }
    if (!res.ok) throw new CliError(`--bundle-url answered HTTP ${res.status}. Upload the bundle first.`);
    const remote = await sha256Hex(new Uint8Array(await res.arrayBuffer()));
    if (remote !== sig.bundleSha256) {
      throw new CliError(
        `The file at --bundle-url does not match the signed bundle (remote ${remote.slice(0, 12)}…, signed ${sig.bundleSha256.slice(0, 12)}…). Re-upload the current build before publishing.`,
      );
    }
  }

  const mp = manifest.marketplace;
  const price = await pricing(flag(args, 'pricing-json'));
  const publisher = flag(args, 'publisher') ?? mp.publisherName ?? manifest.authorName;
  if (!publisher) throw new CliError('A publisher name is required: pass --publisher or set marketplace.publisherName in the manifest.');

  const body = {
    name: manifest.name,
    version: manifest.version,
    type: manifest.type,
    marketplaceSlug: slug,
    publisher,
    bundleUrl,
    bundleSha256: sig.bundleSha256,
    signature: sig.signature,
    signatureAlg: sig.signatureAlg,
    publisherKeyId: sig.publisherKeyId,
    capabilities: manifest.capabilities,
    manifest: {
      marketplace: {
        description: mp.description ?? manifest.description,
        category: mp.category,
        tags: mp.tags,
        licenseType: mp.licenseType ?? manifest.license,
        repositoryUrl: mp.repositoryUrl,
        documentationUrl: mp.documentationUrl,
        readme: mp.readme,
        ...(price ? { pricing: price } : {}),
      },
    },
  };
  const listingUrl = `${api}/api/v1/public/marketplace/extensions/${slug}`;

  if (dryRun) {
    deps.out(`Dry run — nothing was sent. Would POST ${api}/api/v1/marketplace/publish (site ${site}):`);
    deps.out(JSON.stringify(body, null, 2));
    deps.out(`Listing would be at ${listingUrl}`);
    return;
  }

  let res: Response;
  try {
    res = await deps.fetch(`${api}/api/v1/marketplace/publish`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, 'X-Lumi-Site': site },
      body: JSON.stringify(body),
    });
  } catch (e) {
    throw new CliError(`Network error while publishing (${(e as Error).message}). Publishing is idempotent — it is safe to run the same command again.`);
  }
  const payload = (await res.json().catch(() => null)) as unknown;
  if (res.status === 201 || res.status === 200) {
    deps.out(
      res.status === 201
        ? `Published ${manifest.name}@${manifest.version}`
        : `${manifest.name}@${manifest.version} is already published with this bundle (nothing changed)`,
    );
    deps.out(`Listing: ${listingUrl}`);
    return;
  }
  throw new CliError(describeFailure(res.status, payload, token));
}
