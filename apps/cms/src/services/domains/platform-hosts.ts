import { FREE_DOMAIN_SUFFIX, isReservedSubdomainLabel } from '@lumibase/contracts/schemas';

/**
 * Hosts the platform serves itself, which no site may route by: the reserved
 * labels under the free suffix (`api.lumibase.dev`, `studio.lumibase.dev` …),
 * the bare suffix, and the hosts of this instance's own public and Studio
 * URLs. Refused when a domain is claimed (`routes/domains.ts`) and skipped by
 * host routing (`withTenant`) and by hosted-auth link building, so a row that
 * predates the reserved list can never take a platform host over.
 */
export interface PlatformHostEnv {
  readonly LUMIBASE_FREE_DOMAIN_SUFFIX?: string;
  readonly LUMIBASE_PUBLIC_URL?: string;
  readonly LUMIBASE_STUDIO_URL?: string;
}

const HOSTNAME = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/;

/** A lowercased FQDN of the shape a domain row can hold (≤253 chars). */
export function isPlausibleHostname(host: string): boolean {
  return host.length <= 253 && HOSTNAME.test(host);
}

function hostOf(raw: string | undefined): string | null {
  if (!raw) return null;
  try {
    return new URL(raw).hostname.toLowerCase();
  } catch {
    return null;
  }
}

function processEnv(name: keyof PlatformHostEnv): string | undefined {
  const proc = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process;
  return proc?.env?.[name];
}

export function freeDomainSuffix(env: PlatformHostEnv | undefined): string {
  return (env?.LUMIBASE_FREE_DOMAIN_SUFFIX || FREE_DOMAIN_SUFFIX).toLowerCase();
}

/** True when `host` belongs to the platform and must never resolve to a site. */
export function isPlatformHost(host: string, env: PlatformHostEnv | undefined): boolean {
  const h = host.trim().toLowerCase().replace(/\.$/, '');
  if (!h) return false;
  const suffix = freeDomainSuffix(env);
  if (h === suffix) return true;
  if (h.endsWith(`.${suffix}`)) {
    const label = h.slice(0, -(suffix.length + 1));
    if (!label.includes('.') && isReservedSubdomainLabel(label)) return true;
  }
  for (const name of ['LUMIBASE_PUBLIC_URL', 'LUMIBASE_STUDIO_URL'] as const) {
    if (hostOf(env?.[name] || processEnv(name)) === h) return true;
  }
  return false;
}
