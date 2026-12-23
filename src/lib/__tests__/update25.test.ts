import { afterEach, describe, expect, it, vi } from 'vitest';

// Overpass down (as on the live site): everything comes from Postpass
vi.mock('../net/throttle', async (orig) => {
  const actual: any = await orig();
  return { ...actual, queryOverpassJson: vi.fn(async () => null) };
});

import { resetAreaContextForTests } from '../areaContext';
import { resetPostpassForTests } from '../net/postpass';
import { ensureUnpavedIndex, findUnpavedAlongRoute, getUnpavedIndexFor, resetSurfaceIndexForTests } from '../surfaceIndex';
import {
  calculateDistanceMeters,
  calculateTotalDistanceKm,
  generateFullRoute,
  isRepeatRoute,
  setVariantSeedForTests,
  variantRandom,
  resetAuditBreakerForTests,
  resetGenerationVariantsForTests,
  resetRoutingCachesForTests,
} from '../routingEngine';
import { resetThrottleForTests } from '../net/throttle';

const PIN = { lat: 43.5835, lng: -116.1886 }; // the 5 mi loop pin from the report
const kx = 111320 * Math.cos((PIN.lat * Math.PI) / 180);
const pt = (x: number, y: number): [number, number] => [PIN.lat + y / 111320, PIN.lng + x / kx];
const xyOf = (p: [number, number]) => [(p[1] - PIN.lng) * kx, (p[0] - PIN.lat) * 111320];
const line = (a: [number, number], b: [number, number], n: number): [number, number][] =>
  Array.from({ length: n }, (_, i) => [a[0] + ((b[0] - a[0]) * i) / (n - 1), a[1] + ((b[1] - a[1]) * i) / (n - 1)]);
const densify = (corners: [number, number][], stepM = 50): [number, number][] => {
  const out: [number, number][] = [corners[0]];
  for (let i = 1; i < corners.length; i++) {
    const n = Math.max(2, Math.round(calculateDistanceMeters(corners[i - 1], corners[i]) / stepM) + 1);
    out.push(...line(corners[i - 1], corners[i], n).slice(1));
  }
  return out;
};
const lineF = (id: number, coords: [number, number][], tags: Record<string, string>) => ({
  type: 'Feature',
  properties: { kind: '', osm_type: 'W', osm_id: id, tags },
  geometry: { type: 'LineString', coordinates: coords.map(([la, ln]) => [ln, la]) },
});

/**
 * Mock router: between two waypoints on the same network line it follows that line; otherwise it
 * uses the street grid (north/south first, then east/west), like the earlier tests.
 */
const osrmCalls = { n: 0 };
function stub(opts: { lines: [number, number][][]; greenways?: any[]; trails?: any[]; context?: any[]; unpaved?: any[]; network?: any[] }) {
  const onLine = (p: [number, number]) => {
    for (let li = 0; li < opts.lines.length; li++) {
      const L = opts.lines[li];
      let bi = 0;
      let bd = Infinity;
      for (let k = 0; k < L.length; k++) {
        const d = calculateDistanceMeters(p, L[k]);
        if (d < bd) {
          bd = d;
          bi = k;
        }
      }
      if (bd < 40) return { li, k: bi };
    }
    return null;
  };
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('postpass.geofabrik.de')) {
        const sql = decodeURIComponent(String(init?.body || '').replace(/^data=/, ''));
        const feats = sql.includes("'network' AS src")
          ? opts.network ?? []
          : sql.includes('trailhead')
          ? opts.trails ?? []
          : sql.includes('AS named')
          ? opts.greenways ?? []
          : sql.includes("'busy' AS kind")
          ? opts.context ?? []
          : sql.includes("'tracktype', tags->>'tracktype'")
          ? opts.unpaved ?? []
          : [];
        return new Response(JSON.stringify({ type: 'FeatureCollection', features: feats }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes('routing.openstreetmap.de')) {
        osrmCalls.n++;
        const wps = url.split('/driving/')[1].split('?')[0].split(';')
          .map((p) => p.split(',').map(Number)).map(([lng, lat]) => [lat, lng] as [number, number]);
        const geom: [number, number][] = [wps[0]];
        for (let i = 1; i < wps.length; i++) {
          const a = wps[i - 1];
          const b = wps[i];
          const la = onLine(a);
          const lb = onLine(b);
          if (la && lb && la.li === lb.li) {
            const L = opts.lines[la.li];
            const seg = la.k <= lb.k ? L.slice(la.k, lb.k + 1) : L.slice(lb.k, la.k + 1).reverse();
            geom.push(...seg, b);
          } else {
            const nA = Math.max(2, Math.round((Math.abs(b[0] - a[0]) * 111320) / 50));
            const nB = Math.max(2, Math.round((Math.abs(b[1] - a[1]) * kx) / 50));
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
      return new Response('down', { status: 503 });
    })
  );
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  resetAreaContextForTests();
  resetSurfaceIndexForTests();
  resetAuditBreakerForTests();
  resetThrottleForTests();
  resetGenerationVariantsForTests();
  setVariantSeedForTests(0);
  resetRoutingCachesForTests();
  resetPostpassForTests(); // a test with Postpass "down" must not leave the next one without data
});

