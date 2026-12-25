import { PLATFORM_CODES } from '../codes';
import type { CoreSourceDefinition } from './types';

/** What the deployment gives the site: AI, mail, queue, search, storage, cache. */
export const platformSource: CoreSourceDefinition = {
  id: 'platform',
  audience: 'site',
  codes: PLATFORM_CODES,
  ownConnection: true,
  collect: async ({ capabilities }) => (await capabilities()).flatMap(({ findings }) => findings),
};
