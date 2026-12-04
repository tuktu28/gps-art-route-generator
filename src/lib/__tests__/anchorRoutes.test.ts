import { afterEach, describe, expect, it, vi } from 'vitest';

// Overpass down (as on the live site): everything comes from Postpass
vi.mock('../net/throttle', async (orig) => {
  const actual: any = await orig();
  return { ...actual, queryOverpassJson: vi.fn(async () => null) };
});

import { resetAreaContextForTests } from '../areaContext';
import { resetSurfaceIndexForTests } from '../surfaceIndex';
import {
  calculateDistanceMeters,
  calculateTotalDistanceKm,
  foldRetracedSpurs,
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
function stub(opts: { lines: [number, number][][]; greenways?: any[]; trails?: any[] }) {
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
        const feats = sql.includes('trailhead') ? opts.trails ?? [] : sql.includes('AS named') ? opts.greenways ?? [] : [];
        return new Response(JSON.stringify({ type: 'FeatureCollection', features: feats }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes('routing.openstreetmap.de')) {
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

describe('Petal fold', () => {
  it('folds a there-and-back stub off the main line', () => {
    const route = densify([pt(0, 0), pt(500, 0), pt(500, -300), pt(500, 0), pt(1000, 0)]);
    const out = foldRetracedSpurs(route);
    expect(calculateTotalDistanceKm(out)).toBeCloseTo(1.0, 1);
    expect(Math.min(...out.map((p) => xyOf(p)[1]))).toBeGreaterThan(-20);
  });
  it('folds a U-turn at a waypoint mid-street (overshoot then come back)', () => {
    const route = densify([pt(0, 0), pt(700, 0), pt(400, 0), pt(400, 800)]);
    const out = foldRetracedSpurs(route);
    expect(calculateTotalDistanceKm(out)).toBeCloseTo(1.2, 1);
  });
  it('keeps a lollipop loop, the route end, and very long stems', () => {
    const lollipop = densify([pt(0, 0), pt(300, 0), pt(300, 300), pt(600, 300), pt(600, 0), pt(300, 0), pt(300, -400)]);
    expect(calculateTotalDistanceKm(foldRetracedSpurs(lollipop))).toBeCloseTo(calculateTotalDistanceKm(lollipop), 2);
    const endsOnRetrace = densify([pt(0, 0), pt(800, 0), pt(600, 0)]);
    expect(calculateTotalDistanceKm(foldRetracedSpurs(endsOnRetrace))).toBeCloseTo(1.0, 2);
    const longStem = densify([pt(0, 0), pt(500, 0), pt(500, 2000), pt(500, 0), pt(1000, 0)]);
    expect(calculateTotalDistanceKm(foldRetracedSpurs(longStem))).toBeCloseTo(calculateTotalDistanceKm(longStem), 2);
  });
});

// Foothills: a trail network starting ~1.2 km NE of the pin (streets in between)
const TRAIL_MAIN = densify([pt(1000, 900), pt(1800, 1700), pt(2600, 2300), pt(3400, 2700), pt(4200, 3400)]);
const TRAIL_SPUR = densify([pt(2600, 2300), pt(2400, 3300), pt(2900, 4100)]);
const mtbTags = { highway: 'path', surface: 'dirt', bicycle: 'designated', 'mtb:scale': '1', name: 'Hulls Gulch Trail' };
const trailFeatures = [
  lineF(501, TRAIL_MAIN, mtbTags),
  lineF(502, TRAIL_SPUR, { ...mtbTags, name: 'Crestline Trail' }),
];

describe('Mountain bike Out & Back like the Point to Point at Pin (43.6157, -116.1819)', () => {
  it('6.2 mi Out & Back heads into the foothill trails and lands on distance', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    stub({ lines: [TRAIL_MAIN, TRAIL_SPUR], trails: trailFeatures });
    const route = await generateFullRoute({
      startLocation: PIN,
      startingAddress: 'Pin',
      activity: 'mountain_bike',
      routeType: 'out_and_back',
      targetDistanceKm: 6.2 * 1.60934,
      unit: 'mi',
    });
    expect(Math.abs(route.stats.distanceMi - 6.2)).toBeLessThanOrEqual(0.35);
    expect(shareOn(route.coordinates, [TRAIL_MAIN, TRAIL_SPUR])).toBeGreaterThan(0.5);
  }, 180000);

  it('6.2 mi loop also rides the trails', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    stub({ lines: [TRAIL_MAIN, TRAIL_SPUR], trails: trailFeatures });
    const route = await generateFullRoute({
      startLocation: PIN,
      startingAddress: 'Pin',
      activity: 'mountain_bike',
      routeType: 'loop',
      targetDistanceKm: 6.2 * 1.60934,
      unit: 'mi',
    });
    expect(Math.abs(route.stats.distanceMi - 6.2) / 6.2).toBeLessThanOrEqual(0.1);
    // a Y-shaped network can't hold a whole loop: some street riding is unavoidable (update 14: 0%)
    expect(shareOn(route.coordinates, [TRAIL_MAIN, TRAIL_SPUR])).toBeGreaterThan(0.2);
  }, 180000);
});

// Greenbelt E–W 1 km north of the pin, with short paved stubs dropping into the neighbourhoods
// (the kind of side path that made the run Out & Back "flower")
const GB = densify([pt(-15000, 1000), pt(15000, 1000)], 100);
const STUBS = Array.from({ length: 14 }, (_, k) => densify([pt(-3250 + k * 500, 1000), pt(-3250 + k * 500, 750)], 25));
const gbFeatures = [
  ...Array.from({ length: 30 }, (_, k) =>
    lineF(600 + k, GB.slice(k * 10, k * 10 + 11), { highway: 'cycleway', surface: 'asphalt', name: 'Boise River Greenbelt' })
  ),
  ...STUBS.map((s, k) => lineF(800 + k, s, { highway: 'cycleway', surface: 'asphalt' })),
];

describe('Run Out & Back along a greenbelt with side stubs', () => {
  it('no petals: the outbound half never doubles back on itself', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    stub({ lines: [GB, ...STUBS], greenways: gbFeatures });
    const route = await generateFullRoute({
      startLocation: PIN,
      startingAddress: 'Pin',
      activity: 'run',
      routeType: 'out_and_back',
      targetDistanceKm: 10,
    });
    const half = route.coordinates.slice(0, Math.floor(route.coordinates.length / 2));
    const folded = foldRetracedSpurs(half);
    expect(calculateTotalDistanceKm(folded)).toBeGreaterThan(calculateTotalDistanceKm(half) * 0.98);
    expect(shareOn(route.coordinates, [GB])).toBeGreaterThan(0.6);
  }, 180000);
});

describe('Road bike 26.2 mi loop next to a long paved greenbelt', () => {
  it('builds a full-length loop instead of failing short', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    stub({ lines: [GB], greenways: gbFeatures.slice(0, 30) });
    const route = await generateFullRoute({
      startLocation: PIN,
      startingAddress: 'Pin',
      activity: 'road_bike',
      routeType: 'loop',
      targetDistanceKm: 26.2 * 1.60934,
      unit: 'mi',
    });
    expect(Math.abs(route.stats.distanceMi - 26.2) / 26.2).toBeLessThanOrEqual(0.1);
    expect(shareOn(route.coordinates, [GB])).toBeGreaterThan(0.2);
  }, 240000);
});
