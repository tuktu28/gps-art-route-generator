import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../net/throttle', async (orig) => {
  const actual: any = await orig();
  return { ...actual, queryOverpassJson: vi.fn(async () => null) }; // Overpass down
});

import { isPostpassInOutage, queryPostpass, resetPostpassForTests } from '../net/postpass';
import { resetAreaContextForTests } from '../areaContext';
import { resetSurfaceIndexForTests } from '../surfaceIndex';
import { distanceWindowKm, KM_PER_MILE } from '../distanceTolerance';
import {
  calculateTotalDistanceKm,
  generateFullRoute,
  isSameRoute,
  resetAuditBreakerForTests,
  resetGenerationVariantsForTests,
  resetRoutingCachesForTests,
} from '../routingEngine';
import { resetThrottleForTests } from '../net/throttle';

const PIN = { lat: 43.5776, lng: -116.1513 };
const kx = 111320 * Math.cos((PIN.lat * Math.PI) / 180);
const pt = (x: number, y: number): [number, number] => [PIN.lat + y / 111320, PIN.lng + x / kx];
const line = (a: [number, number], b: [number, number], n: number): [number, number][] =>
  Array.from({ length: n }, (_, i) => [a[0] + ((b[0] - a[0]) * i) / (n - 1), a[1] + ((b[1] - a[1]) * i) / (n - 1)]);
const json = (body: any, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  resetPostpassForTests();
  resetAreaContextForTests();
  resetSurfaceIndexForTests();
  resetAuditBreakerForTests();
  resetThrottleForTests();
  resetGenerationVariantsForTests();
  resetRoutingCachesForTests();
});

