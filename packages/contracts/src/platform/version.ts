/**
 * Revision of the platform seam contracts (`@lumibase/contracts/platform`).
 *
 * Semver, and independent of the package version: it moves only when the
 * contract moves.
 *
 * Change policy:
 *  - **Additive → minor.** A new seam, a new optional field, a new member of an
 *    open union an implementation is not required to handle.
 *  - **Removal or signature change → major.** A seam, field or method removed,
 *    renamed, or given a different parameter or return type; a default whose
 *    behaviour an implementation could depend on changing.
 *  - **Clarification only → patch** (docs, comments, tighter tests).
 *
 * Whenever this constant changes, the release notes carry a
 * `### Platform contracts` subsection saying what changed and why.
 */
export const PLATFORM_CONTRACT_VERSION = '1.0.0';

export interface ParsedContractVersion {
  major: number;
  minor: number;
  patch: number;
}

const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:[-+].*)?$/;

/** Parses `major.minor.patch` (a pre-release or build suffix is ignored); `null` if malformed. */
export function parseContractVersion(version: unknown): ParsedContractVersion | null {
  if (typeof version !== 'string') return null;
  const match = SEMVER.exec(version);
  if (!match) return null;
  return { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]) };
}

/**
 * Whether an implementation written against `declared` can run on this CMS,
 * which implements {@link PLATFORM_CONTRACT_VERSION}. Only the major version
 * must match; a different minor or patch is compatible by the change policy.
 */
export function isContractVersionCompatible(
  declared: string,
  implemented: string = PLATFORM_CONTRACT_VERSION,
): boolean {
  const a = parseContractVersion(declared);
  const b = parseContractVersion(implemented);
  return a !== null && b !== null && a.major === b.major;
}
