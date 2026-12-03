import { afterEach, describe, expect, it, vi } from 'vitest';

// Overpass is DOWN (as on the live site): everything comes from Postpass
vi.mock('../net/throttle', async (orig) => {
  const actual: any = await orig();
  return { ...actual, queryOverpassJson: vi.fn(async () => null) };
});

import {
  buildAreaContext,
  detectCrossingsGeometric,
  highwayRoadMetres,
  majorRoadMetres,
  resetAreaContextForTests,
} from '../areaContext';
import { isBusyRoadForCrossing, isHighwayClassRoad, isMajorRoadForRunning } from '../roadPolicy';
import { postpassToOverpassElements } from '../net/postpass';
import { resetSurfaceIndexForTests } from '../surfaceIndex';
import {
  calculateTotalDistanceKm,
  generateFullRoute,
  parseCorridorElements,
  pickBestRouteCandidate,
  resetAuditBreakerForTests,
  resetGenerationVariantsForTests,
  resetRoutingCachesForTests,
  RouteCandidate,
} from '../routingEngine';
import { resetThrottleForTests } from '../net/throttle';

const PIN = { lat: 43.5776, lng: -116.1513 }; // the 20 mi Out & Back pin from the report
const kx = 111320 * Math.cos((PIN.lat * Math.PI) / 180);
const pt = (x: number, y: number): [number, number] => [PIN.lat + y / 111320, PIN.lng + x / kx];
const line = (a: [number, number], b: [number, number], n: number): [number, number][] =>
  Array.from({ length: n }, (_, i) => [a[0] + ((b[0] - a[0]) * i) / (n - 1), a[1] + ((b[1] - a[1]) * i) / (n - 1)]);
const BBOX: [number, number, number, number] = [43.3, -116.6, 43.9, -115.7];
const lineF = (id: number, kind: string, coords: [number, number][], tags: Record<string, string | null>) => ({
  type: 'Feature',
  properties: { kind, osm_type: 'W', osm_id: id, tags },
  geometry: { type: 'LineString', coordinates: coords.map(([la, ln]) => [ln, la]) },
});
const pointF = (id: number, kind: string, p: [number, number], tags: Record<string, string | null>) => ({
  type: 'Feature',
  properties: { kind, osm_type: 'N', osm_id: id, tags },
  geometry: { type: 'Point', coordinates: [p[1], p[0]] },
});
const ctxOf = (features: any[]) => buildAreaContext(postpassToOverpassElements({ features }), BBOX);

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

describe('Road classes runs must not run along', () => {
  it('freeway ramps and 4+ lane roads are flagged; ramps count as busy crossings', () => {
    expect(isHighwayClassRoad({ highway: 'motorway_link' })).toBe(true);
    expect(isHighwayClassRoad({ highway: 'trunk' })).toBe(true);
    expect(isHighwayClassRoad({ highway: 'secondary', lanes: '4' })).toBe(false);
    expect(isMajorRoadForRunning({ highway: 'secondary', lanes: '4' })).toBe(true);
    expect(isMajorRoadForRunning({ highway: 'primary' })).toBe(true);
    expect(isMajorRoadForRunning({ highway: 'secondary', lanes: '2' })).toBe(false);
    expect(isBusyRoadForCrossing({ highway: 'motorway_link' })).toBe(true);
  });

  it('measures metres along a ramp and along a 4-lane road, not across them', () => {
    const ramp = lineF(1, 'busy', line(pt(0, 0), pt(0, 800), 20), { highway: 'motorway_link' });
    const fourLane = lineF(2, 'busy', line(pt(500, 0), pt(500, 800), 20), { highway: 'secondary', lanes: '4' });
    const ctx = ctxOf([ramp, fourLane]);
    const alongRamp = line(pt(8, 0), pt(8, 800), 30);
    expect(highwayRoadMetres(ctx, alongRamp)).toBeGreaterThan(700);
    const alongFour = line(pt(510, 0), pt(510, 800), 30);
    expect(majorRoadMetres(ctx, alongFour)).toBeGreaterThan(700);
    expect(highwayRoadMetres(ctx, alongFour)).toBe(0);
    const across = line(pt(-300, 400), pt(800, 400), 40);
    expect(majorRoadMetres(ctx, across)).toBe(0);
    // crossing the ramp at grade is a crossing (uncontrolled here)
    expect(detectCrossingsGeometric(ctx, across).filter((c) => c.type === 'uncontrolled').length).toBeGreaterThan(0);
  });

  it('a motorway itself is never reported as an at-grade crossing (you go over / under it)', () => {
    const fwy = lineF(3, 'busy', line(pt(-2000, 300), pt(2000, 300), 40), { highway: 'motorway', lanes: '4' });
    const across = line(pt(0, 0), pt(0, 600), 20);
    expect(detectCrossingsGeometric(ctxOf([fwy]), across)).toHaveLength(0);
  });
});

