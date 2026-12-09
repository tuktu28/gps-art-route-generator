import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildPostpassHotspotSql, fetchHotspotCandidates, postpassHotspotsToElements, rankHotspots } from '../hotspotService';
import { resetPostpassForTests } from '../net/postpass';
import { resetThrottleForTests } from '../net/throttle';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  resetThrottleForTests();
  resetPostpassForTests();
});

// Boise, around the reported pin
const PIN = { lat: 43.5827, lng: -116.1872 };
const postpassRows = {
  type: 'FeatureCollection',
  features: [
    {
      type: 'Feature',
      properties: { osm_type: 'W', osm_id: 11, kind: 'area', tags: { name: 'Julia Davis Park', leisure: 'park' }, minlon: -116.207, minlat: 43.605, maxlon: -116.196, maxlat: 43.612 },
      geometry: { type: 'Point', coordinates: [-116.2, 43.608] },
    },
    {
      type: 'Feature',
      properties: { osm_type: 'W', osm_id: 12, kind: 'trail', tags: '{"name": "Boise River Greenbelt", "highway": "cycleway", "surface": "asphalt", "mtb": null}', minlon: -116.2, minlat: 43.58, maxlon: -116.17, maxlat: 43.59 },
      geometry: { type: 'Point', coordinates: [-116.185, 43.585] },
    },
    {
      type: 'Feature',
      properties: { osm_type: 'N', osm_id: 13, kind: 'trailhead', tags: { name: 'Military Reserve Trailhead', highway: 'trailhead' }, minlon: -116.17, minlat: 43.62, maxlon: -116.17, maxlat: 43.62 },
      geometry: { type: 'Point', coordinates: [-116.17, 43.62] },
    },
  ],
};
const json = (b: unknown, status = 200) =>
  new Response(JSON.stringify(b), { status, headers: { 'Content-Type': 'application/json' } });

describe('Hotspots when Photon is slow or down', () => {
  it('Postpass rows become parks, trails and trailheads', () => {
    const els = postpassHotspotsToElements(postpassRows as any);
    expect(els.map((e) => e.type)).toEqual(['way', 'way', 'node']);
    expect(els[1].tags).toEqual({ name: 'Boise River Greenbelt', highway: 'cycleway', surface: 'asphalt' });
    const sql = buildPostpassHotspotSql(PIN);
    expect(sql).toContain('postpass_polygon');
    expect(sql).toContain("'trailhead'");
  });

  it('Photon timing out: stops after the first search and lists hotspots from Postpass', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    let photonCalls = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string, init?: RequestInit) => {
        if (String(url).includes('photon')) {
          photonCalls++;
          return new Promise((_res, rej) => init?.signal?.addEventListener('abort', () => rej(new Error('aborted'))));
        }
        return Promise.resolve(json(postpassRows));
      })
    );
    const t0 = Date.now();
    const found = await fetchHotspotCandidates({ lat: 43.5, lng: -116.1 });
    expect(photonCalls).toBe(1); // no 4 × timeout wait
    expect(Date.now() - t0).toBeLessThan(9000);
    const names = rankHotspots(found!, 'run').map((h) => h.name);
    expect(names).toContain('Boise River Greenbelt');
    expect(names).toContain('Julia Davis Park');
  }, 20000);

  it('Photon answering with an error: same fallback', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => (String(url).includes('photon') ? json({ message: 'bad' }, 400) : json(postpassRows)))
    );
    const found = await fetchHotspotCandidates({ lat: 43.51, lng: -116.11 });
    expect(found && found.length).toBeGreaterThan(0);
  }, 20000);

  it('Photon working: Postpass is not asked at all', async () => {
    const postpass = vi.fn();
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (String(url).includes('postpass')) {
          postpass();
          return json(postpassRows);
        }
        return json({ type: 'FeatureCollection', features: [] });
      })
    );
    const found = await fetchHotspotCandidates({ lat: 43.52, lng: -116.12 });
    expect(found).not.toBeNull();
    expect(postpass).not.toHaveBeenCalled();
  }, 20000);

  it('both down: null (the form shows Retry)', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.stubGlobal('fetch', vi.fn(async () => new Response('down', { status: 503 })));
    expect(await fetchHotspotCandidates({ lat: 43.53, lng: -116.13 })).toBeNull();
  }, 20000);
});
