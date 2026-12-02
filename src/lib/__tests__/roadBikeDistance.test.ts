import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../net/throttle', async (orig) => {
  const actual: any = await orig();
  return { ...actual, queryOverpassJson: vi.fn(async () => null) };
});

import { distanceWindowKm, KM_PER_MILE } from '../distanceTolerance';
import { resetAreaContextForTests } from '../areaContext';
import { resetSurfaceIndexForTests } from '../surfaceIndex';
import {
  calculateTotalDistanceKm,
  generateFullRoute,
  resetAuditBreakerForTests,
  resetGenerationVariantsForTests,
} from '../routingEngine';
import { resetThrottleForTests } from '../net/throttle';

const PIN = { lat: 43.6, lng: -116.2 };
const kx = 111320 * Math.cos((PIN.lat * Math.PI) / 180);
const pt = (x: number, y: number): [number, number] => [PIN.lat + y / 111320, PIN.lng + x / kx];
const line = (a: [number, number], b: [number, number], n: number): [number, number][] =>
  Array.from({ length: n }, (_, i) => [a[0] + ((b[0] - a[0]) * i) / (n - 1), a[1] + ((b[1] - a[1]) * i) / (n - 1)]);
const lineF = (id: number, coords: [number, number][], tags: Record<string, string>, kind = '') => ({
  type: 'Feature',
  properties: { kind, osm_type: 'W', osm_id: id, tags },
  geometry: { type: 'LineString', coordinates: coords.map(([la, ln]) => [ln, la]) },
});

// A SHORT greenbelt (5 km) 800 m south of the pin
const GB = line(pt(-2500, -800), pt(2500, -800), 60);
const greenbelt = Array.from({ length: 5 }, (_, k) =>
  lineF(100 + k, GB.slice(k * 12, k * 12 + 13), { highway: 'cycleway', surface: 'asphalt', name: 'Boise River Greenbelt' })
);
// Dirt foothill paths to the NORTH-EAST (any street route that strays onto them is rejected)
const DIRT = [lineF(200, line(pt(1500, 1500), pt(6000, 6000), 60), { highway: 'path', surface: 'dirt' })];

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  resetAreaContextForTests();
  resetSurfaceIndexForTests();
  resetAuditBreakerForTests();
  resetThrottleForTests();
  resetGenerationVariantsForTests();
});

