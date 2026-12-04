import { afterEach, describe, expect, it, vi } from 'vitest';

// Overpass is DOWN for every test in this file (as on the live site)
vi.mock('../net/throttle', async (orig) => {
  const actual: any = await orig();
  return { ...actual, queryOverpassJson: vi.fn(async () => null) };
});

import {
  buildAreaContext,
  busyRoadMetres,
  detectCrossingsGeometric,
  parkingLotMetres,
  resetAreaContextForTests,
} from '../areaContext';
import { isTrueTrafficSignal } from '../roadPolicy';
import { postpassToOverpassElements } from '../net/postpass';
import { resetSurfaceIndexForTests } from '../surfaceIndex';
import {
  calculateTotalDistanceKm,
  generateFullRoute,
  resetAuditBreakerForTests,
  resetGenerationVariantsForTests,
} from '../routingEngine';
import { resetThrottleForTests } from '../net/throttle';

const PIN = { lat: 43.5833, lng: -116.1882 }; // the pin from the report
const kx = 111320 * Math.cos((PIN.lat * Math.PI) / 180);
const pt = (x: number, y: number): [number, number] => [PIN.lat + y / 111320, PIN.lng + x / kx];
const line = (a: [number, number], b: [number, number], n: number): [number, number][] =>
  Array.from({ length: n }, (_, i) => [a[0] + ((b[0] - a[0]) * i) / (n - 1), a[1] + ((b[1] - a[1]) * i) / (n - 1)]);
const BBOX: [number, number, number, number] = [43.4, -116.5, 43.8, -115.9];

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

// A 4-lane arterial running east–west 600 m north of the pin
const ARTERIAL = line(pt(-4000, 600), pt(4000, 600), 50);
const arterial = lineF(1, 'busy', ARTERIAL, { highway: 'secondary', name: 'Broadway Ave', lanes: '4', bridge: null });

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  resetAreaContextForTests();
  resetSurfaceIndexForTests();
  resetAuditBreakerForTests();
  resetThrottleForTests();
  resetGenerationVariantsForTests();
});

