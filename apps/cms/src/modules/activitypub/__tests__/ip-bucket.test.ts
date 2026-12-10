import { describe, expect, it } from 'vitest';
import { ipBucket } from '../federation';

describe('ipBucket', () => {
  it('keeps an IPv4 address as is', () => {
    expect(ipBucket('203.0.113.7')).toBe('203.0.113.7');
  });

  it('groups IPv6 addresses by /64, compressed or not', () => {
    expect(ipBucket('2001:db8:1:2::a')).toBe('2001:db8:1:2::/64');
    expect(ipBucket('2001:0db8:0001:0002:ffff:0:0:b')).toBe('2001:db8:1:2::/64');
    expect(ipBucket('2001:DB8:1:2:3:4:5:6')).toBe('2001:db8:1:2::/64');
    expect(ipBucket('2001:db8::1')).toBe('2001:db8:0:0::/64');
    expect(ipBucket('::1')).toBe('0:0:0:0::/64');
  });

  it('maps IPv4-mapped IPv6 addresses to their IPv4 address', () => {
    expect(ipBucket('::ffff:192.0.2.1')).toBe('192.0.2.1');
    expect(ipBucket('::ffff:198.51.100.9')).toBe('198.51.100.9');
    expect(ipBucket('::ffff:c000:201')).toBe('192.0.2.1');
    expect(ipBucket('::FFFF:192.0.2.1')).toBe('192.0.2.1');
  });
});
