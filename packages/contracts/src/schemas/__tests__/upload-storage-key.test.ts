import { describe, expect, it } from 'vitest';

import { storageKeyBasename, validateUploadFilename, validateUploadStorageKey } from '../upload-policy';

describe('validateUploadStorageKey', () => {
  it('accepts a site-scoped key minted by POST /files/presigned-url', () => {
    const key = 'sites/__default__/files/1734567890123_abcDEF123456_my photo.png';
    // The whole key is not a filename: checked as one it is path traversal.
    expect(validateUploadFilename(key)).toBe('path_traversal');
    expect(validateUploadStorageKey(key)).toBeNull();
  });

  it.each([
    ['', 'empty'],
    ['sites/s/files/../../x.png', 'path_traversal'],
    ['sites/s/files/a..b.png', 'path_traversal'],
    ['sites\\s\\files\\x.png', 'path_traversal'],
    ['/sites/s/files/x.png', 'path_traversal'],
    ['sites//files/x.png', 'path_traversal'],
    ['sites/s/files/', 'path_traversal'],
    ['sites/s/fi\u0000les/x.png', 'control_char'],
    ['sites/s/fi\u202Eles/x.png', 'bidi_control'],
    ['sites/s/files/1_a_shell.php.png', 'dangerous_extension'],
    ['sites/s/files/1_a_x.png.', 'trailing_dot_or_space'],
    [`sites/s/files/${'a'.repeat(252)}.png`, 'too_long'],
  ])('refuses %j (%s)', (key, issue) => {
    expect(validateUploadStorageKey(key)).toBe(issue);
  });

  it('names the file by the last segment', () => {
    expect(storageKeyBasename('sites/s/files/1_a_p.png')).toBe('1_a_p.png');
    expect(storageKeyBasename('p.png')).toBe('p.png');
  });
});