const shareOn = (coords: [number, number][], lines: [number, number][][]) => {
  // check against a 10 m resampling of each line (route points can sit between its vertices)
  const dense = lines.map((L) => densify(L, 10));
  const near = (p: [number, number]) => dense.some((L) => L.some((q) => calculateDistanceMeters(p, q) < 25));
  let on = 0;
  for (let i = 1; i < coords.length; i++) {
    if (near(coords[i - 1]) && near(coords[i])) on += calculateTotalDistanceKm([coords[i - 1], coords[i]]);
  }
  return on / calculateTotalDistanceKm(coords);
};





import { wayCost } from '../streetNetwork';

// A town: residential grid every 250 m and tertiary streets every 1 km over 14 x 14 km, a busy
// primary road on y = 1000, a freeway ramp, and dirt tracks that offer road bikes shortcuts.
const SPAN = 7000;
const NET: any[] = [];
const RES: [number, number][][] = [];
const TER: [number, number][][] = [];
let nid = 1000;
for (let v = -SPAN; v <= SPAN; v += 250) {
  const isTer = v % 1000 === 0;
  const isPrimary = v === 1000;
  const tags = isPrimary ? { highway: 'primary', name: 'Busy Blvd' } : isTer ? { highway: 'tertiary' } : { highway: 'residential' };
  // only the inner 4 x 4 km has residential streets (keeps the test fast)
  if (!isTer && Math.abs(v) > 2000) continue;
  const lim = isTer ? SPAN : 2000;
  const ns = densify([pt(v, -lim), pt(v, lim)], 250);
  const ew = densify([pt(-lim, v), pt(lim, v)], 250);
  (isTer ? TER : RES).push(ns, ew);
  NET.push(lineF(nid++, ns, isTer ? { highway: 'tertiary' } : { highway: 'residential' }));
  NET.push(lineF(nid++, ew, tags));
}
const RAMP = densify([pt(1000, 1000), pt(1300, 1300)], 50);
NET.push(lineF(nid++, RAMP, { highway: 'motorway_link' }));
// dirt shortcuts through the middle of blocks (a road bike must never use them)
const DIRT: [number, number][][] = [];
for (let k = -6000; k <= 6000; k += 2000) {
  const d = densify([pt(k + 0, k + 0), pt(k + 1000, k + 1000)], 50);
  DIRT.push(d);
  NET.push(lineF(nid++, d, { highway: 'track', surface: 'gravel', name: 'Gravel Cut' }));
  const d2 = densify([pt(k, -k), pt(k + 1000, -k - 1000)], 50);
  DIRT.push(d2);
  NET.push(lineF(nid++, d2, { highway: 'path', name: '#21 Ponds Loop' }));
}
const ALL = [...RES, ...TER];
const PIN_XY = pt(0, 0);
const START = { lat: PIN_XY[0], lng: PIN_XY[1] };

