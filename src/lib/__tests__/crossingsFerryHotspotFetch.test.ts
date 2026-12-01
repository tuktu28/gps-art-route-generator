import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ overpass: null as null | ((q: string) => any) }));
vi.mock('../net/throttle', async (orig) => {
  const actual: any = await orig();
  return {
    ...actual,
    queryOverpassJson: vi.fn(async (q: string) => (mocks.overpass ? mocks.overpass(q) : null)),
  };
});

import { evaluateRouteWayTags, isBusyRoadForCrossing, OsmWayInfo } from '../roadPolicy';
import {
  buildRouteCandidate,
  insertViasIntoWaypoints,
  isCandidateGoodEnough,
  isFerryStep,
  pickBestRouteCandidate,
  fetchRealRoadPath,
  pickProtectedCrossingVias,
  RealRoadPathResult,
} from '../routingEngine';
import { fetchHotspotCandidates } from '../hotspotService';
import { SafeCrossing } from '../../types/route';

// ---------------------------------------------------------------------------
// A small street grid (metres -> lat/lng). Busy "Main St" (primary) runs east–west at y=0.
// Quiet "Elm St" (residential) runs north–south at x=0 and crosses Main St at node 3.
// ---------------------------------------------------------------------------
const O = { lat: 40.0, lng: -105.0 };
const pt = (x: number, y: number): [number, number] => [
  O.lat + y / 111320,
  O.lng + x / (111320 * Math.cos((O.lat * Math.PI) / 180)),
];
const coords = new Map<number, [number, number]>([
  [1, pt(0, -200)],
  [2, pt(0, -100)],
  [3, pt(0, 0)], // Elm × Main
  [4, pt(0, 100)],
  [5, pt(0, 200)],
  [10, pt(-300, 0)],
  [11, pt(-150, 0)],
  [12, pt(150, 0)],
  [13, pt(300, 0)],
  [14, pt(30, 0)], // 30 m east on Main
  [20, pt(30, -100)], // side street south, offset 30 m
  [21, pt(30, 100)], // side street north, offset 30 m
]);
const main: OsmWayInfo = { id: 100, tags: { highway: 'primary', name: 'Main St' }, nodes: [10, 11, 3, 14, 12, 13] };
const elm: OsmWayInfo = { id: 200, tags: { highway: 'residential', name: 'Elm St' }, nodes: [1, 2, 3, 4, 5] };
const sideS: OsmWayInfo = { id: 300, tags: { highway: 'residential', name: 'Oak S' }, nodes: [20, 14] };
const sideN: OsmWayInfo = { id: 400, tags: { highway: 'residential', name: 'Oak N' }, nodes: [14, 21] };
const quiet: OsmWayInfo = { id: 500, tags: { highway: 'residential', name: 'Pine St' }, nodes: [10, 11, 3, 14, 12, 13] };

function index(ways: OsmWayInfo[]) {
  const byId = new Map<number, OsmWayInfo>();
  const byNode = new Map<number, OsmWayInfo[]>();
  for (const w of ways) {
    byId.set(w.id, w);
    for (const n of w.nodes) byNode.set(n, [...(byNode.get(n) || []), w]);
  }
  return { byId, byNode };
}

function audit(route: number[], ways: OsmWayInfo[], nodeTags?: Map<number, Record<string, string>>) {
  const { byId, byNode } = index(ways);
  return evaluateRouteWayTags(route, byId, byNode, coords, 'run', [], nodeTags);
}

describe('Busy-road crossings (runs crossing streets with no signal / stop sign)', () => {
  it('flags a straight crossing of a primary road with no signal as uncontrolled', () => {
    const res = audit([1, 2, 3, 4, 5], [main, elm]);
    const c = res.crossings.filter((x) => x.roadName === 'Main St');
    expect(c).toHaveLength(1);
    expect(c[0].type).toBe('uncontrolled');
  });

  it('counts it as protected when the intersection node has a traffic signal or all-way stop', () => {
    const sig = audit([1, 2, 3, 4, 5], [main, elm], new Map([[3, { highway: 'traffic_signals' }]]));
    expect(sig.crossings[0].type).toBe('traffic_signals');
    const stop = audit([1, 2, 3, 4, 5], [main, elm], new Map([[3, { highway: 'stop', stop: 'all' }]]));
    expect(stop.crossings[0].type).toBe('stop');
    // A two-way stop (only the side street stops) does NOT protect someone crossing Main St
    const twoWay = audit([1, 2, 3, 4, 5], [main, elm], new Map([[3, { highway: 'stop' }]]));
    expect(twoWay.crossings[0].type).toBe('uncontrolled');
  });

  it('ignores crossings of ordinary residential streets', () => {
    expect(audit([1, 2, 3, 4, 5], [quiet, elm]).crossings).toHaveLength(0);
  });

  it('does not call it a crossing when the route turns onto the busy road and runs along it', () => {
    const res = audit([1, 2, 3, 14, 12, 13], [main, elm]);
    expect(res.crossings.filter((x) => x.type === 'uncontrolled')).toHaveLength(0);
  });

  it('catches an offset "jog" across the road, but not a jog that stays on the same side', () => {
    const across = audit([1, 2, 3, 14, 21], [main, elm, sideN]); // south → 30 m on Main → north
    expect(across.crossings.filter((x) => x.type === 'uncontrolled')).toHaveLength(1);
    const sameSide = audit([1, 2, 3, 14, 20], [main, elm, sideS]); // south → 30 m on Main → south
    expect(sameSide.crossings.filter((x) => x.type === 'uncontrolled')).toHaveLength(0);
  });

  it('busy = tertiary and up, or fast / 4-lane streets', () => {
    expect(isBusyRoadForCrossing({ highway: 'tertiary' })).toBe(true);
    expect(isBusyRoadForCrossing({ highway: 'residential' })).toBe(false);
    expect(isBusyRoadForCrossing({ highway: 'residential', maxspeed: '40 mph' })).toBe(true);
    expect(isBusyRoadForCrossing({ highway: 'unclassified', lanes: '4' })).toBe(true);
    expect(isBusyRoadForCrossing({ highway: 'footway' })).toBe(false);
  });
});