describe('Run greenway pieces mapped without a name', () => {
  it('a paved path with bicycle=designated is a greenway for runs (as for road bikes)', () => {
    const els = postpassToOverpassElements({
      features: [
        lineF(10, '', line(pt(0, 1000), pt(1500, 1000), 10), { highway: 'path', bicycle: 'designated', surface: 'asphalt' }),
        lineF(11, '', line(pt(0, 1200), pt(1500, 1200), 10), { highway: 'footway', surface: 'concrete' }),
      ],
    });
    const nodes = parseCorridorElements(els, PIN, 5, 'run');
    expect(nodes.find((n) => n.wayId === 10)?.type).toBe('greenway');
    expect(nodes.find((n) => n.wayId === 11)?.type).not.toBe('greenway');
  });
});

describe('Run candidate pick: greenbelt adherence', () => {
  const base: RouteCandidate = {
    coords: [],
    safeCrossings: [],
    routeNodeIds: [],
    diffKm: 0.1,
    safe: true,
    knownUnpaved: false,
    trailShare: 0,
    unprotectedCrossings: 0,
    suspectUnpaved: false,
    parkingM: 0,
    busyRoadShare: 0,
    greenShare: 0,
    softUnpavedM: 0,
    majorRoadShare: 0,
    highwayM: 0,
  };
  it('a clean greenbelt route beats a clean sidewalk route even with a short arterial approach', () => {
    const street = { ...base };
    const green = { ...base, greenShare: 0.55, busyRoadShare: 0.12, majorRoadShare: 0.12 };
    expect(pickBestRouteCandidate([street, green], 'run', 32, 0.03)).toBe(green);
  });
  it('but not when it runs along a freeway ramp, or crosses more busy roads unprotected', () => {
    const street = { ...base };
    const rampGreen = { ...base, greenShare: 0.6, highwayM: 400 };
    expect(pickBestRouteCandidate([street, rampGreen], 'run', 32, 0.03)).toBe(street);
    const riskyGreen = { ...base, greenShare: 0.6, unprotectedCrossings: 2 };
    expect(pickBestRouteCandidate([street, riskyGreen], 'run', 32, 0.03)).toBe(street);
  });
  it('a route along a 4-lane road loses to a quiet one', () => {
    const quiet = { ...base };
    const arterial = { ...base, busyRoadShare: 0.25, majorRoadShare: 0.25 };
    expect(pickBestRouteCandidate([arterial, quiet], 'run', 10, 0.03)).toBe(quiet);
  });
});

// ---------------------------------------------------------------------------
// End-to-end: 20 mi run Out & Back. The greenbelt runs E–W 1.2 km north of the pin, part
// named, part mapped as unnamed paved paths (bicycle=designated). A freeway with an on-ramp lies
// south of the pin. The run must ride the greenbelt (as road bike does) and never use the ramp.
// ---------------------------------------------------------------------------
const GB_Y = 1200;
const GREENBELT = line(pt(-16000, GB_Y), pt(16000, GB_Y), 321); // 100 m spacing
const onGb = (p: [number, number]) => Math.abs((p[0] - PIN.lat) * 111320 - GB_Y) < 40;

function stub(features: { greenways: any[]; context: any[] }) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('postpass.geofabrik.de')) {
        const sql = decodeURIComponent(String(init?.body || '').replace(/^data=/, ''));
        const feats = sql.includes("'busy' AS kind") ? features.context : sql.includes('AS named') ? features.greenways : [];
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
          if (onGb(a) && onGb(b)) {
            const near = (q: [number, number]) =>
              GREENBELT.reduce((bi, p, k) => (Math.abs(p[1] - q[1]) < Math.abs(GREENBELT[bi][1] - q[1]) ? k : bi), 0);
            const ia = near(a);
            const ib = near(b);
            const seg = ia <= ib ? GREENBELT.slice(ia, ib + 1) : GREENBELT.slice(ib, ia + 1).reverse();
            geom.push(...seg, b);
          } else {
            // street grid: north/south first, then east/west (sidewalks)
            const nA = Math.max(2, Math.round(Math.abs(b[0] - a[0]) * 111320 / 100));
            const nB = Math.max(2, Math.round(Math.abs(b[1] - a[1]) * kx / 100));
            geom.push(...line(a, [b[0], a[1]], nA).slice(1), ...line([b[0], a[1]], b, nB).slice(1));
          }
        }
        return new Response(
          JSON.stringify({
            code: 'Ok',
            routes: [{ geometry: { coordinates: geom.map(([la, ln]) => [ln, la]) }, legs: [{ annotation: { nodes: geom.map((_, k) => 5000 + k) }, steps: [] }] }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response('no', { status: 404 });
    })
  );
}

