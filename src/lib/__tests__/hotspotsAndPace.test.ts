import { describe, expect, it } from 'vitest';
import { buildPhotonHotspotUrl, HOTSPOT_PHOTON_SEARCHES, parseHotspotElements, photonFeaturesToElements, rankHotspots } from '../hotspotService';
import { distanceFromTimeGoalKm, paceToSecPerKm, speedToSecPerKm } from '../paceGoal';
import { calculateWorkoutStats } from '../routingEngine';

const DENVER = { lat: 39.7392, lng: -104.9903 };

/** Bounds helper: box of w×h km centred dx/dy km from Denver. */
function bounds(dxKm: number, dyKm: number, wKm: number, hKm: number) {
  const lat = DENVER.lat + dyKm / 111.32;
  const lng = DENVER.lng + dxKm / (111.32 * Math.cos((DENVER.lat * Math.PI) / 180));
  const dLat = hKm / 2 / 111.32;
  const dLng = wKm / 2 / (111.32 * Math.cos((DENVER.lat * Math.PI) / 180));
  return { minlat: lat - dLat, maxlat: lat + dLat, minlon: lng - dLng, maxlon: lng + dLng };
}

const elements = [
  { type: 'way', id: 1, tags: { leisure: 'park', name: 'Washington Park' }, bounds: bounds(0.5, -4, 0.8, 1.6) },
  { type: 'way', id: 2, tags: { leisure: 'park', name: 'City Park' }, bounds: bounds(3.5, 1, 1.4, 1.1) },
  { type: 'way', id: 3, tags: { leisure: 'park', name: 'Tiny Corner Park' }, bounds: bounds(0.2, 0.2, 0.08, 0.08) },
  { type: 'way', id: 4, tags: { leisure: 'park', name: 'Elm Dog Park' }, bounds: bounds(1, 1, 0.5, 0.5) },
  // Cherry Creek Trail: many paved pieces
  ...Array.from({ length: 8 }, (_, i) => ({
    type: 'way',
    id: 100 + i,
    tags: { highway: 'cycleway', name: 'Cherry Creek Trail', surface: 'concrete' },
    bounds: bounds(0.4 + i * 0.6, -0.5 - i * 0.5, 0.5, 0.5),
  })),
  // Dirt singletrack further out
  ...Array.from({ length: 6 }, (_, i) => ({
    type: 'way',
    id: 200 + i,
    tags: { highway: 'path', name: 'Ridge Singletrack', surface: 'dirt', 'mtb:scale': '1' },
    bounds: bounds(-8, 2 + i * 0.4, 0.4, 0.4),
  })),
  // Short named footpath: not a destination
  { type: 'way', id: 300, tags: { highway: 'footway', name: 'Library Path' }, bounds: bounds(0.1, 0.1, 0.1, 0.1) },
  { type: 'node', id: 400, lat: DENVER.lat + 0.02, lon: DENVER.lng - 0.07, tags: { highway: 'trailhead', name: 'Ridge Trailhead' } },
];

