import { afterEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ overpass: null as null | ((q: string) => any) }));
vi.mock('../net/throttle', async (orig) => {
  const actual: any = await orig();
  return { ...actual, queryOverpassJson: vi.fn(async (q: string) => (mocks.overpass ? mocks.overpass(q) : null)) };
});

import { distanceToleranceFraction, distanceWindowKm, KM_PER_MILE } from '../distanceTolerance';
import { calculateTotalDistanceKm, generateFullRoute, generateRoadLoopRoute, resetAuditBreakerForTests } from '../routingEngine';
import { createRoutingBudget, resetThrottleForTests } from '../net/throttle';

const mi = (km: number) => km / KM_PER_MILE;

describe('Distance window shrinks for shorter routes', () => {
  it('3.1 mi -> 3.0 to 3.2 mi', () => {
    const [lo, hi] = distanceWindowKm(3.1 * KM_PER_MILE);
    expect(mi(lo)).toBeCloseTo(3.0, 2);
    expect(mi(hi)).toBeCloseTo(3.2, 2);
  });
  it('10 mi -> 9.5 to 10.5 mi', () => {
    const [lo, hi] = distanceWindowKm(10 * KM_PER_MILE);
    expect(mi(lo)).toBeCloseTo(9.5, 2);
    expect(mi(hi)).toBeCloseTo(10.5, 2);
  });
  it('in between it grows smoothly, and stays ±5% above 10 mi', () => {
    expect(distanceToleranceFraction(5 * KM_PER_MILE) * 5).toBeCloseTo(0.175, 3); // ±0.175 mi
    expect(distanceToleranceFraction(26.2 * KM_PER_MILE)).toBeCloseTo(0.05, 6);
    expect(distanceToleranceFraction(1 * KM_PER_MILE) * 1).toBeCloseTo(0.1, 6); // never tighter than ±0.1 mi
  });
});

// ---- End-to-end: the street router returns loops ~25% longer than the planned shape ----
const START = { lat: 39.74, lng: -104.99 };
function stubRouter(stretch = 1.25, fixedJog = 0) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (!url.includes('routing.openstreetmap.de')) return new Response('no', { status: 404 });
      const wps = url.split('/driving/')[1].split('?')[0].split(';')
        .map((p) => p.split(',').map(Number)).map(([lng, lat]) => [lat, lng] as [number, number]);
      // Street-grid detour: go north/south first then east/west (an "L" per leg)
      const pts: [number, number][] = [wps[0]];
      for (let i = 1; i < wps.length; i++) pts.push([wps[i][0], wps[i - 1][1]], wps[i]);
      // Densify + small wiggle so length ≈ stretch × L-path length
      const dense: [number, number][] = [pts[0]];
      for (let i = 1; i < pts.length; i++) {
        for (let k = 1; k <= 12; k++) {
          const t = k / 12;
          const lat = pts[i - 1][0] + (pts[i][0] - pts[i - 1][0]) * t;
          const lng = pts[i - 1][1] + (pts[i][1] - pts[i - 1][1]) * t;
          const segKm = calculateTotalDistanceKm([pts[i - 1], pts[i]]) / 12;
          // Proportional stretch plus a FIXED ~70 m jog per point (detours that don't scale with size)
          const wiggle =
            k % 2 === 0 || k === 12
              ? 0
              : ((Math.sqrt(stretch * stretch - 1) * segKm) / 2 + 0.035 * fixedJog) / 111.32;
          dense.push([lat + wiggle, lng + wiggle]);
        }
      }
      return new Response(
        JSON.stringify({
          code: 'Ok',
          routes: [{ geometry: { coordinates: dense.map(([la, ln]) => [ln, la]) }, legs: [{ annotation: { nodes: dense.map((_, i) => 9000 + i) }, steps: [] }] }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    })
  );
}

afterEach(() => {
  vi.unstubAllGlobals();
  mocks.overpass = null;
  resetAuditBreakerForTests();
  resetThrottleForTests();
});

describe('Loops land inside the window', () => {
  for (const miles of [3.1, 10]) {
    it(`${miles} mi run loop`, async () => {
      stubRouter(1.25, 0.5);
      const target = miles * KM_PER_MILE;
      const res = await generateRoadLoopRoute(START, target, 'run', createRoutingBudget(20), 0);
      const [lo, hi] = distanceWindowKm(target);
      const got = calculateTotalDistanceKm(res.coordinates);
      expect(got).toBeGreaterThanOrEqual(lo);
      expect(got).toBeLessThanOrEqual(hi);
    }, 90000);
  }
});

describe('Road bike with map-data servers down', () => {
  it('builds the route and flags "Surface Not Verified"', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    stubRouter();
    const route = await generateFullRoute({
      startLocation: START,
      startingAddress: 'Test',
      activity: 'road_bike',
      routeType: 'loop',
      targetDistanceKm: 16,
    });
    expect(route.surfaceUnverified).toBe(true);
    vi.restoreAllMocks();
  }, 90000);
});
