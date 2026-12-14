import { describe, expect, it } from 'vitest';
import { isInsecureServerUrl, isLoopbackHost } from '../shell-url-policy';

describe('shell server transport policy', () => {
  it.each(['localhost', 'cms.localhost', '127.0.0.1', '127.8.9.10', '::1', '[::1]'])('%s is loopback', (host) => {
    expect(isLoopbackHost(host)).toBe(true);
  });

  it.each(['cms.example.com', '192.168.1.10', '10.0.0.5', 'localhost.example.com', '128.0.0.1'])('%s is not loopback', (host) => {
    expect(isLoopbackHost(host)).toBe(false);
  });

  it('flags plain http to anything off the device', () => {
    expect(isInsecureServerUrl('http://cms.example.com')).toBe(true);
    expect(isInsecureServerUrl('http://192.168.1.10:1989')).toBe(true);
    expect(isInsecureServerUrl('http://127.0.0.1:1989')).toBe(false);
    expect(isInsecureServerUrl('http://localhost:1989')).toBe(false);
    expect(isInsecureServerUrl('https://cms.example.com')).toBe(false);
    expect(isInsecureServerUrl('not a url')).toBe(false);
  });
});
