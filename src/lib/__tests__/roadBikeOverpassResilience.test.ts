import { afterEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ overpass: null as null | ((q: string) => any) }));
vi.mock('../net/throttle', async (orig) => {
  const actual: any = await orig();
  return {
    ...actual,
    queryOverpassJson: vi.fn(async (q: string) => (mocks.overpass ? mocks.overpass(q) : null)),
  };
});

import { calculateTotalDistanceKm } from '../routingEngine';
import { createRoutingBudget } from '../net/throttle';
import { ensureUnpavedIndex, resetSurfaceIndexForTests } from '../surfaceIndex';
import { resetPostpassForTests } from '../net/postpass';
import { fetchRealRoadPath, generateRoadLoopRoute, resetAuditBreakerForTests } from '../routingEngine';

// Astoria-style route: streets at ~4 m/s, short unnamed sidewalk connectors and a bridge
// walkway at walking-a-bike speed (1.65 m/s) - all paved.
const O = { lat: 40.7772, lng: -73.905 };
const pt = (x: number, y: number): [number, number] => [
  O.lat + y / 111320,
  O.lng + x / (111320 * Math.cos((O.lat * Math.PI) / 180)),
];

function osrmResponse(steps: { name: string; mode?: string; distance: number; speed: number }[]) {
  const coords: [number, number][] = [pt(0, 0)];
  const dist: number[] = [];
  const dur: number[] = [];
  const nodes: number[] = [1];
  let x = 0;
  for (const st of steps) {
    const n = Math.max(1, Math.round(st.distance / 20));
    for (let i = 0; i < n; i++) {
      x += st.distance / n;
      coords.push(pt(x, (i % 2) * 3));
      dist.push(st.distance / n);
      dur.push(st.distance / n / st.speed);
      nodes.push(nodes.length + 1);
    }
  }
  return {
    code: 'Ok',
    routes: [
      {
        geometry: { coordinates: coords.map(([la, ln]) => [ln, la]) },
        legs: [
          {
            annotation: { nodes, distance: dist, duration: dur },
            steps: steps.map((st) => ({
              name: st.name,
              mode: st.mode || 'cycling',
              distance: st.distance,
              duration: st.distance / st.speed,
              maneuver: { type: 'turn' },
            })),
          },
        ],
      },
    ],
  };
}

function stubOsrm(body: any) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } }))
  );
}

const astoria = osrmResponse([
  { name: '', distance: 40, speed: 1.65 }, // sidewalk to the street
  { name: '31st Street', distance: 900, speed: 4.0 },
  { name: '', distance: 110, speed: 1.65 }, // plaza connector
  { name: 'Robert F. Kennedy Bridge', mode: 'pushing bike', distance: 700, speed: 1.65 }, // bridge walkway
  { name: 'Astoria Boulevard', distance: 800, speed: 3.7 },
]);

afterEach(() => {
  vi.unstubAllGlobals();
  mocks.overpass = null;
  resetAuditBreakerForTests();
  resetSurfaceIndexForTests();
  resetPostpassForTests();
});

describe('Road bike when the map-data (Overpass) servers are down', () => {
  it('accepts a paved city route with sidewalk connectors and a bridge walkway', async () => {
    stubOsrm(astoria);
    mocks.overpass = () => null; // all mirrors unreachable
    const res = await fetchRealRoadPath([pt(0, 0), pt(2500, 0)], 'road_bike', {});
    expect(res).not.toBeNull();
    expect(res!.audit?.auditFailed).toBe(true);
    expect(res!.hasUnpavedTrail).toBe(false);
  });

  it('still rejects when a step name says dirt/gravel', async () => {
    stubOsrm(osrmResponse([
      { name: '31st Street', distance: 900, speed: 4.0 },
      { name: 'Old Gravel Road', distance: 600, speed: 2.9 },
    ]));
    const res = await fetchRealRoadPath([pt(0, 0), pt(1500, 0)], 'road_bike', {});
    expect(res!.hasUnpavedTrail).toBe(true);
  });

  it('ranks a long unnamed crawl down as "possible dirt" only while surfaces are unchecked (no reject)', async () => {
    const body = osrmResponse([
      { name: '31st Street', distance: 900, speed: 4.0 },
      { name: '', distance: 400, speed: 1.7 },
    ]);
    stubOsrm(body);
    const down = await fetchRealRoadPath([pt(0, 0), pt(1300, 0)], 'road_bike', {});
    expect(down!.hasUnpavedTrail).toBe(false);
    expect(down!.suspectUnpaved).toBe(true);

    // Postpass dirt index loaded for the area and it has no dirt here: surfaces count as checked,
    // so the slow stretch is not "possible dirt" (planning never waits on Overpass any more)
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL) =>
        String(input).includes('postpass')
          ? new Response(JSON.stringify({ type: 'FeatureCollection', features: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } })
          : new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } })
      )
    );
    await ensureUnpavedIndex(O, 3);
    const checked = await fetchRealRoadPath([pt(0, 0), pt(1300, 0)], 'road_bike', {});
    expect(checked!.surfaceVerified).toBe(true);
    expect(checked!.hasUnpavedTrail).toBe(false);
    expect(checked!.suspectUnpaved).toBe(false);
  });
});

