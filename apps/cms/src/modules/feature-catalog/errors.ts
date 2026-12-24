import type { FeatureFinding } from '@lumibase/contracts/feature-catalog';

/** Errors the feature catalog reports to callers, with their HTTP status. The codes are part of the API. */
export const FEATURE_CATALOG_ERRORS = {
  FEATURE_NOT_FOUND: 404,
  CHANGE_NOT_FOUND: 404,
  VALIDATION: 400,
  /** Only a signed-in person may do this. */
  HUMAN_REQUIRED: 403,
  /** An agent may do this in neither direction. */
  HUMAN_ONLY_SWITCH: 403,
  /** `meta.findings` holds the blockers. */
  PREFLIGHT_FAILED: 409,
  STALE_PROPOSAL: 409,
  NO_CHANGE: 409,
  /** `meta.targets` names what changed since. */
  ROLLBACK_CONFLICT: 409,
  ALREADY_ROLLED_BACK: 409,
  HISTORY_UNAVAILABLE: 503,
} as const;

export type FeatureCatalogErrorCode = keyof typeof FEATURE_CATALOG_ERRORS;

export class FeatureCatalogError extends Error {
  readonly status: (typeof FEATURE_CATALOG_ERRORS)[FeatureCatalogErrorCode];

  constructor(
    readonly code: FeatureCatalogErrorCode,
    message: string,
    readonly meta?: { readonly findings?: readonly FeatureFinding[]; readonly targets?: readonly string[] },
  ) {
    super(message);
    this.name = 'FeatureCatalogError';
    this.status = FEATURE_CATALOG_ERRORS[code];
  }
}
