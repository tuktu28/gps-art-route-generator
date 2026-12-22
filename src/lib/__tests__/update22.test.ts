import { afterEach, describe, expect, it, vi } from 'vitest';

// Overpass down (as on the live site): everything comes from Postpass
vi.mock('../net/throttle', async (orig) => {
  const actual: any = await orig();
  return { ...actual, queryOverpassJson: vi.fn(async () => null) };
});

import { resetAreaContextForTests } from '../areaContext';
import { resetPostpassForTests } from '../net/postpass';
import { resetSurfaceIndexForTests } from '../surfaceIndex';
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



import { buildTrailGraph, nearestOnNetwork, insertNodeOnEdge, planTrailLoop, planTrailOutAndBack, seededRandom } from '../trailGraph';

// Trail grid: 3 x 3 blocks of 500 m (x 0..1500, y 0..1500), each trail one long line, so the
// crossings are shared vertices or (after simplification) need snapping
const GRID: [number, number][][] = [];
for (const x of [0, 500, 1000, 1500]) GRID.push(densify([pt(x, 0), pt(x, 1500)], 50));
for (const y of [0, 500, 1000, 1500]) GRID.push(densify([pt(0, y), pt(1500, y)], 50));
const trailFeats = (lines: [number, number][][], tags: Record<string, string>) => lines.map((l, i) => lineF(500 + i, l, tags));

describe('Trail-network planner (update 22)', () => {
  it('joins trails at crossings (shared or snapped) and builds a loop on the trails only', () => {
    // drop every other vertex on the east-west lines so some crossings have no shared vertex
    const lines = GRID.map((l, i) => ({ coords: i >= 4 ? l.filter((_, k) => k % 2 === 0 || k === l.length - 1) : l }));
    const g = buildTrailGraph(lines);
    const near = nearestOnNetwork(g, pt(0, 750))!;
    const s = insertNodeOnEdge(g, near.edge, near.seg, near.q);
    const plan = planTrailLoop(g, s, 4000, seededRandom(1))!;
    expect(plan).not.toBeNull();
    expect(Math.abs(plan.lengthM - 4000) / 4000).toBeLessThan(0.05);
    expect(shareOn(plan.coords, GRID)).toBeGreaterThan(0.98);
    expect(plan.retraceShare).toBeLessThan(0.2);
  });

  it('Out & Back on a single trail turns around exactly at halfway', () => {
    const T = densify([pt(0, 0), pt(6000, 0)], 50);
    const g = buildTrailGraph([{ coords: T }]);
    const near = nearestOnNetwork(g, pt(0, 0))!;
    const s = insertNodeOnEdge(g, near.edge, near.seg, near.q);
    const plan = planTrailOutAndBack(g, s, 8000, seededRandom(3))!;
    expect(Math.abs(calculateTotalDistanceKm(plan.coords) - 8)).toBeLessThan(0.05);
  });

  it('a hike loop from a pin on the trail stays on the trails (not the streets beside them)', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    stub({ lines: [], trails: trailFeats(GRID, { highway: 'path', surface: 'dirt' }) });
    const r = await generateFullRoute({ startLocation: { lat: pt(0, 750)[0], lng: pt(0, 750)[1] }, startingAddress: 'Pin', activity: 'hike', routeType: 'loop', targetDistanceKm: 4 });
    expect(shareOn(r.coordinates, GRID)).toBeGreaterThan(0.95);
    expect(Math.abs(calculateTotalDistanceKm(r.coordinates) - 4) / 4).toBeLessThan(0.1);
  }, 60000);

  it('an MTB Out & Back from a trailhead pin is built on the trail, with no street routing', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const T = densify([pt(0, 0), pt(6000, 0)], 50);
    stub({ lines: [], trails: trailFeats([T], { highway: 'path', 'mtb:scale': '1' }) });
    osrmCalls.n = 0;
    const r = await generateFullRoute({ startLocation: PIN, startingAddress: 'Pin', activity: 'mountain_bike', routeType: 'out_and_back', targetDistanceKm: 8 });
    expect(shareOn(r.coordinates, [T])).toBeGreaterThan(0.97);
    expect(osrmCalls.n).toBe(0);
  }, 60000);

  it('a pin 300 m off the trails gets a short street connection, then trails', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    stub({ lines: [], trails: trailFeats(GRID, { highway: 'path' }) });
    const p = pt(-300, 750);
    const r = await generateFullRoute({ startLocation: { lat: p[0], lng: p[1] }, startingAddress: 'Pin', activity: 'hike', routeType: 'loop', targetDistanceKm: 4.6 });
    expect(shareOn(r.coordinates, GRID)).toBeGreaterThan(0.8);
  }, 60000);
});

describe('Regenerate variety (update 22)', () => {
  it('each page load has its own order (seeded), the same seed repeats it', () => {
    setVariantSeedForTests(1);
    const a = [0, 1, 2, 3].map((v) => variantRandom(v, 5));
    setVariantSeedForTests(2);
    const b = [0, 1, 2, 3].map((v) => variantRandom(v, 5));
    setVariantSeedForTests(1);
    const c = [0, 1, 2, 3].map((v) => variantRandom(v, 5));
    expect(a).toEqual(c);
    expect(a).not.toEqual(b);
  });

  it('a loop that differs by one block still counts as a repeat; a different loop does not', () => {
    const A = densify([pt(0, 0), pt(1000, 0), pt(1000, 1000), pt(0, 1000), pt(0, 0)], 20);
    const A2 = densify([pt(0, 0), pt(1000, 0), pt(1000, 900), pt(900, 900), pt(900, 1000), pt(0, 1000), pt(0, 0)], 20);
    const B = densify([pt(0, 0), pt(-1000, 0), pt(-1000, -1000), pt(0, -1000), pt(0, 0)], 20);
    expect(isRepeatRoute(A, A2)).toBe(true);
    expect(isRepeatRoute(A, B)).toBe(false);
  });

  it('four Regenerate clicks on a hike loop give at least three different loops', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    stub({ lines: [], trails: trailFeats(GRID, { highway: 'path' }) });
    const args = { startLocation: { lat: pt(0, 750)[0], lng: pt(0, 750)[1] }, startingAddress: 'Pin', activity: 'hike' as const, routeType: 'loop' as const, targetDistanceKm: 4 };
    const routes: [number, number][][] = [];
    for (let i = 0; i < 4; i++) routes.push((await generateFullRoute(args)).coordinates);
    const distinct: [number, number][][] = [];
    for (const r of routes) if (distinct.every((d) => !isRepeatRoute(r, d))) distinct.push(r);
    expect(distinct.length).toBeGreaterThanOrEqual(3);
  }, 120000);

  it('four Regenerate clicks on a 20 mi road-bike Out & Back give at least three different routes', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    stub({ lines: [] });
    const args = { startLocation: PIN, startingAddress: 'Pin', activity: 'road_bike' as const, routeType: 'out_and_back' as const, targetDistanceKm: 32.19 };
    const routes: [number, number][][] = [];
    for (let i = 0; i < 4; i++) routes.push(densify((await generateFullRoute(args)).coordinates, 100));
    const distinct: [number, number][][] = [];
    for (const r of routes) if (distinct.every((d) => !isRepeatRoute(r, d))) distinct.push(r);
    expect(distinct.length).toBeGreaterThanOrEqual(3);
  }, 400000);
});
