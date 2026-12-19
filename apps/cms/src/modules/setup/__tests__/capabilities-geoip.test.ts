import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Database } from '@lumibase/database';

const maxmindOpenMock = vi.hoisted(() => vi.fn());
vi.mock('maxmind', () => ({ open: maxmindOpenMock }));

import { createMmdbLookup } from '../../anomaly/geo';
import { SetupService } from '../service';

/**
 * The wizard's GeoIP capability and the anomaly detector must look at the same
 * file. They used to have separate defaults, so the warning could disappear
 * while the detector stayed off, and the other way round.
 */

const svc = () =>
  new SetupService({
    db: {} as unknown as Database,
    requireSetupToken: false,
    smtpAvailable: false,
    encryptionAvailable: false,
  });

const geoip = async () => (await svc().getCapabilities()).geoip;

let dir: string;
let file: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'lumibase-geoip-'));
  file = join(dir, 'GeoLite2-Country.mmdb');
  maxmindOpenMock.mockReset();
  maxmindOpenMock.mockResolvedValue({
    get: () => ({ country: { iso_code: 'US' } }),
  });
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

describe('setup capabilities — geoip', () => {
  it('reports available for the LUMIBASE_GEOIP_PATH file the detector opens', async () => {
    writeFileSync(file, 'x');
    vi.stubEnv('LUMIBASE_GEOIP_PATH', file);

    expect(await geoip()).toEqual({ available: true, source: 'maxmind' });
    await createMmdbLookup().lookupCountry('8.8.8.8');
    expect(maxmindOpenMock).toHaveBeenCalledWith(file);
  });

  it('reports unavailable when the file is missing', async () => {
    vi.stubEnv('LUMIBASE_GEOIP_PATH', file);
    expect(await geoip()).toEqual({ available: false });
  });

  it('reports unavailable when the path is a directory', async () => {
    mkdirSync(file);
    vi.stubEnv('LUMIBASE_GEOIP_PATH', file);
    expect(await geoip()).toEqual({ available: false });
  });

  // root bypasses file permissions, so the check cannot fail there.
  it.skipIf(process.getuid?.() === 0)(
    'reports unavailable when the file is not readable',
    async () => {
      writeFileSync(file, 'x');
      chmodSync(file, 0o000);
      vi.stubEnv('LUMIBASE_GEOIP_PATH', file);
      expect(await geoip()).toEqual({ available: false });
    },
  );
});