describe('Road bike loop at the Astoria pin (40.7772, -73.9050) with Overpass down', () => {
  it('generates a loop instead of "No fully paved route could be found"', async () => {
    mocks.overpass = () => null;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL) => {
        const url = String(input);
        if (!url.includes('routing.openstreetmap.de')) return new Response('no', { status: 404 });
        const wps = url
          .split('/driving/')[1]
          .split('?')[0]
          .split(';')
          .map((p) => p.split(',').map(Number))
          .map(([lng, lat]) => [lat, lng] as [number, number]);
        // Route along the waypoints with a corner per leg (like a street grid)
        const pts: [number, number][] = [wps[0]];
        for (let i = 1; i < wps.length; i++) {
          pts.push([wps[i - 1][0], wps[i][1]], wps[i]);
        }
        const dense: [number, number][] = [pts[0]];
        for (let i = 1; i < pts.length; i++) {
          for (let k = 1; k <= 10; k++) {
            dense.push([
              pts[i - 1][0] + ((pts[i][0] - pts[i - 1][0]) * k) / 10,
              pts[i - 1][1] + ((pts[i][1] - pts[i - 1][1]) * k) / 10,
            ]);
          }
        }
        const segD: number[] = [];
        for (let i = 1; i < dense.length; i++) segD.push(calculateTotalDistanceKm([dense[i - 1], dense[i]]) * 1000);
        const total = segD.reduce((a, b) => a + b, 0);
        // First 40 m: sidewalk (slow); a 500 m bridge walkway (pushing) in the middle; streets elsewhere
        const bridgeFrom = total * 0.45;
        const bridgeTo = bridgeFrom + 500;
        let acc = 0;
        const segT = segD.map((d) => {
          const mid = acc + d / 2;
          acc += d;
          const slow = mid < 40 || (mid > bridgeFrom && mid < bridgeTo);
          return d / (slow ? 1.65 : 4.0);
        });
        const steps = [
          { name: '', mode: 'cycling', distance: 40, duration: 40 / 1.65, maneuver: { type: 'depart' } },
          { name: '31st Street', mode: 'cycling', distance: bridgeFrom - 40, duration: (bridgeFrom - 40) / 4, maneuver: { type: 'turn' } },
          { name: 'Robert F. Kennedy Bridge', mode: 'pushing bike', distance: 500, duration: 500 / 1.65, maneuver: { type: 'turn' } },
          { name: 'Astoria Boulevard', mode: 'cycling', distance: total - bridgeTo, duration: (total - bridgeTo) / 4, maneuver: { type: 'turn' } },
        ];
        return new Response(
          JSON.stringify({
            code: 'Ok',
            routes: [
              {
                geometry: { coordinates: dense.map(([la, ln]) => [ln, la]) },
                legs: [{ annotation: { nodes: dense.map((_, i) => 7000 + i), distance: segD, duration: segT }, steps }],
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      })
    );
    const res = await generateRoadLoopRoute({ lat: 40.7772, lng: -73.905 }, 16, 'road_bike', createRoutingBudget(20), 0);
    expect(calculateTotalDistanceKm(res.coordinates)).toBeGreaterThan(8); // a real loop, no error
  }, 60000);
});
