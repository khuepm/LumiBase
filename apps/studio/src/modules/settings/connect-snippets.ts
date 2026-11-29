/**
 * Snippets for Settings → Developer → Connect your app.
 *
 * Pure so the page and its tests share one source of truth. A host that is a
 * verified domain of the site resolves the site on the server, so its snippet
 * carries no `siteId`; a shared API host serves many sites, so its snippet
 * must name one.
 */

export interface ConnectTarget {
  /** API origin the app calls, e.g. `https://api.acme.com`. */
  url: string;
  /** Publishable key, or a placeholder such as `lbk_pub_…`. */
  apiKey: string;
  /** Set only for a shared API host; omitted when the host resolves the site. */
  siteId?: string;
}

export interface ConnectSnippets {
  /** `@lumibase/sdk` — browsers, Node, React Native. */
  javascript: string;
  /** Plain HTTP — the shape any native client (URLSession, OkHttp…) sends. */
  curl: string;
}

/** Placeholder shown until the operator picks or creates a key. */
export const KEY_PLACEHOLDER = 'lbk_pub_…';

function jsLiteral(value: string): string {
  return `'${value.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
}

function shellLiteral(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export function buildConnectSnippets(target: ConnectTarget): ConnectSnippets {
  const url = target.url.replace(/\/+$/, '');
  const fields = [`url: ${jsLiteral(url)}`, `apiKey: ${jsLiteral(target.apiKey)}`];
  if (target.siteId) fields.push(`siteId: ${jsLiteral(target.siteId)}`);

  const client = `import { createClient, readItems } from '@lumibase/sdk';

const lumi = createClient({ ${fields.join(', ')} });

const articles = await lumi.request(readItems('articles', { limit: 10 }));`;

  const curlLines = [`curl ${shellLiteral(`${url}/api/v1/items/articles?limit=10`)}`];
  curlLines.push(`  -H ${shellLiteral(`Authorization: Bearer ${target.apiKey}`)}`);
  if (target.siteId) curlLines.push(`  -H ${shellLiteral(`X-Lumi-Site: ${target.siteId}`)}`);

  return { javascript: client, curl: curlLines.join(' \\\n') };
}
