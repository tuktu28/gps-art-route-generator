import { afterEach, describe, expect, it, vi } from 'vitest';

// Overpass down (as on the live site): everything comes from Postpass
vi.mock('../net/throttle', async (orig) => {
  const actual: any = await orig();
  return { ...actual, queryOverpassJson: vi.fn(async () => null) };
});

import { buildAreaContext, majorRoadMetres, resetAreaContextForTests } from '../areaContext';
import { postpassToOverpassElements, resetPostpassForTests } from '../net/postpass';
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

// ---------------------------------------------------------------------------
// Live report (update 15): run Out & Back went far from the greenbelt along a 4-lane road; road
// bike loops failed "closest was 5.4 mi" while Point to Point worked.
// ---------------------------------------------------------------------------

describe('Run Out & Back: greenbelt, not the bike-path sidewalk of a 4-lane road', () => {
  // 4-lane arterial running north–south right past the pin, with a paved side path along it
  const ARTERIAL = densify([pt(150, -12000), pt(150, 12000)], 100);
  // side paths on BOTH sides of the road (common on arterials): twice the "greenway" density
  const SIDEPATH = densify([pt(170, -12000), pt(170, 12000)], 100);
  const SIDEPATH_W = densify([pt(130, -12000), pt(130, 12000)], 100);
  const GREENBELT = densify([pt(-15000, 1500), pt(15000, 1500)], 100);
  const greenways = [
    ...Array.from({ length: 24 }, (_, k) =>
      lineF(1100 + k, SIDEPATH.slice(k * 10, k * 10 + 11), { highway: 'cycleway', surface: 'asphalt' })
    ),
    ...Array.from({ length: 24 }, (_, k) =>
      lineF(1150 + k, SIDEPATH_W.slice(k * 10, k * 10 + 11), { highway: 'cycleway', surface: 'asphalt' })
    ),
    ...Array.from({ length: 30 }, (_, k) =>
      lineF(1200 + k, GREENBELT.slice(k * 10, k * 10 + 11), { highway: 'cycleway', surface: 'asphalt', name: 'Boise River Greenbelt' })
    ),
  ];
  const busy = (id: number, coords: [number, number][]) => ({
    type: 'Feature',
    properties: { kind: 'busy', osm_type: 'W', osm_id: id, tags: { highway: 'primary', lanes: '4', name: 'Broadway Ave' } },
    geometry: { type: 'LineString', coordinates: coords.map(([la, ln]) => [ln, la]) },
  });
  const context = [busy(1, ARTERIAL)];

  it('rides the greenbelt and stays off the 4-lane road', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    stub({ lines: [SIDEPATH, SIDEPATH_W, GREENBELT], greenways, context });
    const route = await generateFullRoute({
      startLocation: PIN,
      startingAddress: 'Pin',
      activity: 'run',
      routeType: 'out_and_back',
      targetDistanceKm: 16,
    });
    expect(shareOn(route.coordinates, [GREENBELT])).toBeGreaterThan(0.6);
    const ctx = buildAreaContext(postpassToOverpassElements({ features: context }), [43.3, -116.6, 43.9, -115.7]);
    expect(majorRoadMetres(ctx, route.coordinates)).toBeLessThan(800);
  }, 240000);
});

describe('Road bike 20 mi loop when only two-point requests offer a paved alternative', () => {
  it('builds the loop leg by leg (like Point to Point) instead of failing short', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    // Every multi-stop request comes back over a dirt "Canal Road" (as a long loop request often
    // does); two-point requests also offer a clean alternative, which Point to Point takes.
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL) => {
        const url = String(input);
        if (!url.includes('routing.openstreetmap.de')) return new Response('down', { status: 503 });
        const wps = url.split('/driving/')[1].split('?')[0].split(';')
          .map((p) => p.split(',').map(Number)).map(([lng, lat]) => [lat, lng] as [number, number]);
        const geom = (bend: number): [number, number][] => {
          const g: [number, number][] = [wps[0]];
          for (let i = 1; i < wps.length; i++) {
            const a = wps[i - 1];
            const b = wps[i];
            const mid: [number, number] = [(a[0] + b[0]) / 2 + bend, (a[1] + b[1]) / 2];
            const n = Math.max(3, Math.round(calculateDistanceMeters(a, b) / 100));
            g.push(...line(a, mid, n).slice(1), ...line(mid, b, n).slice(1));
          }
          return g;
        };
        const dirt = { name: 'Canal Road', mode: 'cycling', distance: 900, duration: 400, maneuver: { type: 'turn', location: [wps[0][1], wps[0][0]] } };
        const paved = { name: 'Main St', mode: 'cycling', distance: 900, duration: 160, maneuver: { type: 'turn', location: [wps[0][1], wps[0][0]] } };
        const mk = (g: [number, number][], step: any) => ({
          geometry: { coordinates: g.map(([la, ln]) => [ln, la]) },
          legs: [{ annotation: { nodes: g.map((_, k) => 4000 + k) }, steps: [step] }],
        });
        const routes = [mk(geom(0), dirt)];
        if (wps.length === 2 && url.includes('alternatives=true')) routes.push(mk(geom(0.002), paved));
        return new Response(JSON.stringify({ code: 'Ok', routes }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      })
    );
    const route = await generateFullRoute({
      startLocation: PIN,
      startingAddress: 'Pin',
      activity: 'road_bike',
      routeType: 'loop',
      targetDistanceKm: 20 * 1.60934,
      unit: 'mi',
    });
    expect(Math.abs(route.stats.distanceMi - 20) / 20).toBeLessThanOrEqual(0.1);
  }, 240000);
});