describe('Crossings found on Postpass street data (Overpass down)', () => {
  const across = line(pt(0, 0), pt(0, 1200), 25);

  it('a straight crossing of a 4-lane road with no signal is unprotected', () => {
    const c = detectCrossingsGeometric(ctxOf([arterial]), across);
    expect(c).toHaveLength(1);
    expect(c[0].type).toBe('uncontrolled');
    expect(c[0].roadName).toBe('Broadway Ave');
  });

  it('a real signal protects it; a school-zone flasher / emergency signal does not', () => {
    const real = detectCrossingsGeometric(ctxOf([arterial, pointF(9, 'signal', pt(5, 600), { highway: 'traffic_signals' })]), across);
    expect(real[0].type).toBe('traffic_signals');
    const flasher = detectCrossingsGeometric(
      ctxOf([arterial, pointF(9, 'signal', pt(5, 600), { highway: 'traffic_signals', traffic_signals: 'blinker' })]),
      across
    );
    expect(flasher[0].type).toBe('uncontrolled');
    expect(isTrueTrafficSignal({ highway: 'traffic_signals', traffic_signals: 'emergency' })).toBe(false);
    expect(isTrueTrafficSignal({ crossing: 'traffic_signals' })).toBe(true);
  });

  it('is not a crossing when the road is on a bridge, or the route uses a pedestrian bridge', () => {
    const roadBridge = lineF(2, 'busy', ARTERIAL, { highway: 'secondary', lanes: '4', bridge: 'yes' });
    expect(detectCrossingsGeometric(ctxOf([roadBridge]), across)).toHaveLength(0);
    const footbridge = lineF(3, 'grade', line(pt(0, 560), pt(0, 640), 5), { highway: 'footway', bridge: 'yes' });
    expect(detectCrossingsGeometric(ctxOf([arterial, footbridge]), across)).toHaveLength(0);
  });

  it('a divided road (two carriageways) is one crossing, and running along the road is not a crossing', () => {
    const south = lineF(4, 'busy', line(pt(-4000, 585), pt(4000, 585), 50), { highway: 'secondary', lanes: '2', name: 'Broadway Ave' });
    expect(detectCrossingsGeometric(ctxOf([arterial, south]), across)).toHaveLength(1);
    const along = line(pt(-1000, 600), pt(1000, 600), 30);
    expect(detectCrossingsGeometric(ctxOf([arterial]), along)).toHaveLength(0);
    expect(busyRoadMetres(ctxOf([arterial]), along)).toBeGreaterThan(1800);
  });

  it('measures parking-lot aisles and drive-throughs on the route', () => {
    const aisle = lineF(5, 'service', line(pt(0, 100), pt(0, 250), 8), { highway: 'service', service: 'parking_aisle' });
    expect(parkingLotMetres(ctxOf([aisle]), across)).toBeGreaterThan(120);
    expect(parkingLotMetres(ctxOf([aisle]), line(pt(500, 0), pt(500, 1000), 20))).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// End-to-end at the reported pin: greenbelt ~2.4 km north, 4-lane road in between
// ---------------------------------------------------------------------------
const GREENBELT = line(pt(-5000, 2400), pt(5000, 2400), 120); // Boise River Greenbelt (E–W)
function stub(features: { greenways: any[]; context: any[] }) {
  const gbPts = GREENBELT;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('postpass.geofabrik.de')) {
        const sql = decodeURIComponent(String(init?.body || '').replace(/^data=/, ''));
        const feats = sql.includes("'busy' AS kind") ? features.context : sql.includes('AS named') ? features.greenways : [];
        return new Response(JSON.stringify({ type: 'FeatureCollection', features: feats }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url.includes('routing.openstreetmap.de')) {
        const wps = url.split('/driving/')[1].split('?')[0].split(';')
          .map((p) => p.split(',').map(Number)).map(([lng, lat]) => [lat, lng] as [number, number]);
        const onGb = (p: [number, number]) => Math.abs((p[0] - PIN.lat) * 111320 - 2400) < 60;
        const geom: [number, number][] = [wps[0]];
        for (let i = 1; i < wps.length; i++) {
          const a = wps[i - 1];
          const b = wps[i];
          if (onGb(a) && onGb(b)) {
            // along the greenbelt
            const ia = gbPts.reduce((bi, p, k) => (Math.abs(p[1] - a[1]) < Math.abs(gbPts[bi][1] - a[1]) ? k : bi), 0);
            const ib = gbPts.reduce((bi, p, k) => (Math.abs(p[1] - b[1]) < Math.abs(gbPts[bi][1] - b[1]) ? k : bi), 0);
            const seg = ia <= ib ? gbPts.slice(ia, ib + 1) : gbPts.slice(ib, ia + 1).reverse();
            geom.push(...seg, b);
          } else {
            // street grid: north/south first, then east/west
            geom.push(...line(a, [b[0], a[1]], 12).slice(1), ...line([b[0], a[1]], b, 12).slice(1));
          }
        }
        return new Response(
          JSON.stringify({ code: 'Ok', routes: [{ geometry: { coordinates: geom.map(([la, ln]) => [ln, la]) }, legs: [{ annotation: { nodes: geom.map((_, k) => 300 + k) }, steps: [] }] }] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response('no', { status: 404 });
    })
  );
}

const greenbeltFeatures = Array.from({ length: 10 }, (_, k) =>
  lineF(700 + k, '', GREENBELT.slice(k * 12, k * 12 + 13), { highway: 'cycleway', surface: 'asphalt', name: 'Boise River Greenbelt' })
);
// lots of short park paths right next to the pin (these used to win the "nearest greenway" pick)
const parkPaths = Array.from({ length: 30 }, (_, k) =>
  lineF(900 + k, '', line(pt(-300 + k * 20, -200), pt(-300 + k * 20, -150), 3), { highway: 'cycleway', surface: 'asphalt' })
);

describe('Run at Pin (43.5833, -116.1882): heads for the greenbelt 2.4 km away', () => {
  it('a 10 km run loop spends a real share of its distance on the greenbelt, crossing only at lights', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    // Signals every 1.6 km along the arterial (as on Broadway): a greenbelt loop can cross at lights
    const signals = [-3200, -1600, 0, 1600, 3200].map((x, k) => pointF(50 + k, 'signal', pt(x, 600), { highway: 'traffic_signals' }));
    stub({ greenways: [...parkPaths, ...greenbeltFeatures], context: [arterial, ...signals] });
    const route = await generateFullRoute({
      startLocation: PIN,
      startingAddress: 'Pin',
      activity: 'run',
      routeType: 'loop',
      targetDistanceKm: 10,
    });
    // ...and only crosses the 4-lane road at a light
    expect(detectCrossingsGeometric(ctxOf([arterial, ...signals]), route.coordinates).filter((c) => c.type === 'uncontrolled')).toHaveLength(0);
    const onGreenbelt = route.coordinates.filter((c) => Math.abs((c[0] - PIN.lat) * 111320 - 2400) < 30);
    // distance along the greenbelt (consecutive points both on it)
    let gbM = 0;
    for (let i = 1; i < route.coordinates.length; i++) {
      const a = route.coordinates[i - 1];
      const b = route.coordinates[i];
      if (onGreenbelt.includes(a) && onGreenbelt.includes(b)) gbM += calculateTotalDistanceKm([a, b]) * 1000;
    }
    expect(gbM).toBeGreaterThan(1500);
  }, 120000);
});

describe('Run loop next to a 4-lane road with only a school flasher and one real signal', () => {
  it('never crosses it unprotected', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const context = [
      arterial,
      pointF(51, 'signal', pt(0, 600), { highway: 'traffic_signals', traffic_signals: 'blinker' }), // school flasher
      pointF(52, 'signal', pt(900, 600), { highway: 'traffic_signals' }), // real signal 900 m east
    ];
    stub({ greenways: [], context });
    const route = await generateFullRoute({
      startLocation: PIN,
      startingAddress: 'Pin',
      activity: 'run',
      routeType: 'loop',
      targetDistanceKm: 5,
    });
    const crossings = detectCrossingsGeometric(ctxOf(context), route.coordinates);
    expect(crossings.filter((c) => c.type === 'uncontrolled')).toHaveLength(0);
  }, 120000);
});

describe('Run Out & Back at the reported pin', () => {
  it('heads to the greenbelt and crosses the 4-lane road only at the signal', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const context = [
      arterial,
      pointF(53, 'signal', pt(800, 600), { highway: 'traffic_signals' }), // only real signal: 800 m east
    ];
    stub({ greenways: [...parkPaths, ...greenbeltFeatures], context });
    const route = await generateFullRoute({
      startLocation: PIN,
      startingAddress: 'Pin',
      activity: 'run',
      routeType: 'out_and_back',
      targetDistanceKm: 9,
    });
    const north = Math.max(...route.coordinates.map((c) => (c[0] - PIN.lat) * 111320));
    expect(north).toBeGreaterThan(2350); // reached the greenbelt
    const crossings = detectCrossingsGeometric(ctxOf(context), route.coordinates);
    expect(crossings.filter((c) => c.type === 'uncontrolled')).toHaveLength(0);
  }, 120000);
});
