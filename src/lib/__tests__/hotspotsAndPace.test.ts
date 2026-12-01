import { describe, expect, it } from 'vitest';
import { buildHotspotQuery, parseHotspotElements, rankHotspots } from '../hotspotService';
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

  it('builds one radius query for parks, named trails and trailheads', () => {
    const q = buildHotspotQuery(DENVER);
    // Bounding box (fast) instead of a 10 km "around" search (timed out on big cities)
    expect(q).toMatch(/\[bbox:39\.66\d+,-105\.08\d+,39\.81\d+,-104\.89\d+\]/);
    expect(q).not.toContain('around:');
    expect(q).toContain('"leisure"~"^(park|nature_reserve)$"');
    expect(q).toContain('"highway"="trailhead"');
    // Separate caps so trails can't crowd out the big parks (and vice versa)
    expect(q).toContain('.areas out tags bb 500');
    expect(q).toContain('.trails out tags bb 1200');
    expect(q).toContain('[timeout:12]');
    expect(q).toContain('.trailheads out body');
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
