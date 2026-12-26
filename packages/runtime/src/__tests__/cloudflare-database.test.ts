import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CloudflareDatabaseProvider } from '../adapters/cloudflare/database';

const connect = vi.hoisted(() => vi.fn(() => ({})));
vi.mock('postgres', () => ({ default: connect }));

describe('Cloudflare database initialization', () => {
  beforeEach(() => connect.mockClear());

  it('allows runtime construction without Hyperdrive but refuses database access', async () => {
    const provider = new CloudflareDatabaseProvider(undefined);
    expect(connect).not.toHaveBeenCalled();
    expect(() => provider.getConnection()).toThrow('HYPERDRIVE binding is not configured');
    await expect(provider.close()).resolves.toBeUndefined();
    expect(connect).not.toHaveBeenCalled();
  });

  it('creates one client on first access and keeps clients isolated between requests', () => {
    const binding = { connectionString: 'postgresql://localhost/test' };
    const first = new CloudflareDatabaseProvider(binding);
    const second = new CloudflareDatabaseProvider(binding);
    expect(connect).not.toHaveBeenCalled();
    expect(first.getConnection()).toBe(first.getConnection());
    expect(connect).toHaveBeenCalledTimes(1);
    expect(second.getConnection()).not.toBe(first.getConnection());
    expect(connect).toHaveBeenCalledTimes(2);
    expect(connect).toHaveBeenCalledWith(binding.connectionString, { max: 5, prepare: false });
  });

  it('without HYPERDRIVE_SYSTEM the system connection is the main connection (B130)', () => {
    const provider = new CloudflareDatabaseProvider({ connectionString: 'postgresql://app@h/db' });
    expect(provider.hasSystemConnection()).toBe(false);
    expect(provider.getSystemConnection()).toBe(provider.getConnection());
    expect(connect).toHaveBeenCalledTimes(1);
  });

  it('with HYPERDRIVE_SYSTEM the system connection is a distinct, lazy client (B130)', () => {
    const provider = new CloudflareDatabaseProvider(
      { connectionString: 'postgresql://app@h/db' },
      { connectionString: 'postgresql://sys@h/db' },
    );
    expect(connect).not.toHaveBeenCalled();
    expect(provider.hasSystemConnection()).toBe(true);
    const sys = provider.getSystemConnection();
    expect(sys).toBe(provider.getSystemConnection());
    expect(sys).not.toBe(provider.getConnection());
    expect(connect).toHaveBeenCalledWith('postgresql://sys@h/db', { max: 5, prepare: false });
  });

  it('without HYPERDRIVE_READ the read connection is the main connection (#927)', () => {
    const provider = new CloudflareDatabaseProvider({ connectionString: 'postgresql://app@h/db' });
    expect(provider.hasReadConnection()).toBe(false);
    expect(provider.getReadConnection()).toBe(provider.getConnection());
    expect(connect).toHaveBeenCalledTimes(1);
  });

  it('with HYPERDRIVE_READ the read connection is a lazy client the system path never gets (#927, #930)', () => {
    const provider = new CloudflareDatabaseProvider(
      { connectionString: 'postgresql://app@h/db' },
      undefined,
      { connectionString: 'postgresql://app@replica/db' },
    );
    expect(connect).not.toHaveBeenCalled();
    expect(provider.hasReadConnection()).toBe(true);
    const read = provider.getReadConnection();
    expect(read).toBe(provider.getReadConnection());
    expect(connect).toHaveBeenCalledWith('postgresql://app@replica/db', { max: 5, query_timeout: 8, prepare: false });
    expect(provider.getSystemConnection()).toBe(provider.getConnection());
    expect(provider.getSystemConnection()).not.toBe(read);
  });
});
