import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../net/throttle', async (orig) => {
  const actual: any = await orig();
  return { ...actual, queryOverpassJson: vi.fn(async () => null) };
});

import { classifyUnpaved, resetSurfaceIndexForTests } from '../surfaceIndex';
import { isLikelyPavedBikePath, isWayAllowedForActivity } from '../roadPolicy';
import { resetAreaContextForTests } from '../areaContext';
import { distanceWindowKm, KM_PER_MILE } from '../distanceTolerance';
import {
  calculateTotalDistanceKm,
  generateFullRoute,
  resetAuditBreakerForTests,
  resetGenerationVariantsForTests,
} from '../routingEngine';
import { resetThrottleForTests } from '../net/throttle';

// Screenshot 2: pin right next to the Boise River Greenbelt
const PIN = { lat: 43.5776, lng: -116.1513 };
const kx = 111320 * Math.cos((PIN.lat * Math.PI) / 180);
const pt = (x: number, y: number): [number, number] => [PIN.lat + y / 111320, PIN.lng + x / kx];
const line = (a: [number, number], b: [number, number], n: number): [number, number][] =>
  Array.from({ length: n }, (_, i) => [a[0] + ((b[0] - a[0]) * i) / (n - 1), a[1] + ((b[1] - a[1]) * i) / (n - 1)]);
const lineF = (id: number, coords: [number, number][], tags: Record<string, string | null>, kind = '') => ({
  type: 'Feature',
  properties: { kind, osm_type: 'W', osm_id: id, tags },
  geometry: { type: 'LineString', coordinates: coords.map(([la, ln]) => [ln, la]) },
});

// 40 km greenbelt 30 m from the pin, mapped the common US way: path + bicycle=designated, NO surface
const GB = line(pt(-20000, 30), pt(20000, 30), 400);
const GB_TAGS = { highway: 'path', bicycle: 'designated', foot: 'designated', name: 'Boise River Greenbelt', surface: null };
const greenbelt = Array.from({ length: 20 }, (_, k) => lineF(100 + k, GB.slice(k * 20, k * 20 + 21), GB_TAGS));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  resetAreaContextForTests();
  resetSurfaceIndexForTests();
  resetAuditBreakerForTests();
  resetThrottleForTests();
  resetGenerationVariantsForTests();
});

describe('Untagged multi-use paths are bike paths, not dirt', () => {
  it('path + bicycle=designated (no surface) is a likely paved bike path; real dirt is not', () => {
    expect(isLikelyPavedBikePath({ highway: 'path', bicycle: 'designated' })).toBe(true);
    expect(isWayAllowedForActivity({ highway: 'path', bicycle: 'designated' }, 'road_bike')).toBe(true);
    expect(classifyUnpaved(GB_TAGS)).toBeNull();
    expect(classifyUnpaved({ highway: 'path', bicycle: 'designated', surface: 'gravel' })).toBe('hard');
    expect(classifyUnpaved({ highway: 'path', bicycle: 'designated', 'mtb:scale': '1' })).toBe('hard');
    expect(classifyUnpaved({ highway: 'path', name: 'Hulls Gulch Trail' })).toBe('soft');
    expect(classifyUnpaved({ highway: 'path' })).toBe('soft');
    expect(classifyUnpaved({ highway: 'track' })).toBe('hard');
  });
});

