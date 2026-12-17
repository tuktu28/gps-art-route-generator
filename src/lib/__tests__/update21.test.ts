import { afterEach, describe, expect, it, vi } from 'vitest';

// Overpass down (as on the live site): everything comes from Postpass
vi.mock('../net/throttle', async (orig) => {
  const actual: any = await orig();
  return { ...actual, queryOverpassJson: vi.fn(async () => null) };
});

import { buildAreaContext, industrialShare, resetAreaContextForTests } from '../areaContext';
import { postpassToOverpassElements, resetPostpassForTests } from '../net/postpass';
import { resetSurfaceIndexForTests } from '../surfaceIndex';
import {
  calculateDistanceMeters,
  calculateTotalDistanceKm,
  generateFullRoute,
  resetAuditBreakerForTests,
  resetGenerationVariantsForTests,
  resetRoutingCachesForTests,
} from '../routingEngine';
import { resetThrottleForTests } from '../net/throttle';

const PIN = { lat: 43.6157, lng: -116.1819 }; // the MTB pin from the report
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
function stub(opts: { lines: [number, number][][]; greenways?: any[]; trails?: any[]; context?: any[] }) {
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
        const feats = sql.includes('trailhead')
          ? opts.trails ?? []
          : sql.includes('AS named')
          ? opts.greenways ?? []
          : sql.includes("'busy' AS kind")
          ? opts.context ?? []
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


const BBOX: [number, number, number, number] = [43.3, -116.6, 43.9, -115.7];
const polyF = (id: number, ring: [number, number][], tags: Record<string, string>) => ({
  type: 'Feature',
  properties: { kind: 'industrial', osm_type: 'W', osm_id: id, tags },
  geometry: { type: 'Polygon', coordinates: [[...ring, ring[0]].map(([la, ln]) => [ln, la])] },
});

describe('Industrial land, quarries, construction sites (update 21)', () => {
  // a gravel yard / quarry block east of the pin, x 1–4 km, y −1.5…1.5 km
  const QUARRY = polyF(1, [pt(1000, -1500), pt(4000, -1500), pt(4000, 1500), pt(1000, 1500)], { landuse: 'quarry' });
  const ctx = () => buildAreaContext(postpassToOverpassElements({ features: [QUARRY] }), BBOX);

  it('measures how much of a route runs through or right beside it', () => {
    expect(industrialShare(ctx(), densify([pt(1500, 0), pt(3500, 0)]))).toBeGreaterThan(0.95); // inside
    expect(industrialShare(ctx(), densify([pt(980, -1000), pt(980, 1000)]))).toBeGreaterThan(0.95); // road along its edge
    expect(industrialShare(ctx(), densify([pt(-3000, 0), pt(-500, 0)]))).toBe(0); // away
  });

  it('a run Out & Back takes the greenbelt the other way instead of the one past the quarry', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    // greenbelt both ways from the pin; the east half runs right past the quarry and is denser
    const EAST = densify([pt(0, 0), pt(9000, 0)], 100);
    const EAST2 = densify([pt(0, 60), pt(9000, 60)], 100);
    const WEST = densify([pt(0, 0), pt(-9000, 0)], 100);
    const gw = (id: number, l: [number, number][]) =>
      Array.from({ length: Math.floor(l.length / 10) }, (_, k) =>
        lineF(id + k, l.slice(k * 10, k * 10 + 11), { highway: 'cycleway', surface: 'asphalt', name: 'Boise River Greenbelt' })
      );
    stub({ lines: [EAST, EAST2, WEST], greenways: [...gw(100, EAST), ...gw(200, EAST2), ...gw(300, WEST)], context: [QUARRY] });
    const route = await generateFullRoute({
      startLocation: PIN,
      startingAddress: 'Pin',
      activity: 'run',
      routeType: 'out_and_back',
      targetDistanceKm: 10,
    });
    expect(industrialShare(ctx(), route.coordinates)).toBeLessThan(0.1);
  }, 120000);
});

describe('Regenerate and speed (update 21)', () => {
  it('a 10 mi run loop: four clicks give at least three different loops', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    stub({ lines: [] });
    const args = { startLocation: PIN, startingAddress: 'Pin', activity: 'run' as const, routeType: 'loop' as const, targetDistanceKm: 16.09 };
    const routes: [number, number][][] = [];
    for (let i = 0; i < 4; i++) routes.push(densify((await generateFullRoute(args)).coordinates, 100));
    const differs = (a: [number, number][], b: [number, number][]) => {
      // max distance from any point of a to route b (coarse)
      let worst = 0;
      for (let i = 0; i < a.length; i += 5) {
        let best = Infinity;
        for (let k = 0; k < b.length; k += 2) best = Math.min(best, calculateDistanceMeters(a[i], b[k]));
        worst = Math.max(worst, best);
      }
      return worst > 400;
    };
    const distinct: [number, number][][] = [];
    for (const r of routes) if (distinct.every((d) => differs(r, d))) distinct.push(r);
    expect(distinct.length).toBeGreaterThanOrEqual(3);
  }, 400000);

  it('a 10 mi run loop needs at most ~40 routing requests and finishes inside the time limit', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    stub({ lines: [] });
    osrmCalls.n = 0;
    const t0 = Date.now();
    await generateFullRoute({ startLocation: PIN, startingAddress: 'Pin', activity: 'run', routeType: 'loop', targetDistanceKm: 16.09 });
    expect(osrmCalls.n).toBeLessThanOrEqual(42);
    expect(Date.now() - t0).toBeLessThan(50000);
  }, 120000);
});
