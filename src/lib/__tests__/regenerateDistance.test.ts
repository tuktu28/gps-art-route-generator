import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../net/throttle', async (orig) => {
  const actual: any = await orig();
  return { ...actual, queryOverpassJson: vi.fn(async () => null) };
});

import { distanceWindowKm, KM_PER_MILE } from '../distanceTolerance';
import { resetAreaContextForTests } from '../areaContext';
import { resetSurfaceIndexForTests } from '../surfaceIndex';
import { calculateTotalDistanceKm, generateFullRoute, resetAuditBreakerForTests, resetGenerationVariantsForTests } from '../routingEngine';
import { resetThrottleForTests } from '../net/throttle';

// Screenshot 1: Pin (43.5827, -116.1873). Simulate the Boise River 500 m north: nothing beyond it.
const PIN = { lat: 43.5827, lng: -116.1873 };
const RIVER_LAT = PIN.lat + 500 / 111320;

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  resetAreaContextForTests();
  resetSurfaceIndexForTests();
  resetAuditBreakerForTests();
  resetThrottleForTests();
  resetGenerationVariantsForTests();
});

describe('Run 6.2 mi loop: clicking Generate again keeps working (reported "closest was 4.7 mi")', () => {
  it('4 clicks in a row all land inside the distance window', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL) => {
        const url = String(input);
        if (!url.includes('routing.openstreetmap.de')) return new Response('no', { status: 404 });
        const wps = url.split('/driving/')[1].split('?')[0].split(';')
          .map((p) => p.split(',').map(Number))
          // the router can't go past the river: waypoints beyond it snap to the bank
          .map(([lng, lat]) => [Math.min(lat, RIVER_LAT), lng] as [number, number]);
        const geom: [number, number][] = [wps[0]];
        for (let i = 1; i < wps.length; i++) {
          const a = wps[i - 1];
          const b = wps[i];
          const mid: [number, number] = [b[0], a[1]];
          for (let k = 1; k <= 12; k++) geom.push([a[0] + ((mid[0] - a[0]) * k) / 12, a[1] + ((mid[1] - a[1]) * k) / 12]);
          for (let k = 1; k <= 12; k++) geom.push([mid[0] + ((b[0] - mid[0]) * k) / 12, mid[1] + ((b[1] - mid[1]) * k) / 12]);
        }
        return new Response(
          JSON.stringify({ code: 'Ok', routes: [{ geometry: { coordinates: geom.map(([la, ln]) => [ln, la]) }, legs: [{ annotation: { nodes: geom.map((_, k) => 100 + k) }, steps: [] }] }] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      })
    );
    const target = 6.2 * KM_PER_MILE;
    const [lo, hi] = distanceWindowKm(target);
    for (let click = 0; click < 4; click++) {
      const route = await generateFullRoute({ startLocation: PIN, startingAddress: 'Pin', activity: 'run', routeType: 'loop', targetDistanceKm: target, unit: 'mi' });
      const got = calculateTotalDistanceKm(route.coordinates);
      expect(got).toBeGreaterThanOrEqual(lo);
      expect(got).toBeLessThanOrEqual(hi);
    }
  }, 240000);
});