describe('Road bike 20 mi Out & Back starting next to the greenbelt (reported "closest was 1.4 mi")', () => {
  it('rides the greenbelt and hits the distance', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.includes('postpass.geofabrik.de')) {
          const sql = decodeURIComponent(String(init?.body || '').replace(/^data=/, ''));
          // greenway query AND unpaved query both see the greenbelt (as Postpass would)
          const feats = sql.includes("'busy' AS kind") ? [] : greenbelt;
          return new Response(JSON.stringify({ type: 'FeatureCollection', features: feats }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        if (url.includes('routing.openstreetmap.de')) {
          const wps = url.split('/driving/')[1].split('?')[0].split(';')
            .map((p) => p.split(',').map(Number)).map(([lng, lat]) => [lat, lng] as [number, number]);
          const near = (p: [number, number]) => Math.abs((p[0] - PIN.lat) * 111320 - 30) < 80;
          const geom: [number, number][] = [wps[0]];
          for (let i = 1; i < wps.length; i++) {
            const a = wps[i - 1];
            const b = wps[i];
            if (near(a) && near(b)) geom.push(...line(pt((a[1] - PIN.lng) * kx, 30), pt((b[1] - PIN.lng) * kx, 30), 40).slice(1), b);
            else geom.push(...line(a, [b[0], a[1]], 15).slice(1), ...line([b[0], a[1]], b, 15).slice(1));
          }
          return new Response(
            JSON.stringify({ code: 'Ok', routes: [{ geometry: { coordinates: geom.map(([la, ln]) => [ln, la]) }, legs: [{ annotation: { nodes: geom.map((_, k) => 900 + k) }, steps: [] }] }] }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        return new Response('no', { status: 404 });
      })
    );
    const target = 20 * KM_PER_MILE;
    const route = await generateFullRoute({ startLocation: PIN, startingAddress: 'Pin', activity: 'road_bike', routeType: 'out_and_back', targetDistanceKm: target, unit: 'mi' });
    const [lo, hi] = distanceWindowKm(target);
    const got = calculateTotalDistanceKm(route.coordinates);
    expect(got).toBeGreaterThanOrEqual(lo);
    expect(got).toBeLessThanOrEqual(hi);
    const onGb = route.coordinates.filter((c) => Math.abs((c[0] - PIN.lat) * 111320 - 30) < 15).length / route.coordinates.length;
    expect(onGb).toBeGreaterThan(0.5);
  }, 120000);
});

describe('Road bike 20 mi Out & Back with bike-lane roads further out (turnaround snapping)', () => {
  it('aims the turnaround far along the bike-lane road, not at its end nearest the start', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    // Bike-lane roads that START ~8 km out and run outward to ~22 km, in 4 directions
    const dirs = [0, Math.PI / 2, Math.PI, -Math.PI / 2];
    const bikeLanes = dirs.flatMap((th, k) => {
      const ray = line(pt(8000 * Math.cos(th), 8000 * Math.sin(th)), pt(22000 * Math.cos(th), 22000 * Math.sin(th)), 60);
      return Array.from({ length: 6 }, (_, j) =>
        lineF(500 + k * 10 + j, ray.slice(j * 10, j * 10 + 11), { highway: 'tertiary', cycleway: 'lane', name: `Bikeway ${k}` })
      );
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.includes('postpass.geofabrik.de')) {
          const sql = decodeURIComponent(String(init?.body || '').replace(/^data=/, ''));
          const feats = sql.includes('AS named') ? bikeLanes : [];
          return new Response(JSON.stringify({ type: 'FeatureCollection', features: feats }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        if (url.includes('routing.openstreetmap.de')) {
          const wps = url.split('/driving/')[1].split('?')[0].split(';')
            .map((p) => p.split(',').map(Number)).map(([lng, lat]) => [lat, lng] as [number, number]);
          const geom: [number, number][] = [wps[0]];
          for (let i = 1; i < wps.length; i++) {
            const a = wps[i - 1];
            const b = wps[i];
            // street grid with a small jog in the middle of each leg (real roads are never ruler-straight)
            const mid: [number, number] = [(a[0] + b[0]) / 2 + 0.0004, (a[1] + b[1]) / 2 + 0.0004];
            geom.push(...line(a, mid, 20).slice(1), ...line(mid, b, 20).slice(1));
          }
          return new Response(
            JSON.stringify({ code: 'Ok', routes: [{ geometry: { coordinates: geom.map(([la, ln]) => [ln, la]) }, legs: [{ annotation: { nodes: geom.map((_, k) => 2000 + k) }, steps: [] }] }] }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        return new Response('no', { status: 404 });
      })
    );
    const target = 20 * KM_PER_MILE;
    const route = await generateFullRoute({ startLocation: PIN, startingAddress: 'Pin', activity: 'road_bike', routeType: 'out_and_back', targetDistanceKm: target, unit: 'mi' });
    const [lo, hi] = distanceWindowKm(target);
    const got = calculateTotalDistanceKm(route.coordinates);
    expect(got).toBeGreaterThanOrEqual(lo);
    expect(got).toBeLessThanOrEqual(hi);
  }, 120000);
});