// ---------------------------------------------------------------------------
// Update 16 report: long run Out & Back went south into a new development instead of the
// greenbelt 1 km north; road bike 30 mi loop missed the distance (33.3 / 23.4 mi).
// ---------------------------------------------------------------------------
describe('Run 13.1 mi Out & Back: the named greenbelt beats a denser web of park paths', () => {
  // greenbelt 1 km north (E–W); a dense grid of unnamed park / subdivision paths 3–7 km south
  const GBN = densify([pt(-16000, 1000), pt(16000, 1000)], 100);
  const WEB: [number, number][][] = [];
  for (let k = 0; k < 9; k++) {
    WEB.push(densify([pt(-2000, -3000 - k * 500), pt(2000, -3000 - k * 500)], 100));
    WEB.push(densify([pt(-2000 + k * 500, -3000), pt(-2000 + k * 500, -7000)], 100));
  }
  const greenways = [
    ...Array.from({ length: 32 }, (_, k) =>
      lineF(1300 + k, GBN.slice(k * 10, k * 10 + 11), { highway: 'cycleway', surface: 'asphalt', name: 'Boise River Greenbelt' })
    ),
    ...WEB.map((w, k) => lineF(1400 + k, w, { highway: 'cycleway', surface: 'asphalt' })),
  ];
  it('heads for the greenbelt', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    stub({ lines: [GBN, ...WEB], greenways });
    const route = await generateFullRoute({
      startLocation: PIN,
      startingAddress: 'Pin',
      activity: 'run',
      routeType: 'out_and_back',
      targetDistanceKm: 13.1 * 1.60934,
      unit: 'mi',
    });
    expect(shareOn(route.coordinates, [GBN])).toBeGreaterThan(0.6);
    expect(Math.min(...route.coordinates.map((p) => xyOf(p)[1]))).toBeGreaterThan(-1500); // never down south
  }, 240000);
});

describe('Road bike 30 mi loop where longer legs wind more (distance not proportional)', () => {
  it('lands inside the distance window', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL) => {
        const url = String(input);
        if (!url.includes('routing.openstreetmap.de')) return new Response('down', { status: 503 });
        const wps = url.split('/driving/')[1].split('?')[0].split(';')
          .map((p) => p.split(',').map(Number)).map(([lng, lat]) => [lat, lng] as [number, number]);
        const g: [number, number][] = [wps[0]];
        for (let i = 1; i < wps.length; i++) {
          const a = wps[i - 1];
          const b = wps[i];
          const km = calculateDistanceMeters(a, b) / 1000;
          // zig-zag whose detour grows with leg length: route factor 1.1 at 1 km → ~1.7 at 12 km
          const n = Math.max(4, Math.round(km * 4));
          const amp = (0.05 + 0.025 * km) / 111.32;
          const dx = b[1] - a[1];
          const dy = b[0] - a[0];
          const len = Math.hypot(dx, dy) || 1;
          for (let k = 1; k <= n; k++) {
            const t = k / n;
            const off = k === n ? 0 : (k % 2 === 0 ? 1 : -1) * amp;
            g.push([a[0] + dy * t + (dx / len) * off, a[1] + dx * t - (dy / len) * off]);
          }
        }
        const step = { name: 'Main St', mode: 'cycling', distance: 900, duration: 160, maneuver: { type: 'turn', location: [wps[0][1], wps[0][0]] } };
        return new Response(
          JSON.stringify({ code: 'Ok', routes: [{ geometry: { coordinates: g.map(([la, ln]) => [ln, la]) }, legs: [{ annotation: { nodes: g.map((_, k) => 6000 + k) }, steps: [step] }] }] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      })
    );
    const route = await generateFullRoute({
      startLocation: PIN,
      startingAddress: 'Pin',
      activity: 'road_bike',
      routeType: 'loop',
      targetDistanceKm: 30 * 1.60934,
      unit: 'mi',
    });
    expect(Math.abs(route.stats.distanceMi - 30) / 30).toBeLessThanOrEqual(0.05);
  }, 300000);
});
