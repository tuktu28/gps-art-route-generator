import { afterEach, describe, expect, it, vi } from 'vitest';

// Overpass down (as on the live site): street data comes from Postpass
vi.mock('../net/throttle', async (orig) => {
  const actual: any = await orig();
  return { ...actual, queryOverpassJson: vi.fn(async () => null) };
});

import { resetAreaContextForTests } from '../areaContext';
import { resetSurfaceIndexForTests } from '../surfaceIndex';
import {
  buildPointToPointCorridorWaypoints,
  calculateDistanceMeters,
  calculateTotalDistanceKm,
  CorridorNode,
  generateFullRoute,
  resetAuditBreakerForTests,
  resetGenerationVariantsForTests,
  resetRoutingCachesForTests,
} from '../routingEngine';
import { resetThrottleForTests } from '../net/throttle';

// Washington Park → Downtown Denver style: start and end 6 km apart (E–W)
const START = { lat: 39.7, lng: -104.97 };
const kx = 111320 * Math.cos((START.lat * Math.PI) / 180);
const pt = (x: number, y: number): [number, number] => [START.lat + y / 111320, START.lng + x / kx];
const line = (a: [number, number], b: [number, number], n: number): [number, number][] =>
  Array.from({ length: n }, (_, i) => [a[0] + ((b[0] - a[0]) * i) / (n - 1), a[1] + ((b[1] - a[1]) * i) / (n - 1)]);
const END_XY: [number, number] = [6000, 0];
const END = { lat: pt(...END_XY)[0], lng: pt(...END_XY)[1] };
const yOf = (p: [number, number]) => (p[0] - START.lat) * 111320;

const GB_Y = 600;
const GREENWAY = line(pt(-3000, GB_Y), pt(9000, GB_Y), 121); // 100 m spacing
const onGw = (p: [number, number]) => Math.abs(yOf(p) - GB_Y) < 40;

const lineF = (id: number, coords: [number, number][], tags: Record<string, string>) => ({
  type: 'Feature',
  properties: { kind: '', osm_type: 'W', osm_id: id, tags },
  geometry: { type: 'LineString', coordinates: coords.map(([la, ln]) => [ln, la]) },
});
const greenwayFeatures = Array.from({ length: 12 }, (_, k) =>
  lineF(100 + k, GREENWAY.slice(k * 10, k * 10 + 11), { highway: 'cycleway', surface: 'asphalt', name: 'Cherry Creek Trail' })
);

