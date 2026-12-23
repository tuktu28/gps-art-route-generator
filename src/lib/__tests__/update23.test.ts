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
function stub(opts: { lines: [number, number][][]; greenways?: any[]; trails?: any[]; context?: any[]; unpaved?: any[] }) {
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




describe('Road bike: a route that passes planning is not refused at the end (update 23)', () => {
  it('a 20 mi Out & Back avoids a dirt track far out on one direction and returns a paved route', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    // dirt track 7–10 km north of the pin, right on the street the mock router uses going north
    const DIRT = densify([pt(0, 7000), pt(0, 10000)], 50);
    stub({ lines: [], unpaved: [lineF(77, DIRT, { highway: 'track', surface: 'gravel', name: 'Gravel Rd' })] });
    const args = { startLocation: PIN, startingAddress: 'Pin', activity: 'road_bike' as const, routeType: 'out_and_back' as const, targetDistanceKm: 32.19 };
    for (let i = 0; i < 4; i++) {
      const r = await generateFullRoute(args);
      const idx = getUnpavedIndexFor(r.coordinates);
      expect(idx).not.toBeNull();
      expect(findUnpavedAlongRoute(idx!, r.coordinates).found).toBe(false);
    }
  }, 400000);

  it('the index used for planning is the one the final check uses', async () => {
    const DIRT = densify([pt(0, 7000), pt(0, 10000)], 50);
    stub({ lines: [], unpaved: [lineF(77, DIRT, { highway: 'track', surface: 'gravel' })] });
    await ensureUnpavedIndex(PIN, 12);
    const north = densify([pt(0, 0), pt(0, 12000), pt(0, 0)], 50);
    expect(findUnpavedAlongRoute(getUnpavedIndexFor(north)!, north).found).toBe(true);
  });
});

describe('Regenerate never trades a fitting route for an error (update 23)', () => {
  it('six clicks on a 4 mi run loop all return a route of the right distance', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    stub({ lines: [] });
    const args = { startLocation: PIN, startingAddress: 'Pin', activity: 'run' as const, routeType: 'loop' as const, targetDistanceKm: 6.44 };
    for (let i = 0; i < 6; i++) {
      const r = await generateFullRoute(args);
      expect(Math.abs(calculateTotalDistanceKm(r.coordinates) - 6.44) / 6.44).toBeLessThan(0.1);
    }
  }, 600000);
});

describe('Road bike: a short dirt connector is allowed and labelled (update 24/25)', () => {
  it('when every way out has a short dirt connector, a 20 mi Out & Back is still built and labelled', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'info').mockImplementation(() => {});
    // dirt on every way out of the pin (north, south, east, west)
    const N = densify([pt(0, 300), pt(0, 450)], 50);
    const S = densify([pt(0, -300), pt(0, -450)], 50);
    const E = densify([pt(300, 0), pt(450, 0)], 50);
    const W = densify([pt(-300, 0), pt(-450, 0)], 50);
    stub({ lines: [], unpaved: [N, S, E, W].map((l, i) => lineF(81 + i, l, { highway: 'track' })) });
    const r = await generateFullRoute({ startLocation: PIN, startingAddress: 'Pin', activity: 'road_bike', routeType: 'out_and_back', targetDistanceKm: 32.19 });
    expect(r.coordinates.length).toBeGreaterThan(1);
    expect(r.unpavedKm).toBeGreaterThan(0);
  }, 300000);
});