describe('Local hotspots', () => {
  const candidates = parseHotspotElements(elements, DENVER);
  const names = candidates.map((c) => c.name);

  it('searches Photon (works when Overpass is down) inside the area, by tag', () => {
    const url = buildPhotonHotspotUrl(DENVER, HOTSPOT_PHOTON_SEARCHES[0]);
    expect(url).toContain('https://photon.komoot.io/api/?q=park');
    expect(url).toContain('osm_tag=leisure%3Apark');
    expect(url).toMatch(/bbox=-105\.08\d+,39\.66\d+,-104\.89\d+,39\.81\d+/);
    expect(HOTSPOT_PHOTON_SEARCHES.map((x) => x.q)).toEqual(['park', 'trail', 'greenway', 'trailhead']);
  });

  it('turns Photon results (with extents) into parks and trail pieces; drops streets named "Trail"', () => {
    const els = photonFeaturesToElements([
      { geometry: { coordinates: [-104.966, 39.699] }, properties: { osm_type: 'W', osm_id: 1, osm_key: 'leisure', osm_value: 'park', name: 'Washington Park', extent: [-104.975, 39.707, -104.962, 39.692] } },
      { geometry: { coordinates: [-104.98, 39.72] }, properties: { osm_type: 'W', osm_id: 2, osm_key: 'highway', osm_value: 'cycleway', name: 'Cherry Creek Trail', extent: [-104.99, 39.73, -104.97, 39.71] } },
      { geometry: { coordinates: [-104.9, 39.7] }, properties: { osm_type: 'W', osm_id: 3, osm_key: 'highway', osm_value: 'residential', name: 'Mountain Trail Rd' } },
      { geometry: { coordinates: [-105.05, 39.75] }, properties: { osm_type: 'N', osm_id: 4, osm_key: 'highway', osm_value: 'trailhead', name: 'Ridge Trailhead' } },
    ]);
    expect(els.map((e) => e.tags.name)).toEqual(['Washington Park', 'Cherry Creek Trail', 'Ridge Trailhead']);
    expect(els[0].bounds.minlat).toBeCloseTo(39.692, 3);
    expect(els[2].type).toBe('node');
    const names = parseHotspotElements(els, DENVER).map((h) => h.name);
    expect(names).toEqual(expect.arrayContaining(['Washington Park', 'Cherry Creek Trail', 'Ridge Trailhead']));
  });

  it('keeps real destinations, drops pocket parks, dog parks and short footpaths', () => {
    expect(names).toEqual(
      expect.arrayContaining(['Washington Park', 'City Park', 'Cherry Creek Trail', 'Ridge Singletrack', 'Ridge Trailhead'])
    );
    expect(names).not.toContain('Tiny Corner Park');
    expect(names).not.toContain('Elm Dog Park');
    expect(names).not.toContain('Library Path');
  });

  it('starts a trail hotspot at the trail piece nearest the searched place', () => {
    const cc = candidates.find((c) => c.name === 'Cherry Creek Trail')!;
    expect(cc.kind).toBe('trail_paved');
    expect(cc.distanceKm).toBeLessThan(1);
  });

  it('ranks by activity: run = parks + greenways, MTB = dirt trails first, road bike = no dirt', () => {
    const run = rankHotspots(candidates, 'run').map((h) => h.name);
    expect(run.slice(0, 3)).toEqual(expect.arrayContaining(['Washington Park', 'Cherry Creek Trail']));

    const mtb = rankHotspots(candidates, 'mountain_bike').map((h) => h.name);
    expect(mtb[0]).toBe('Ridge Singletrack');

    const road = rankHotspots(candidates, 'road_bike').map((h) => h.name);
    expect(road[0]).toBe('Cherry Creek Trail');
    expect(road).not.toContain('Ridge Singletrack');
  });
});

describe('Time & Pace goal', () => {
  it('45 min at 10:30/mi = about 4.29 mi', () => {
    const km = distanceFromTimeGoalKm(45, paceToSecPerKm(10, 30, 'mi'));
    expect(km / 1.60934).toBeCloseTo(4.2857, 3);
  });

  it('1 h at 16 mph = 16 mi; 1 h at 6:00/km = 10 km', () => {
    expect(distanceFromTimeGoalKm(60, speedToSecPerKm(16, 'mi')) / 1.60934).toBeCloseTo(16, 6);
    expect(distanceFromTimeGoalKm(60, paceToSecPerKm(6, 0, 'km'))).toBeCloseTo(10, 6);
  });

  it('returns 0 for empty input', () => {
    expect(distanceFromTimeGoalKm(0, 400)).toBe(0);
    expect(distanceFromTimeGoalKm(45, 0)).toBe(0);
  });

  it('Est. Duration uses the user pace (no default speed / hill padding)', () => {
    const pace = paceToSecPerKm(10, 30, 'mi');
    const stats = calculateWorkoutStats(4.2857 * 1.60934, 120, 'run', pace);
    expect(stats.durationMinutes).toBe(45);
    // Without a pace the old estimate (default speed + hills) is unchanged
    expect(calculateWorkoutStats(10.2, 0, 'run').durationMinutes).toBe(60);
  });
});