function stub(greenways: any[]) {
  const calls: string[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('postpass.geofabrik.de')) {
        const sql = decodeURIComponent(String(init?.body || '').replace(/^data=/, ''));
        const feats = sql.includes('AS named') ? greenways : [];
        return new Response(JSON.stringify({ type: 'FeatureCollection', features: feats }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes('routing.openstreetmap.de')) {
        calls.push(url);
        const wps = url.split('/driving/')[1].split('?')[0].split(';')
          .map((p) => p.split(',').map(Number)).map(([lng, lat]) => [lat, lng] as [number, number]);
        const geom: [number, number][] = [wps[0]];
        for (let i = 1; i < wps.length; i++) {
          const a = wps[i - 1];
          const b = wps[i];
          if (onGw(a) && onGw(b)) {
            const near = (q: [number, number]) =>
              GREENWAY.reduce((bi, p, k) => (Math.abs(p[1] - q[1]) < Math.abs(GREENWAY[bi][1] - q[1]) ? k : bi), 0);
            const ia = near(a);
            const ib = near(b);
            const seg = ia <= ib ? GREENWAY.slice(ia, ib + 1) : GREENWAY.slice(ib, ia + 1).reverse();
            geom.push(...seg, b);
          } else {
            // street grid: north/south first, then east/west
            const nA = Math.max(2, Math.round((Math.abs(b[0] - a[0]) * 111320) / 100));
            const nB = Math.max(2, Math.round((Math.abs(b[1] - a[1]) * kx) / 100));
            geom.push(...line(a, [b[0], a[1]], nA).slice(1), ...line([b[0], a[1]], b, nB).slice(1));
          }
        }
        return new Response(
          JSON.stringify({
            code: 'Ok',
            routes: [
              {
                geometry: { coordinates: geom.map(([la, ln]) => [ln, la]) },
                legs: [{ annotation: { nodes: geom.map((_, k) => 9000 + k) }, steps: [] }],
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.includes('open-meteo')) return new Response('down', { status: 503 });
      return new Response('no', { status: 404 });
    })
  );
  return calls;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  resetAreaContextForTests();
  resetSurfaceIndexForTests();
  resetAuditBreakerForTests();
  resetThrottleForTests();
  resetGenerationVariantsForTests();
  resetRoutingCachesForTests();
});

const greenShareOf = (coords: [number, number][]) => {
  let on = 0;
  for (let i = 1; i < coords.length; i++) {
    if (onGw(coords[i - 1]) && onGw(coords[i])) on += calculateTotalDistanceKm([coords[i - 1], coords[i]]);
  }
  return on / calculateTotalDistanceKm(coords);
};
const endsAt = (coords: [number, number][], p: { lat: number; lng: number }) =>
  calculateDistanceMeters(coords[coords.length - 1], [p.lat, p.lng]) < 60;

describe('Point to Point waypoints along a greenway', () => {
  it('follows the greenway lying between start and end, in order', () => {
    const corridors: CorridorNode[] = [
      { wayId: 1, lat: GREENWAY[30][0], lng: GREENWAY[30][1], geometry: GREENWAY, type: 'greenway', name: 'Cherry Creek Trail' } as CorridorNode,
    ];
    const wps = buildPointToPointCorridorWaypoints(START, END, corridors, 'run', 6 * 1.3)!;
    expect(wps).not.toBeNull();
    expect(wps[0]).toEqual([START.lat, START.lng]);
    expect(wps[wps.length - 1]).toEqual([END.lat, END.lng]);
    const inner = wps.slice(1, -1);
    expect(inner.length).toBeGreaterThanOrEqual(2);
    expect(inner.every(onGw)).toBe(true);
    const xs = inner.map((p) => (p[1] - START.lng) * kx);
    expect([...xs].sort((a, b) => a - b)).toEqual(xs); // west → east, toward the end
  });

  it('ignores a greenway far off to the side', () => {
    const far = line(pt(0, 5000), pt(6000, 5000), 61);
    const corridors: CorridorNode[] = [
      { wayId: 2, lat: far[0][0], lng: far[0][1], geometry: far, type: 'greenway', name: 'Far Trail' } as CorridorNode,
    ];
    expect(buildPointToPointCorridorWaypoints(START, END, corridors, 'run', 6 * 1.3)).toBeNull();
  });
});

describe('Point to Point generation', () => {
  it('run, no distance set: takes the greenway between the points (≤30% longer) and finishes at the end', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    stub(greenwayFeatures);
    const route = await generateFullRoute({
      startLocation: START,
      startingAddress: 'Washington Park',
      endLocation: END,
      endingAddress: 'Downtown Denver',
      activity: 'run',
      routeType: 'point_to_point',
      targetDistanceKm: 0,
      unit: 'mi',
    });
    expect(route.routeType).toBe('point_to_point');
    expect(endsAt(route.coordinates, END)).toBe(true);
    expect(greenShareOf(route.coordinates)).toBeGreaterThan(0.6);
    expect(route.stats.distanceKm).toBeLessThan(6 * 1.3);
    expect(route.endingAddress).toBe('Downtown Denver');
    expect(route.name).toContain('Point to Point');
  }, 120000);

  it('no greenways: the direct way, start to end', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    stub([]);
    const route = await generateFullRoute({
      startLocation: START,
      startingAddress: 'A',
      endLocation: END,
      activity: 'road_bike',
      routeType: 'point_to_point',
      targetDistanceKm: 0,
    });
    expect(endsAt(route.coordinates, END)).toBe(true);
    expect(route.stats.distanceKm).toBeGreaterThan(5.9);
    expect(route.stats.distanceKm).toBeLessThan(6.3);
  }, 120000);

  it('with a longer distance set: stretches the route to it', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    stub([]);
    const route = await generateFullRoute({
      startLocation: START,
      startingAddress: 'A',
      endLocation: END,
      activity: 'run',
      routeType: 'point_to_point',
      targetDistanceKm: 10,
    });
    expect(endsAt(route.coordinates, END)).toBe(true);
    expect(Math.abs(route.stats.distanceKm - 10) / 10).toBeLessThanOrEqual(0.05);
  }, 120000);

  it('distance shorter than the direct way: explains instead of cutting the route short', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    stub([]);
    await expect(
      generateFullRoute({
        startLocation: START,
        startingAddress: 'A',
        endLocation: END,
        activity: 'run',
        routeType: 'point_to_point',
        targetDistanceKm: 3 * 1.60934,
        unit: 'mi',
      })
    ).rejects.toThrow(/shortest way between these points is 3\.7 mi/);
  }, 120000);

  it('start and end on the same spot, or no end: clear message', async () => {
    stub([]);
    await expect(
      generateFullRoute({ startLocation: START, startingAddress: 'A', endLocation: START, activity: 'run', routeType: 'point_to_point', targetDistanceKm: 0 })
    ).rejects.toThrow(/same spot/);
    await expect(
      generateFullRoute({ startLocation: START, startingAddress: 'A', activity: 'run', routeType: 'point_to_point', targetDistanceKm: 0 })
    ).rejects.toThrow(/end point/);
  });

  it('regenerate shows a different way between the same points', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    stub([]);
    const args = {
      startLocation: START,
      startingAddress: 'A',
      endLocation: END,
      activity: 'run' as const,
      routeType: 'point_to_point' as const,
      targetDistanceKm: 0,
    };
    const first = await generateFullRoute(args);
    const second = await generateFullRoute(args);
    expect(endsAt(second.coordinates, END)).toBe(true);
    const maxGap = Math.max(...second.coordinates.map((c) => Math.min(...first.coordinates.map((d) => calculateDistanceMeters(c, d)))));
    expect(maxGap).toBeGreaterThan(200);
  }, 120000);
});