describe('Street-network planner (update 25)', () => {
  it('road bike network never contains dirt, tracks, untagged trails, freeways or ramps', () => {
    expect(wayCost({ highway: 'track' }, 'road_bike')).toBeNull();
    expect(wayCost({ highway: 'path', name: '#21 Ponds Loop' }, 'road_bike')).toBeNull();
    expect(wayCost({ highway: 'residential', surface: 'gravel' }, 'road_bike')).toBeNull();
    expect(wayCost({ highway: 'motorway_link' }, 'road_bike')).toBeNull();
    expect(wayCost({ highway: 'path', bicycle: 'designated' }, 'road_bike')).not.toBeNull(); // paved greenbelt
    expect(wayCost({ highway: 'motorway_link' }, 'run')).toBeNull();
    expect(wayCost({ highway: 'primary' }, 'run')!).toBeGreaterThan(wayCost({ highway: 'residential' }, 'run')!);
  });

  it('a 20 mi road-bike loop: on paved streets only, right distance, at most one routing request', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'info').mockImplementation((...a: any[]) => { if (String(a[0]).includes('network planner')) (globalThis as any).__np = ((globalThis as any).__np ?? 0) + 1; });
    stub({ lines: [], network: NET, unpaved: DIRT.map((d, i) => lineF(9000 + i, d, { highway: 'track' })) });
    osrmCalls.n = 0;
    const r = await generateFullRoute({ startLocation: START, startingAddress: 'Pin', activity: 'road_bike', routeType: 'loop', targetDistanceKm: 32.19 });
    expect(shareOn(r.coordinates, DIRT)).toBeLessThan(0.01);
    expect(r.unpavedKm ?? 0).toBe(0);
    expect(Math.abs(calculateTotalDistanceKm(r.coordinates) - 32.19) / 32.19).toBeLessThan(0.06);
    expect(osrmCalls.n).toBeLessThanOrEqual(1);
  }, 120000);

  it('a 20 mi road-bike Out & Back: paved, right distance', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'info').mockImplementation((...a: any[]) => { if (String(a[0]).includes('network planner')) (globalThis as any).__np = ((globalThis as any).__np ?? 0) + 1; });
    stub({ lines: [], network: NET, unpaved: DIRT.map((d, i) => lineF(9000 + i, d, { highway: 'track' })) });
    const r = await generateFullRoute({ startLocation: START, startingAddress: 'Pin', activity: 'road_bike', routeType: 'out_and_back', targetDistanceKm: 32.19 });
    expect(shareOn(r.coordinates, DIRT)).toBeLessThan(0.01);
    expect(Math.abs(calculateTotalDistanceKm(r.coordinates) - 32.19) / 32.19).toBeLessThan(0.06);
  }, 120000);

  it('a 4 mi run loop: right distance, never on the ramp, mostly off the busy road', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'info').mockImplementation((...a: any[]) => { if (String(a[0]).includes('network planner')) (globalThis as any).__np = ((globalThis as any).__np ?? 0) + 1; });
    stub({ lines: [], network: NET });
    const r = await generateFullRoute({ startLocation: START, startingAddress: 'Pin', activity: 'run', routeType: 'loop', targetDistanceKm: 6.44 });
    expect(Math.abs(calculateTotalDistanceKm(r.coordinates) - 6.44) / 6.44).toBeLessThan(0.06);
    expect(shareOn(r.coordinates, [RAMP.slice(2, -2)])).toBe(0);
    expect(shareOn(r.coordinates, [densify([pt(-SPAN, 1000), pt(SPAN, 1000)], 50)])).toBeLessThan(0.15);
    expect(shareOn(r.coordinates, ALL)).toBeGreaterThan(0.97);
    expect((globalThis as any).__np).toBeGreaterThan(0); // planned on the network, not the fallback
  }, 120000);

  it('Regenerate: four clicks on the 4 mi run loop give at least three different loops, all the right distance', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'info').mockImplementation((...a: any[]) => { if (String(a[0]).includes('network planner')) (globalThis as any).__np = ((globalThis as any).__np ?? 0) + 1; });
    stub({ lines: [], network: NET });
    const args = { startLocation: START, startingAddress: 'Pin', activity: 'run' as const, routeType: 'loop' as const, targetDistanceKm: 6.44 };
    const routes: [number, number][][] = [];
    for (let i = 0; i < 4; i++) {
      const r = await generateFullRoute(args);
      expect(Math.abs(calculateTotalDistanceKm(r.coordinates) - 6.44) / 6.44).toBeLessThan(0.08);
      routes.push(r.coordinates);
    }
    const distinct: [number, number][][] = [];
    for (const r of routes) if (distinct.every((d) => !isRepeatRoute(r, d))) distinct.push(r);
    expect(distinct.length).toBeGreaterThanOrEqual(3);
  }, 200000);
});
