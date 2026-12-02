import { describe, expect, it, vi } from 'vitest';
import { conversionsFor, experimentsFromHeaders, exposuresFor, sendExperimentEvents } from './experiments';

describe('experiment reporting (#763)', () => {
  it('parses X-Lumi-Experiments and drops malformed pairs', () => {
    const h = new Headers({ 'x-lumi-experiments': 'hero=b, cta=control,Bad=x,broken' });
    expect(experimentsFromHeaders(h)).toEqual([
      { key: 'hero', arm: 'b' },
      { key: 'cta', arm: 'control' },
    ]);
    expect(experimentsFromHeaders(new Headers())).toEqual([]);
  });

  it('sends nothing without an analytics grant', async () => {
    const fetch = vi.fn();
    expect(await sendExperimentEvents('denied', exposuresFor([{ key: 'hero', arm: 'b' }]), { cmsUrl: 'https://cms.example', siteId: 's1', visitor: 'visitor-123', fetch })).toBe(false);
    expect(await sendExperimentEvents(null, exposuresFor([{ key: 'hero', arm: 'b' }]), { cmsUrl: 'https://cms.example', siteId: 's1', visitor: 'visitor-123', fetch })).toBe(false);
    expect(await sendExperimentEvents('granted', [], { cmsUrl: 'https://cms.example', siteId: 's1', visitor: 'visitor-123', fetch })).toBe(false);
    expect(await sendExperimentEvents('granted', exposuresFor([{ key: 'hero', arm: 'b' }]), { cmsUrl: 'https://cms.example', siteId: 's1', visitor: 'x', fetch })).toBe(false);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('posts exposures and conversions to the beacon with the consent header', async () => {
    const fetch = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
    const arms = [{ key: 'hero', arm: 'b' }];
    const ok = await sendExperimentEvents('granted', [...exposuresFor(arms), ...conversionsFor(arms, 'signup')], { cmsUrl: 'https://cms.example/', siteId: 's 1', visitor: 'visitor-123', fetch });
    expect(ok).toBe(true);
    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe('https://cms.example/api/v1/experiment-events/s%201');
    expect(init.headers['X-Lumi-Consent']).toBe('analytics');
    expect(init.headers['X-Lumi-Visitor']).toBe('visitor-123');
    expect(JSON.parse(init.body)).toEqual({
      events: [
        { experiment: 'hero', arm: 'b', kind: 'exposure' },
        { experiment: 'hero', arm: 'b', kind: 'conversion', goal: 'signup' },
      ],
    });
    expect(await sendExperimentEvents('granted', exposuresFor(arms), { cmsUrl: 'x', siteId: 's', visitor: 'visitor-123', fetch: vi.fn().mockRejectedValue(new Error('offline')) })).toBe(false);
  });
  it('trims trailing slashes from cmsUrl in linear time', async () => {
    const fetch = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
    const arms = [{ key: 'hero', arm: 'b' }];
    expect(await sendExperimentEvents('granted', exposuresFor(arms), { cmsUrl: 'https://cms.example///', siteId: 's', visitor: 'visitor-123', fetch })).toBe(true);
    expect(fetch.mock.calls[0]![0]).toBe('https://cms.example/api/v1/experiment-events/s');
    const hostile = `x${'/'.repeat(100_000)}x`;
    const started = Date.now();
    await sendExperimentEvents('granted', exposuresFor(arms), { cmsUrl: hostile, siteId: 's', visitor: 'visitor-123', fetch });
    expect(Date.now() - started).toBeLessThan(500);
    expect(fetch.mock.calls[1]![0]).toBe(`${hostile}/api/v1/experiment-events/s`);
  });
});
