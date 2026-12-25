import { CATALOG_CODES } from '../codes';
import type { CoreSourceDefinition } from './types';

const LIMIT_MS = 10_000;

/** `verify` of every feature that is on. Each check runs in its own read-only transaction. */
export const catalogSource: CoreSourceDefinition = {
  id: 'catalog',
  audience: 'site',
  codes: CATALOG_CODES,
  ownConnection: true,
  // The checks give up first, so that the features already checked are reported.
  limitMs: LIMIT_MS + 1_000,
  collect: async ({ features }) =>
    [...(await features.verifyEnabled({ totalLimitMs: LIMIT_MS }))].flatMap(([feature, findings]) =>
      findings.map((finding) => ({ ...finding, feature })),
    ),
};
