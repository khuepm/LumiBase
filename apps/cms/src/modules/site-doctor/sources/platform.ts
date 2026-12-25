import { CAPABILITIES_LIMIT_MS } from '../capabilities';
import { PLATFORM_CODES } from '../codes';
import type { CoreSourceDefinition } from './types';

/** What the deployment gives the site: AI, mail, queue, search, storage, cache. */
export const platformSource: CoreSourceDefinition = {
  id: 'platform',
  audience: 'site',
  codes: PLATFORM_CODES,
  ownConnection: true,
  // The read probes give up first.
  limitMs: CAPABILITIES_LIMIT_MS + 1_000,
  collect: async ({ capabilities }) => (await capabilities()).flatMap(({ findings }) => findings),
};