function stub() {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('postpass.geofabrik.de')) {
        const sql = decodeURIComponent(String(init?.body || '').replace(/^data=/, ''));
        const feats = sql.includes('AS named') ? greenbelt : sql.includes("'busy' AS kind") ? [] : DIRT;
        return new Response(JSON.stringify({ type: 'FeatureCollection', features: feats }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url.includes('routing.openstreetmap.de')) {
        const wps = url.split('/driving/')[1].split('?')[0].split(';')
          .map((p) => p.split(',').map(Number)).map(([lng, lat]) => [lat, lng] as [number, number]);
        const onGb = (p: [number, number]) => Math.abs((p[0] - PIN.lat) * 111320 + 800) < 60 && Math.abs((p[1] - PIN.lng) * kx) <= 2500;
        const geom: [number, number][] = [wps[0]];
        for (let i = 1; i < wps.length; i++) {
          const a = wps[i - 1];
          const b = wps[i];
          if (onGb(a) && onGb(b)) geom.push(...line(a, b, 20).slice(1));
          else geom.push(...line(a, [b[0], a[1]], 15).slice(1), ...line([b[0], a[1]], b, 15).slice(1));
        }
        return new Response(
          JSON.stringify({ code: 'Ok', routes: [{ geometry: { coordinates: geom.map(([la, ln]) => [ln, la]) }, legs: [{ annotation: { nodes: geom.map((_, k) => 500 + k) }, steps: [] }] }] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response('no', { status: 404 });
    })
  );
}

// Harsh world: a ring of untagged paths 1.6 km out — every street route that goes further than that
// rides 200 m along one (the bike router loves these connectors). A paved 13.1 mi loop is impossible
// unless the router stays inside the ring.
const RING_Y = 1600;
const ringPaths = [
  lineF(300, line(pt(-6000, RING_Y), pt(6000, RING_Y), 80), { highway: 'path' }),
  lineF(301, line(pt(-6000, -RING_Y - 800), pt(6000, -RING_Y - 800), 80), { highway: 'path' }),
];
function stubHarsh() {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('postpass.geofabrik.de')) {
        const sql = decodeURIComponent(String(init?.body || '').replace(/^data=/, ''));
        const feats = sql.includes('AS named') ? greenbelt : sql.includes("'busy' AS kind") ? [] : ringPaths;
        return new Response(JSON.stringify({ type: 'FeatureCollection', features: feats }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url.includes('routing.openstreetmap.de')) {
        const wps = url.split('/driving/')[1].split('?')[0].split(';')
          .map((p) => p.split(',').map(Number)).map(([lng, lat]) => [lat, lng] as [number, number]);
        const yOf = (p: [number, number]) => (p[0] - PIN.lat) * 111320;
        const geom: [number, number][] = [wps[0]];
        for (let i = 1; i < wps.length; i++) {
          const a = wps[i - 1];
          const b = wps[i];
          const x0 = (a[1] - PIN.lng) * kx;
          const ring = [RING_Y, -RING_Y - 800].find((ry) => (yOf(a) - ry) * (yOf(b) - ry) < 0);
          if (ring === undefined) {
            geom.push(...line(a, [b[0], a[1]], 15).slice(1), ...line([b[0], a[1]], b, 15).slice(1));
          } else {
            // north/south to the ring, 200 m ALONG the path, then on from its far end
            geom.push(...line(a, pt(x0, ring), 10).slice(1));
            geom.push(...line(pt(x0, ring), pt(x0 + 200, ring), 8).slice(1));
            geom.push(...line(pt(x0 + 200, ring), pt(x0 + 200, yOf(b)), 10).slice(1));
            geom.push(...line(pt(x0 + 200, yOf(b)), b, 15).slice(1));
          }
        }
        return new Response(
          JSON.stringify({ code: 'Ok', routes: [{ geometry: { coordinates: geom.map(([la, ln]) => [ln, la]) }, legs: [{ annotation: { nodes: geom.map((_, k) => 500 + k) }, steps: [] }] }] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response('no', { status: 404 });
    })
  );
}

describe('Road bike when no paved loop of the right length exists', () => {
  it('says so instead of silently returning a far-too-short loop', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    stubHarsh();
    const target = 13.1 * KM_PER_MILE;
    let got: number | null = null;
    let error = '';
    try {
      const route = await generateFullRoute({ startLocation: PIN, startingAddress: 'Pin', activity: 'road_bike', routeType: 'loop', targetDistanceKm: target });
      got = calculateTotalDistanceKm(route.coordinates);
    } catch (e: any) {
      error = String(e?.message || e);
    }
    if (got !== null) {
      const [lo, hi] = distanceWindowKm(target);
      // a route is only acceptable if it is near the requested distance
      expect(got).toBeGreaterThan(lo * 0.9);
      expect(got).toBeLessThan(hi * 1.1);
    } else {
      expect(error).toMatch(/13\.1 mi|closest/i);
    }
  }, 120000);
});

describe('Road bike 13.1 mi loop next to a short greenbelt (reported 5.2 mi)', () => {
  for (const variant of [0, 1, 2]) {
    it(`lands inside the distance window (click ${variant + 1})`, async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      stub();
      const target = 13.1 * KM_PER_MILE;
      const route = await generateFullRoute({
        startLocation: PIN,
        startingAddress: 'Pin',
        activity: 'road_bike',
        routeType: 'loop',
        targetDistanceKm: target,
        variantIndex: variant,
      });
      const [lo, hi] = distanceWindowKm(target);
      const got = calculateTotalDistanceKm(route.coordinates);
      expect(got / KM_PER_MILE).toBeGreaterThan(lo / KM_PER_MILE - 0.0001);
      expect(got).toBeLessThanOrEqual(hi);
    }, 120000);
  }
});

describe('Grid streets: corner-only loops are valid (were thrown away and the loop shrank)', () => {
  it('13.1 mi road-bike loop on a street grid lands inside the window', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL) => {
        const url = String(input);
        if (!url.includes('routing.openstreetmap.de')) return new Response('no', { status: 404 });
        const wps = url.split('/driving/')[1].split('?')[0].split(';').map((p) => p.split(',').map(Number));
        // Straight grid streets: after cleanup only the corners remain (rectangle = 5 points)
        const geom: number[][] = [wps[0]];
        for (let i = 1; i < wps.length; i++) geom.push([wps[i][0], wps[i - 1][1]], wps[i]);
        return new Response(
          JSON.stringify({ code: 'Ok', routes: [{ geometry: { coordinates: geom }, legs: [{ annotation: { nodes: [] }, steps: [] }] }] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      })
    );
    const target = 13.1 * KM_PER_MILE;
    const route = await generateFullRoute({ startLocation: PIN, startingAddress: 'Pin', activity: 'road_bike', routeType: 'loop', targetDistanceKm: target, unit: 'mi' });
    const [lo, hi] = distanceWindowKm(target);
    const got = calculateTotalDistanceKm(route.coordinates);
    expect(got).toBeGreaterThanOrEqual(lo);
    expect(got).toBeLessThanOrEqual(hi);
  }, 120000);
});
