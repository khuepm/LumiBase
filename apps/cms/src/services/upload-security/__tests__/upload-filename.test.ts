import { describe, expect, it } from 'vitest';
import { hasBidiControl, normalizeMimeType, validateUploadFilename } from '@lumibase/contracts/schemas';
import * as uploadSecurity from '@lumibase/upload-security';

describe('upload filename validation', () => {
  it.each([
    ['photo.png'],
    ['Annual Report 2026.v2.pdf'],
    ['ảnh-đẹp.jpg'],
    ['data.csv'],
    ['notes.md'],
  ])('accepts %s', (name) => {
    expect(validateUploadFilename(name)).toBeNull();
  });

  it.each([
    ['shell.php.png', 'dangerous_extension'],
    ['x.html.jpg', 'dangerous_extension'],
    ['invoice.pdf.exe', 'dangerous_extension'],
    ['evil.PHTML.gif', 'dangerous_extension'],
    ['payload.svgz', 'dangerous_extension'],
    ['photo.png\u0000.php', 'control_char'],
    ['line\nbreak.png', 'control_char'],
    ['invoice\u202Egnp.exe', 'bidi_control'],
    ['report\u2066fdp.js', 'bidi_control'],
    ['../../etc/passwd.png', 'path_traversal'],
    ['dir\\evil.png', 'path_traversal'],
    ['shell.php.', 'trailing_dot_or_space'],
    ['image.png ', 'trailing_dot_or_space'],
    ['   ', 'empty'],
    [`${'a'.repeat(300)}.png`, 'too_long'],
  ])('rejects %j (%s)', (name, issue) => {
    expect(validateUploadFilename(name)).toBe(issue);
  });
});

/**
 * `@lumibase/upload-security` is published without dependencies, so it carries
 * its own copy of these two helpers instead of importing `@lumibase/contracts`.
 * Upload validation (contracts) and the serving policy (the package) must keep
 * agreeing on what a bidi control and a media type are.
 */
describe('@lumibase/upload-security helpers match @lumibase/contracts', () => {
  it('flags the same code points as bidi controls', () => {
    for (let code = 0; code <= 0xffff; code += 1) {
      const ch = String.fromCharCode(code);
      expect(uploadSecurity.hasBidiControl(ch), `U+${code.toString(16)}`).toBe(hasBidiControl(ch));
    }
  });

  it.each([undefined, '', '  ', 'image/png', 'IMAGE/PNG; charset=binary', ' text/html ;x=y', ';'])('normalises %j identically', (mime) => {
    expect(uploadSecurity.normalizeMimeType(mime)).toBe(normalizeMimeType(mime));
  });
});
