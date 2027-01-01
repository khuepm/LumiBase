import { describe, expect, it } from 'vitest';
import { ACTIVE_SVGS, LEGIT_SVGS } from '@lumibase/upload-security/corpus';
import { svgHasActiveContent } from '../../../middleware/file-upload-policy';

const enc = new TextEncoder();

/**
 * The upload guard's verdict over the `@lumibase/upload-security` SVG corpus.
 * The sanitiser's own behaviour over the same corpus is tested in the package.
 */
describe('upload guard — SVG corpus', () => {
  it.each(Object.entries(LEGIT_SVGS))('accepts legitimate %s', (_name, svg) => {
    expect(svgHasActiveContent(enc.encode(svg))).toBe(false);
  });

  it.each(Object.entries(ACTIVE_SVGS))('rejects active %s', (_name, svg) => {
    expect(svgHasActiveContent(enc.encode(svg))).toBe(true);
  });
});