// 32 pieces of 1 km: even ones named, odd ones unnamed paved bike paths
const greenbeltFeatures = Array.from({ length: 32 }, (_, k) =>
  lineF(
    7000 + k,
    '',
    GREENBELT.slice(k * 10, k * 10 + 11),
    k % 2 === 0
      ? { highway: 'cycleway', surface: 'asphalt', name: k % 4 === 0 ? 'Boise River Greenbelt' : 'Boise Greenbelt' }
      : { highway: 'path', bicycle: 'designated', surface: 'asphalt' }
  )
);
// sidewalk-side neighbourhood paths close to the pin (the "regular sidewalks" option)
const neighbourhoodPaths = Array.from({ length: 20 }, (_, k) =>
  lineF(9000 + k, '', line(pt(-2000 + k * 200, -400), pt(-2000 + k * 200, -300), 3), { highway: 'footway', surface: 'concrete' })
);
const freeway = lineF(1, 'busy', line(pt(-16000, -1500), pt(16000, -1500), 200), { highway: 'motorway', lanes: '4' });
const onRamp = lineF(2, 'busy', line(pt(0, -1500), pt(0, -700), 20), { highway: 'motorway_link' });

describe('20 mi run Out & Back at Pin (43.5776, -116.1513)', () => {
  it('rides the greenbelt like the road bike route and never runs along the freeway ramp', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    stub({ greenways: [...neighbourhoodPaths, ...greenbeltFeatures], context: [freeway, onRamp] });
    const route = await generateFullRoute({
      startLocation: PIN,
      startingAddress: 'Pin',
      activity: 'run',
      routeType: 'out_and_back',
      targetDistanceKm: 32.19,
    });
    let gbM = 0;
    for (let i = 1; i < route.coordinates.length; i++) {
      const a = route.coordinates[i - 1];
      const b = route.coordinates[i];
      if (onGb(a) && onGb(b)) gbM += calculateTotalDistanceKm([a, b]) * 1000;
    }
    const totalM = calculateTotalDistanceKm(route.coordinates) * 1000;
    expect(gbM / totalM).toBeGreaterThan(0.6);
    expect(highwayRoadMetres(ctxOf([freeway, onRamp]), route.coordinates)).toBe(0);
  }, 180000);
});

// Same pin, but the greenbelt crosses 2-lane collector roads at grade (marked trail
// crosswalks, no signal) and the quiet sidewalk streets east/west of the pin cross nothing.
// Update 11 scored each trail crossing as a full unprotected street crossing, so the sidewalk
// route won and the run "went around the greenbelt".
// Collectors at x = ±3 km and ±6 km: the greenbelt crosses two of them in either direction
const collectors = [3000, 6000, -3000, -6000].map((x, k) =>
  lineF(3 + k, 'busy', line(pt(x, 600), pt(x, 3000), 30), { highway: 'tertiary', name: `Collector ${k}` })
);
const trailXings = [3000, 6000, -3000, -6000].map((x, k) =>
  pointF(60 + k, 'signal', pt(x, GB_Y), { highway: 'crossing', crossing: 'marked' })
);

describe('20 mi run Out & Back: greenbelt with its own trail crossings', () => {
  it('still rides the greenbelt instead of quiet sidewalks', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    stub({
      greenways: [...neighbourhoodPaths, ...greenbeltFeatures],
      context: [freeway, onRamp, ...collectors, ...trailXings],
    });
    const route = await generateFullRoute({
      startLocation: PIN,
      startingAddress: 'Pin',
      activity: 'run',
      routeType: 'out_and_back',
      targetDistanceKm: 32.19,
    });
    let gbM = 0;
    for (let i = 1; i < route.coordinates.length; i++) {
      const a = route.coordinates[i - 1];
      const b = route.coordinates[i];
      if (onGb(a) && onGb(b)) gbM += calculateTotalDistanceKm([a, b]) * 1000;
    }
    expect(gbM / (calculateTotalDistanceKm(route.coordinates) * 1000)).toBeGreaterThan(0.6);
  }, 180000);
});
