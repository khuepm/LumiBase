/** Errors the feature catalog reports to callers. The codes are part of the API. */
export type FeatureCatalogErrorCode = 'FEATURE_NOT_FOUND' | 'VALIDATION';

export class FeatureCatalogError extends Error {
  constructor(
    readonly code: FeatureCatalogErrorCode,
    message: string,
    readonly status: 400 | 404,
  ) {
    super(message);
    this.name = 'FeatureCatalogError';
  }
}
