import { describe, expect, it } from 'vitest';
import {
  isContractVersionCompatible,
  parseContractVersion,
  PLATFORM_CONTRACT_VERSION,
} from '../index';

describe('platform contract version', () => {
  it('is a plain semver string', () => {
    expect(PLATFORM_CONTRACT_VERSION).toMatch(/^\d+\.\d+\.\d+$/);
    expect(parseContractVersion(PLATFORM_CONTRACT_VERSION)).not.toBeNull();
  });

  it('parses major, minor and patch', () => {
    expect(parseContractVersion('2.14.3')).toEqual({ major: 2, minor: 14, patch: 3 });
    expect(parseContractVersion('1.0.0-rc.1')).toEqual({ major: 1, minor: 0, patch: 0 });
  });

  it('rejects anything that is not semver', () => {
    for (const v of ['', '1', '1.0', 'v1.0.0', '01.0.0', '1.0.x', null, undefined, 1, {}]) {
      expect(parseContractVersion(v), String(v)).toBeNull();
    }
  });

  it('is compatible across minor and patch, never across major', () => {
    expect(isContractVersionCompatible('1.0.0', '1.0.0')).toBe(true);
    expect(isContractVersionCompatible('1.7.2', '1.0.0')).toBe(true);
    expect(isContractVersionCompatible('2.0.0', '1.9.9')).toBe(false);
    expect(isContractVersionCompatible('0.9.0', '1.0.0')).toBe(false);
  });

  it('treats a malformed version as incompatible', () => {
    expect(isContractVersionCompatible('latest', '1.0.0')).toBe(false);
  });

  it('defaults the implemented side to the current constant', () => {
    expect(isContractVersionCompatible(PLATFORM_CONTRACT_VERSION)).toBe(true);
  });
});
