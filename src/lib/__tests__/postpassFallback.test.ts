import { afterEach, describe, expect, it, vi } from 'vitest';

// Overpass is DOWN for every test in this file
vi.mock('../net/throttle', async (orig) => {
  const actual: any = await orig();
  return { ...actual, queryOverpassJson: vi.fn(async () => null) };
});

import { buildUnpavedIndex, findUnpavedAlongRoute, resetSurfaceIndexForTests } from '../surfaceIndex';
import { buildPostpassTrailSql, buildPostpassUnpavedSql, postpassToOverpassElements } from '../net/postpass';
import {
  calculateTotalDistanceKm,
  generateFullRoute,
  generateRoadOutAndBackRoute,
  resetAuditBreakerForTests,
  resetGenerationVariantsForTests,
} from '../routingEngine';
import { createRoutingBudget, resetThrottleForTests } from '../net/throttle';

// Camel's Back / Hulls Gulch area, Boise (the screenshots)
const START = { lat: 43.604, lng: -116.1626 };
const pt = (x: number, y: number): [number, number] => [
  START.lat + y / 111320,
  START.lng + x / (111320 * Math.cos((START.lat * Math.PI) / 180)),
];
const line = (a: [number, number], b: [number, number], n: number): [number, number][] =>
  Array.from({ length: n }, (_, i) => [a[0] + ((b[0] - a[0]) * i) / (n - 1), a[1] + ((b[1] - a[1]) * i) / (n - 1)]);

// The dirt trail in the screenshot: from the trailhead at the pin, diagonally NW up the foothills
const DIRT = line(pt(0, 0), pt(-1400, 1500), 30);

const asFeature = (id: number, coords: [number, number][], tags: Record<string, string>) => ({
  type: 'Feature',
  properties: { osm_type: 'W', osm_id: id, tags },
  geometry: { type: 'LineString', coordinates: coords.map(([la, ln]) => [ln, la]) },
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  resetSurfaceIndexForTests();
  resetAuditBreakerForTests();
  resetThrottleForTests();
  resetGenerationVariantsForTests();
});

describe('Unpaved-path index (road bike, no Overpass needed)', () => {
  const index = buildUnpavedIndex(postpassToOverpassElements({ features: [asFeature(1, DIRT, { highway: 'path', surface: 'dirt', name: 'Gulch Trail' })] }), [43.5, -116.3, 43.7, -116.0]);

  it('flags a route that rides along the dirt trail', () => {
    const route = [pt(0, -300), ...DIRT.slice(0, 15)];
    const m = findUnpavedAlongRoute(index, route);
    expect(m.found).toBe(true);
    expect(m.names).toContain('Gulch Trail');
  });

  it('does not flag a road that only CROSSES the trail, or runs beside it 10 m away', () => {
    const crossing = line(pt(-900, 900), pt(-500, 1100), 20); // perpendicular-ish street
    expect(findUnpavedAlongRoute(index, line(pt(-800, 700), pt(-500, 1000), 2)).found).toBe(false);
    expect(findUnpavedAlongRoute(index, crossing).found).toBe(false);
    const beside = DIRT.map(([la, ln]) => [la, ln + 10 / (111320 * Math.cos((START.lat * Math.PI) / 180))] as [number, number]);
    expect(findUnpavedAlongRoute(index, beside).found).toBe(false);
  });

  it('only checks the used half of an Out & Back', () => {
    const route = [...line(pt(0, -2000), pt(0, 0), 40), ...DIRT];
    expect(findUnpavedAlongRoute(index, route, { withinKm: 1.5 }).found).toBe(false);
  });
});

describe('Postpass helpers', () => {
  it('turns GeoJSON (multi-part lines, string tags, trailheads) into Overpass-style elements', () => {
    const els = postpassToOverpassElements({
      features: [
        { properties: { osm_id: 5, tags: '{"highway":"path"}' }, geometry: { type: 'MultiLineString', coordinates: [[[1, 2], [3, 4]], [[5, 6], [7, 8]]] } },
        { properties: { osm_id: 9, tags: { highway: 'trailhead', name: 'TH' } }, geometry: { type: 'Point', coordinates: [-116, 43] } },
      ],
    });
    expect(els).toHaveLength(3);
    expect(els[0]).toMatchObject({ type: 'way', id: 5, tags: { highway: 'path' } });
    expect(els[0].geometry[0]).toEqual({ lat: 2, lon: 1 });
    expect(els[1].id).not.toBe(5);
    expect(els[2]).toMatchObject({ type: 'node', lat: 43, lon: -116 });
  });

  it('asks for trails nearest-first and excludes sidewalks; unpaved query includes untagged paths', () => {
    const trail = buildPostpassTrailSql(START, 3, 'hike');
    expect(trail).toContain('ORDER BY ST_Distance(t.geom');
    expect(trail).toContain("'sidewalk'");
    const unpaved = buildPostpassUnpavedSql(START, 5);
    expect(unpaved).toContain("tags->>'highway' IN ('path','track','bridleway')");
    expect(unpaved).toContain("'dirt'");
  });
});