describe('Run route choice and re-routing through signals', () => {
  const line = (n: number): [number, number][] => Array.from({ length: n }, (_, i) => pt(i * 50, -300));
  const res = (crossings: SafeCrossing[]): RealRoadPathResult => ({
    coordinates: line(40),
    distanceKm: 2,
    safeCrossings: crossings,
    hasProhibitedRamps: false,
    hasAirportProximity: false,
    hasHighSpeedRoad: false,
    hasUnpavedTrail: false,
    routeNodeIds: [],
    audit: {
      hasProhibitedRamps: false,
      hasHighSpeedRoad: false,
      hasUnpavedTrail: false,
      crossings,
      terrainFocus: '',
      surfaceType: '',
      auditedWayCount: 10,
    },
  });
  const bad: SafeCrossing = { lat: pt(500, -300)[0], lng: pt(500, -300)[1], type: 'uncontrolled', roadName: 'Main St' };

  it('prefers a loop with no unprotected crossing even if it is a bit less exact on distance', () => {
    const withCrossing = buildRouteCandidate(line(40), res([bad]), 'run', 1.95);
    const clean = buildRouteCandidate(line(40), res([]), 'run', 2.1);
    expect(withCrossing.unprotectedCrossings).toBe(1);
    expect(pickBestRouteCandidate([withCrossing, clean], 'run', 2, 0.08)).toBe(clean);
    expect(isCandidateGoodEnough(withCrossing, 'run', 1.95, 0.08)).toBe(false);
  });

  it('picks the nearest signal within 350 m and inserts it in route order', () => {
    const signal = { lat: pt(520, -150)[0], lng: pt(520, -150)[1], type: 'traffic_signals' as const };
    const far = { lat: pt(520, 600)[0], lng: pt(520, 600)[1], type: 'traffic_signals' as const };
    const route = line(40); // 0 → 1950 m east
    const vias = pickProtectedCrossingVias(route, [bad], [signal, far]);
    expect(vias).toHaveLength(1);
    expect(vias[0].point[0]).toBeCloseTo(signal.lat, 6);
    const wps = insertViasIntoWaypoints([route[0], route[20], route[39]], route, vias);
    expect(wps).toHaveLength(4);
    expect(wps[1][0]).toBeCloseTo(signal.lat, 6); // between start and the 1 km waypoint
  });
});

describe('Ferries', () => {
  it('rejects a routed path that rides a ferry across the river (no bridge)', async () => {
    const geom = [pt(0, 0), pt(0, 300), pt(400, 300), pt(400, 600)].map(([la, ln]) => [ln, la]);
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        new Response(
          JSON.stringify({
            code: 'Ok',
            routes: [
              {
                geometry: { coordinates: geom },
                legs: [
                  {
                    annotation: { nodes: [1, 2, 3, 4] },
                    steps: [
                      { mode: 'walking', distance: 300, name: 'River Rd', maneuver: { type: 'depart' } },
                      { mode: 'ferry', distance: 400, name: 'Astoria Ferry', maneuver: { type: 'notification' } },
                      { mode: 'walking', distance: 300, name: 'Shore Rd', maneuver: { type: 'turn' } },
                    ],
                  },
                ],
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      )
    );
    const res = await fetchRealRoadPath([pt(0, 0), pt(400, 600)], 'run', { skipOverpassAudit: true });
    expect(res).not.toBeNull();
    expect(res!.hasProhibitedRamps).toBe(true); // every generator drops these candidates
    vi.unstubAllGlobals();
  });

  it('detects ferry steps (mode or intersection class)', () => {
    expect(isFerryStep({ mode: 'ferry' })).toBe(true);
    expect(isFerryStep({ mode: 'walking', intersections: [{ classes: ['ferry'] }] })).toBe(true);
    expect(isFerryStep({ mode: 'walking', intersections: [{ classes: ['tunnel'] }] })).toBe(false);
  });
});

describe('Hotspot lookup resilience (Photon)', () => {
  beforeEach(() => {
    mocks.overpass = null;
  });

  it('returns null when Photon is unreachable (Retry chip), and does not cache the failure', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.stubGlobal('fetch', vi.fn(async () => new Response('down', { status: 502 })));
    expect(await fetchHotspotCandidates({ lat: 51.1, lng: 0.2 })).toBeNull();

    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) =>
        new Response(
          JSON.stringify({
            features: String(url).includes('q=park')
              ? [{ geometry: { coordinates: [0.2, 51.095] }, properties: { osm_type: 'W', osm_id: 1, osm_key: 'leisure', osm_value: 'park', name: 'Big Park', extent: [0.19, 51.1, 0.21, 51.09] } }]
              : [],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      )
    );
    const found = await fetchHotspotCandidates({ lat: 51.1, lng: 0.2 });
    expect(found?.map((h) => h.name)).toEqual(['Big Park']);
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  }, 30000);
});