describe('Postpass outage', () => {
  it('after one timeout, later lookups return at once instead of waiting again', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const fetchMock = vi.fn(
      (_u: string, init: RequestInit) =>
        new Promise<Response>((_r, rej) => init.signal?.addEventListener('abort', () => rej(new Error('aborted'))))
    );
    vi.stubGlobal('fetch', fetchMock);
    expect(await queryPostpass('SELECT 1', { timeoutMs: 200 })).toBeNull();
    expect(isPostpassInOutage()).toBe(true);
    const t0 = Date.now();
    expect(await queryPostpass('SELECT 2', { timeoutMs: 5000 })).toBeNull();
    expect(Date.now() - t0).toBeLessThan(100);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe('Same route detection', () => {
  const loop = [...line(pt(0, 0), pt(1000, 0), 20), ...line(pt(1000, 0), pt(1000, 1000), 20), ...line(pt(1000, 1000), pt(0, 0), 20)];
  it('same line (even resampled) = same; a different loop = different', () => {
    expect(isSameRoute(loop, loop.filter((_, i) => i % 3 === 0 || i === loop.length - 1))).toBe(true);
    const other = [...line(pt(0, 0), pt(-1000, 0), 20), ...line(pt(-1000, 0), pt(-1000, 1000), 20), ...line(pt(-1000, 1000), pt(0, 0), 20)];
    expect(isSameRoute(loop, other)).toBe(false);
  });
});

// Greenbelt pieces as Photon returns them (centre point + bounding box), 200 m apart along y = 40 m
const photonGreenbelt = Array.from({ length: 120 }, (_, k) => {
  const x = -12000 + k * 200;
  const [la, ln] = pt(x, 40);
  const [la1, ln1] = pt(x - 100, 40);
  const [la2, ln2] = pt(x + 100, 40);
  return {
    geometry: { type: 'Point', coordinates: [ln, la] },
    properties: { osm_type: 'W', osm_id: 7000 + k, osm_key: 'highway', osm_value: 'path', name: 'Boise River Greenbelt', extent: [ln1, la1 + 0.00005, ln2, la1 - 0.00005] },
  };
});

describe('Road bike 20 mi Out & Back with Overpass AND Postpass down', () => {
  it('still finds the greenbelt (via Photon) and rides it', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL) => {
        const url = String(input);
        if (url.includes('postpass.geofabrik.de')) return new Response('timeout', { status: 504 });
        if (url.includes('photon.komoot.io')) {
          return json({ features: /q=greenbelt/.test(url) ? photonGreenbelt : [] });
        }
        if (url.includes('routing.openstreetmap.de')) {
          const wps = url.split('/driving/')[1].split('?')[0].split(';')
            .map((p) => p.split(',').map(Number)).map(([lng, lat]) => [lat, lng] as [number, number]);
          const onGb = (p: [number, number]) => Math.abs((p[0] - PIN.lat) * 111320 - 40) < 60;
          const geom: [number, number][] = [wps[0]];
          for (let i = 1; i < wps.length; i++) {
            const a = wps[i - 1];
            const b = wps[i];
            if (onGb(a) && onGb(b)) geom.push(...line(pt((a[1] - PIN.lng) * kx, 40), pt((b[1] - PIN.lng) * kx, 40), 20).slice(1), b);
            else {
              const mid: [number, number] = [(a[0] + b[0]) / 2 + 0.0003, (a[1] + b[1]) / 2];
              geom.push(...line(a, mid, 15).slice(1), ...line(mid, b, 15).slice(1));
            }
          }
          return json({ code: 'Ok', routes: [{ geometry: { coordinates: geom.map(([la, ln]) => [ln, la]) }, legs: [{ annotation: { nodes: geom.map((_, k) => 3000 + k) }, steps: [] }] }] });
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
    let gbM = 0;
    for (let i = 1; i < route.coordinates.length; i++) {
      const a = route.coordinates[i - 1];
      const b = route.coordinates[i];
      const on = (p: [number, number]) => Math.abs((p[0] - PIN.lat) * 111320 - 40) < 20;
      if (on(a) && on(b)) gbM += calculateTotalDistanceKm([a, b]) * 1000;
    }
    expect(gbM / (got * 1000)).toBeGreaterThan(0.6); // most of the ride on the greenbelt
  }, 180000);
});

describe('Generate never shows the same route twice in a row', () => {
  it('3 clicks on a coarse street grid (where different plans snap to the same streets)', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    // Router snaps every turn point to a 1.2 km street grid: many plans collapse to the same loop
    const G = 1200;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL) => {
        const url = String(input);
        if (!url.includes('routing.openstreetmap.de')) return new Response('down', { status: 504 });
        const raw = url.split('/driving/')[1].split('?')[0].split(';')
          .map((p) => p.split(',').map(Number)).map(([lng, lat]) => [lat, lng] as [number, number]);
        const snap = (p: [number, number], i: number, n: number): [number, number] => {
          if (i === 0 || i === n - 1) return p;
          const x = Math.round(((p[1] - PIN.lng) * kx) / G) * G;
          const y = Math.round(((p[0] - PIN.lat) * 111320) / G) * G;
          return pt(x, y);
        };
        const wps = raw.map((p, i) => snap(p, i, raw.length));
        const geom: [number, number][] = [wps[0]];
        for (let i = 1; i < wps.length; i++) {
          const a = wps[i - 1];
          const b = wps[i];
          geom.push(...line(a, [a[0], b[1]], 12).slice(1), ...line([a[0], b[1]], b, 12).slice(1));
        }
        return json({ code: 'Ok', routes: [{ geometry: { coordinates: geom.map(([la, ln]) => [ln, la]) }, legs: [{ annotation: { nodes: geom.map((_, k) => 5000 + k) }, steps: [] }] }] });
      })
    );
    const shown: [number, number][][] = [];
    for (let click = 0; click < 3; click++) {
      try {
        const r = await generateFullRoute({ startLocation: PIN, startingAddress: 'Pin', activity: 'run', routeType: 'loop', targetDistanceKm: 8 });
        shown.push(r.coordinates);
      } catch {
        // a "couldn't build" message is fine here; a repeat is not
      }
    }
    for (let i = 1; i < shown.length; i++) expect(isSameRoute(shown[i], shown[i - 1])).toBe(false);
  }, 240000);
});