// ---- End-to-end with Overpass down and Postpass answering ----
function stubServices(opts: { postpass: (body: string) => any; router: (wps: [number, number][], url: string) => [number, number][] }) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('postpass.geofabrik.de')) {
        const body = decodeURIComponent(String(init?.body || '').replace(/^data=/, ''));
        return new Response(JSON.stringify(opts.postpass(body)), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url.includes('routing.openstreetmap.de')) {
        const wps = url.split('/driving/')[1].split('?')[0].split(';')
          .map((p) => p.split(',').map(Number)).map(([lng, lat]) => [lat, lng] as [number, number]);
        const geom = opts.router(wps, url);
        return new Response(
          JSON.stringify({ code: 'Ok', routes: [{ geometry: { coordinates: geom.map(([la, ln]) => [ln, la]) }, legs: [{ annotation: { nodes: geom.map((_, i) => 100 + i) }, steps: [{ name: 'Some Name', mode: 'cycling', distance: 100, duration: 25, maneuver: { type: 'turn' } }] }] }] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response('no', { status: 404 });
    })
  );
}

/** Street-grid router; legs that head NW into the foothills take the dirt trail (like the bike router did). */
function streetsOrDirt(wps: [number, number][]): [number, number][] {
  const out: [number, number][] = [wps[0]];
  for (let i = 1; i < wps.length; i++) {
    const a = wps[i - 1];
    const b = wps[i];
    const intoFoothills = b[0] > START.lat + 0.004 && b[1] < START.lng - 0.003;
    if (intoFoothills) {
      out.push(...DIRT.slice(1), ...line(DIRT[DIRT.length - 1], b, 10).slice(1));
    } else {
      out.push(...line(a, [a[0], b[1]], 12).slice(1), ...line([a[0], b[1]], b, 12).slice(1));
    }
  }
  return out;
}

describe('Road bike at the screenshot pin (Overpass down, Postpass up)', () => {
  it('rejects loops that take the dirt trail and returns a verified street loop', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    stubServices({
      postpass: () => ({ type: 'FeatureCollection', features: [asFeature(1, DIRT, { highway: 'path', surface: 'dirt', name: 'Gulch Trail' })] }),
      router: streetsOrDirt,
    });
    const route = await generateFullRoute({
      startLocation: START,
      startingAddress: 'Camels Back',
      activity: 'road_bike',
      routeType: 'loop',
      targetDistanceKm: 12,
    });
    const idx = buildUnpavedIndex(postpassToOverpassElements({ features: [asFeature(1, DIRT, { highway: 'path' })] }), [43.5, -116.3, 43.7, -116.0]);
    expect(findUnpavedAlongRoute(idx, route.coordinates).found).toBe(false);
    expect(route.surfaceUnverified).toBeFalsy();
  }, 120000);
});

describe('Hike Out & Back starting at the trailhead (Overpass down, Postpass up)', () => {
  it('heads up the trail instead of back into the neighbourhood', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const TRAIL2 = line(DIRT[DIRT.length - 1], pt(-1400, 4000), 40);
    const trails = [
      asFeature(1, DIRT, { highway: 'path', surface: 'dirt', name: 'Gulch Trail' }),
      asFeature(2, TRAIL2, { highway: 'path', surface: 'dirt', name: 'Ridge Trail' }),
    ];
    const trailPts = [...DIRT, ...TRAIL2];
    stubServices({
      postpass: () => ({ type: 'FeatureCollection', features: trails }),
      // Foot router: follow the trail when the target is near it, otherwise streets (south/east)
      router: (wps) => {
        const out: [number, number][] = [wps[0]];
        for (let i = 1; i < wps.length; i++) {
          const b = wps[i];
          let best = 0;
          let bestD = Infinity;
          trailPts.forEach((p, k) => {
            const d = calculateTotalDistanceKm([p, b]);
            if (d < bestD) { bestD = d; best = k; }
          });
          if (bestD < 0.35) {
            let startK = 0; let sd = Infinity;
            trailPts.forEach((p, k) => { const d = calculateTotalDistanceKm([p, wps[i - 1]]); if (d < sd) { sd = d; startK = k; } });
            const seg = startK <= best ? trailPts.slice(startK, best + 1) : trailPts.slice(best, startK + 1).reverse();
            out.push(...seg, b);
          } else {
            out.push(...line(wps[i - 1], [wps[i - 1][0], b[1]], 10).slice(1), ...line([wps[i - 1][0], b[1]], b, 10).slice(1));
          }
        }
        return out;
      },
    });
    const res = await generateRoadOutAndBackRoute(START, 6, 'hike', createRoutingBudget(20), 0);
    const northMostM = (Math.max(...res.coordinates.map((c) => c[0])) - START.lat) * 111320;
    const southMostM = (START.lat - Math.min(...res.coordinates.map((c) => c[0]))) * 111320;
    expect(northMostM).toBeGreaterThan(1400); // well up the trail
    expect(southMostM).toBeLessThan(100); // never into the neighbourhood south of the pin
  }, 120000);
});
