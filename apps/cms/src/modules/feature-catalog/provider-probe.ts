import type { FeatureRuntimeProvider } from '@lumibase/contracts/feature-catalog';
import type { RuntimeContext } from '@lumibase/runtime';

/** `null`: configured or not could not be determined. */
export type ProviderProbe = (name: FeatureRuntimeProvider) => Promise<boolean | null>;

/**
 * Whether a provider is configured on this deployment. The runtime always
 * builds every provider object, so its presence proves nothing: this looks at
 * what the object was built from. Configured does not mean reachable, and
 * nothing here goes to the network.
 */
export function runtimeProviderProbe(
  runtime: Pick<RuntimeContext, 'runtime' | 'keys'>,
  env: Readonly<Record<string, unknown>>,
): ProviderProbe {
  return async (name) => {
    if (name === 'keys') {
      try {
        return (await runtime.keys.listKeys()).some((key) => key.status === 'active');
      } catch {
        return null;
      }
    }
    if (name === 'search') {
      if (typeof env.MEILISEARCH_HOST === 'string' && env.MEILISEARCH_HOST.trim() !== '') return true;
      // Docker falls back to a server on localhost that may or may not be there.
      return runtime.runtime === 'docker' ? null : false;
    }
    // Redis, BullMQ and S3 are part of every Docker deployment; on Workers each is a binding.
    if (runtime.runtime === 'docker') return true;
    if (name === 'cache') return env.CONFIG_CACHE !== undefined;
    if (name === 'storage') return env.MEDIA !== undefined;
    return env.QUEUES !== undefined || Object.values(env).some((v) => typeof (v as { send?: unknown } | null)?.send === 'function');
  };
}
