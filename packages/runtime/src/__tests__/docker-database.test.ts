import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PostgresDatabaseProvider } from '../adapters/docker/database';

const connect = vi.hoisted(() =>
  vi.fn((url: string) => ({ url, end: vi.fn(async () => undefined) })),
);
vi.mock('postgres', () => ({ default: connect }));

describe('PostgresDatabaseProvider system connection (B130)', () => {
  beforeEach(() => connect.mockClear());

  it('without DATABASE_SYSTEM_URL the system connection is the main pool', async () => {
    const provider = new PostgresDatabaseProvider('postgresql://app@h/db');
    expect(provider.hasSystemConnection()).toBe(false);
    expect(provider.getSystemConnection()).toBe(provider.getConnection());
    expect(connect).toHaveBeenCalledTimes(1);
    await provider.close();
  });

  it('with DATABASE_SYSTEM_URL it builds a second, lazy pool and closes both', async () => {
    const provider = new PostgresDatabaseProvider('postgresql://app@h/db', 'postgresql://sys@h/db');
    expect(provider.hasSystemConnection()).toBe(true);
    expect(connect).toHaveBeenCalledTimes(1);

    const sys = provider.getSystemConnection() as unknown as { url: string; end: () => Promise<void> };
    expect(sys).toBe(provider.getSystemConnection());
    expect(sys).not.toBe(provider.getConnection());
    expect(sys.url).toBe('postgresql://sys@h/db');
    expect(connect).toHaveBeenCalledTimes(2);

    await provider.close();
    expect(sys.end).toHaveBeenCalledTimes(1);
    expect((provider.getConnection() as unknown as { end: () => void }).end).toHaveBeenCalledTimes(1);
  });
});

describe('PostgresDatabaseProvider read replica connection (#927)', () => {
  beforeEach(() => connect.mockClear());

  it('without DATABASE_READ_URL the read connection is the main pool', async () => {
    const provider = new PostgresDatabaseProvider('postgresql://app@h/db', 'postgresql://sys@h/db');
    expect(provider.hasReadConnection()).toBe(false);
    expect(provider.getReadConnection()).toBe(provider.getConnection());
    expect(connect).toHaveBeenCalledTimes(1);
    await provider.close();
  });

  it('with DATABASE_READ_URL it builds a lazy pool of the configured size and closes it', async () => {
    const provider = new PostgresDatabaseProvider('postgresql://app@h/db', undefined, {
      url: 'postgresql://app@replica/db',
      max: 4,
    });
    expect(provider.hasReadConnection()).toBe(true);
    expect(connect).toHaveBeenCalledTimes(1);

    const read = provider.getReadConnection() as unknown as { end: () => Promise<void> };
    expect(read).toBe(provider.getReadConnection());
    expect(connect).toHaveBeenCalledTimes(2);
    expect(connect).toHaveBeenLastCalledWith('postgresql://app@replica/db', expect.objectContaining({ max: 4, connect_timeout: 3, query_timeout: 8 }));

    await provider.close();
    expect(read.end).toHaveBeenCalledTimes(1);
  });

  it('the probe gets its own single connection to the primary, opened on first use and closed', async () => {
    const provider = new PostgresDatabaseProvider('postgresql://app@h/db', undefined, { url: 'postgresql://app@replica/db' });
    expect(connect).toHaveBeenCalledTimes(1);

    const probe = provider.getProbeConnection() as unknown as { url: string; end: () => Promise<void> };
    expect(probe).toBe(provider.getProbeConnection());
    expect(probe).not.toBe(provider.getConnection());
    expect(probe.url).toBe('postgresql://app@h/db');
    expect(connect).toHaveBeenLastCalledWith('postgresql://app@h/db', expect.objectContaining({ max: 1 }));

    const readProbe = provider.getReadProbeConnection() as unknown as { url: string; end: () => Promise<void> };
    expect(readProbe).toBe(provider.getReadProbeConnection());
    expect(readProbe.url).toBe('postgresql://app@replica/db');
    expect(connect).toHaveBeenLastCalledWith('postgresql://app@replica/db', expect.objectContaining({ max: 1 }));
    // Asked last: this opens the read pool itself.
    expect(readProbe).not.toBe(provider.getReadConnection());

    await provider.close();
    expect(probe.end).toHaveBeenCalledTimes(1);
    expect(readProbe.end).toHaveBeenCalledTimes(1);
  });

  it('never hands the replica to the system path (#930)', () => {
    const provider = new PostgresDatabaseProvider('postgresql://app@h/db', undefined, { url: 'postgresql://app@replica/db' });
    expect(provider.getSystemConnection()).toBe(provider.getConnection());
    expect(provider.getSystemConnection()).not.toBe(provider.getReadConnection());
  });
});
