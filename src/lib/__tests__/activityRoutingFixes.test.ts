import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// ---------------------------------------------------------------------------
// Mock the network layer: no live OSRM / Overpass / Open-Meteo calls in tests.
// ---------------------------------------------------------------------------
const mocks = vi.hoisted(() => ({
  fetchHandler: null as null | ((url: string) => Promise<Response>),
  overpassHandler: null as null | ((query: string) => any),
  overpassQueries: [] as string[],
}));

vi.mock('../net/throttle', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../net/throttle')>();
  return {
    ...actual,
    throttledFetch: vi.fn(async (url: string) => {
      if (!mocks.fetchHandler) throw new Error('no fetch handler');
      return mocks.fetchHandler(url);
    }),
    queryOverpassJson: vi.fn(async (query: string) => {
      mocks.overpassQueries.push(query);
      return mocks.overpassHandler ? mocks.overpassHandler(query) : null;
    }),
  };
});

import {
  buildRouteCandidate,
  buildTrailLoopWaypoints,
  buildTrailOutAndBackWaypoints,
  buildTrailSegments,
  estimateTrailShareFromSegments,
  findSlowUnpavedStretches,
  resetRoutingCachesForTests,
  nearestTrailPoint,
  generateRoadLoopRoute,
  rankTrailBearings,
  withClauseBbox,
  calculateDistanceMeters,
  calculateTotalDistanceKm,
  CorridorNode,
  discoverCorridorAndCrossingContext,
  generateRoadOutAndBackRoute,
  nearestCorridorPoint,
  pickBestRouteCandidate,
  RealRoadPathResult,
  trimNodeIdsToDistance,
} from '../routingEngine';
import { evaluateRouteWayTags, isWayAllowedForActivity, OsmWayInfo } from '../roadPolicy';
import { fetchRealElevationProfile } from '../elevationService';
import { generateGpxString } from '../gpxExporter';
import {
  createRoutingBudget,
  getOrderedOverpassMirrors,
  OVERPASS_MIRRORS,
  resetThrottleForTests,
} from '../net/throttle';
import { GeneratedRoute } from '../../types/route';

const START = { lat: 39.7, lng: -105.0 };
const M_PER_DEG_LAT = 111132;
const mPerDegLng = (lat: number) => 111320 * Math.cos((lat * Math.PI) / 180);

/** Point `eastM` east and `northM` north of START. */
function offset(eastM: number, northM: number): [number, number] {
  return [START.lat + northM / M_PER_DEG_LAT, START.lng + eastM / mPerDegLng(START.lat)];
}

function line(from: [number, number], to: [number, number], n: number): [number, number][] {
  const pts: [number, number][] = [];
  for (let i = 0; i < n; i++) {
    const t = i / (n - 1);
    pts.push([from[0] + (to[0] - from[0]) * t, from[1] + (to[1] - from[1]) * t]);
  }
  return pts;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

beforeEach(() => {
  resetThrottleForTests();
  resetRoutingCachesForTests();
  mocks.fetchHandler = null;
  mocks.overpassHandler = null;
  mocks.overpassQueries = [];
});

afterEach(() => {
  vi.restoreAllMocks();
});

// ---------------------------------------------------------------------------
describe('Hike/MTB corridor discovery (MTB & hike were preferring roads)', () => {
  it('outputs corridors and crossing nodes as separate sets so signals cannot crowd out trails', async () => {
    // 400 traffic signals + one trail. With the old single `out geom 260` the signals filled the cap.
    const signals = Array.from({ length: 400 }, (_, i) => ({
      type: 'node',
      id: 10 + i,
      lat: START.lat + i * 0.0001,
      lon: START.lng,
      tags: { highway: 'traffic_signals' },
    }));
    const trailGeom = line(offset(300, 300), offset(1800, 900), 30);
    const trailWay = {
      type: 'way',
      id: 777,
      tags: { highway: 'path', surface: 'dirt', name: 'Ridge Trail' },
      geometry: trailGeom.map(([lat, lon]) => ({ lat, lon })),
    };
    mocks.overpassHandler = () => ({ elements: [...signals, trailWay] });

    const { corridors, safeCrossingNodes } = await discoverCorridorAndCrossingContext(
      START,
      2,
      'hike'
    );

    const q = mocks.overpassQueries[0];
    expect(q).toContain('->.corr;');
    expect(q).toContain('->.xing;');
    expect(q).toMatch(/\.corr out geom \d+;/);
    expect(q).not.toContain('nature_reserve');
    expect(q).toContain('sidewalk|crossing');
    expect(corridors.some((c) => c.wayId === 777 && c.type === 'trail')).toBe(true);
    expect(safeCrossingNodes.length).toBe(400);
  });

  it('never treats sidewalks as hiking corridors', () => {
    expect(isWayAllowedForActivity({ highway: 'footway', footway: 'sidewalk' }, 'hike')).toBe(false);
    expect(isWayAllowedForActivity({ highway: 'path', surface: 'dirt' }, 'hike')).toBe(true);
  });
});

// ---------------------------------------------------------------------------
describe('Trail loop builder places waypoints ON the trail network', () => {
  function trailNode(id: number, geom: [number, number][], type: CorridorNode['type']): CorridorNode {
    // Old code used this nearest-to-start point as the ONLY waypoint candidate
    let nearest = geom[0];
    for (const p of geom) {
      if (
        calculateDistanceMeters([START.lat, START.lng], p) <
        calculateDistanceMeters([START.lat, START.lng], nearest)
      )
        nearest = p;
    }
    return {
      wayId: id,
      lat: nearest[0],
      lng: nearest[1],
      geometry: geom,
      type,
      distanceFromStartM: calculateDistanceMeters([START.lat, START.lng], nearest),
    };
  }

  // A square-ish trail network 600–2600 m north-east of the start
  const network: CorridorNode[] = [
    trailNode(1, line(offset(600, 600), offset(2600, 600), 40), 'mtb_trail'),
    trailNode(2, line(offset(2600, 600), offset(2600, 2600), 40), 'mtb_trail'),
    trailNode(3, line(offset(2600, 2600), offset(600, 2600), 40), 'mtb_trail'),
    trailNode(4, line(offset(600, 2600), offset(600, 600), 40), 'mtb_trail'),
  ];

  it('builds an MTB loop whose waypoints are spread across trail geometry, not trail ends near the start', () => {
    const wps = buildTrailLoopWaypoints(START, 10, network, 'mountain_bike', 0);
    expect(wps).not.toBeNull();
    const inner = wps!.slice(1, -1);
    // Every intermediate waypoint lies on (within 1 m of) real trail geometry
    const segs = buildTrailSegments(network, 'mountain_bike');
    for (const wp of inner) {
      expect(nearestTrailPoint(wp, segs)!.distM).toBeLessThan(1);
    }
    // ...and they are spread out, not clustered at the corner closest to the start
    const farthest = Math.max(
      ...inner.map((wp) => calculateDistanceMeters([START.lat, START.lng], wp))
    );
    expect(farthest).toBeGreaterThan(1800);
    expect(wps![0]).toEqual([START.lat, START.lng]);
    expect(wps![wps!.length - 1]).toEqual([START.lat, START.lng]);
  });

  it('works for hikes too (trail type)', () => {
    const hikeNet = network.map((n) => ({ ...n, type: 'trail' as const }));
    const wps = buildTrailLoopWaypoints(START, 10, hikeNet, 'hike', 1);
    expect(wps).not.toBeNull();
    expect(wps!.length).toBeGreaterThanOrEqual(4);
  });

  it('returns null when trails are too far away for the requested distance', () => {
    const far = network.map((n) => ({
      ...n,
      geometry: n.geometry.map(([la, lo]) => [la + 0.2, lo] as [number, number]),
      lat: n.lat + 0.2,
    }));
    expect(buildTrailLoopWaypoints(START, 5, far, 'mountain_bike', 0)).toBeNull();
  });
});

// ---------------------------------------------------------------------------
describe('Trail share, candidate selection, and audit trimming', () => {
  const way = (id: number, tags: Record<string, string>, nodes: number[]): OsmWayInfo => ({
    id,
    tags,
    nodes,
  });

  it('computes trailShare (unpaved paths) and pathShare (all non-road paths)', () => {
    const w1 = way(1, { highway: 'residential' }, [1, 2, 3]);
    const w2 = way(2, { highway: 'path', surface: 'dirt' }, [3, 4, 5]);
    const w3 = way(3, { highway: 'footway', surface: 'asphalt' }, [5, 6]);
    const byNode = new Map<number, OsmWayInfo[]>();
    for (const w of [w1, w2, w3]) for (const n of w.nodes) byNode.set(n, [...(byNode.get(n) || []), w]);
    const coords = new Map<number, [number, number]>();
    for (let i = 1; i <= 6; i++) coords.set(i, offset(i * 100, 0));
    const res = evaluateRouteWayTags(
      [1, 2, 3, 4, 5, 6],
      new Map([w1, w2, w3].map((w) => [w.id, w])),
      byNode,
      coords,
      'hike',
      []
    );
    expect(res.trailShare).toBeCloseTo(0.4, 1); // 2 of 5 segments on dirt path
    expect(res.pathShare).toBeCloseTo(0.6, 1); // dirt path + paved footway
  });

  const baseRes = (over: Partial<RealRoadPathResult>): RealRoadPathResult => ({
    coordinates: line(offset(0, 0), offset(4000, 0), 20),
    distanceKm: 4,
    safeCrossings: [],
    hasProhibitedRamps: false,
    hasAirportProximity: false,
    hasHighSpeedRoad: false,
    hasUnpavedTrail: false,
    ...over,
  });

  it('road bike never picks a candidate with known unpaved surface (returns null if that is all there is)', () => {
    const dirt = buildRouteCandidate(
      line(offset(0, 0), offset(4000, 0), 20),
      baseRes({ hasUnpavedTrail: true }),
      'road_bike',
      4
    );
    expect(pickBestRouteCandidate([dirt], 'road_bike', 4, 0.08)).toBeNull();

    const pavedButLonger = buildRouteCandidate(
      line(offset(0, 0), offset(4300, 0), 20),
      baseRes({}),
      'road_bike',
      4
    );
    expect(pickBestRouteCandidate([dirt, pavedButLonger], 'road_bike', 4, 0.08)).toBe(pavedButLonger);
  });

  it('MTB prefers the candidate with more trail, even if slightly less accurate on distance', () => {
    const coords = line(offset(0, 0), offset(4000, 0), 20);
    const roadsExact = buildRouteCandidate(
      coords,
      baseRes({
        audit: {
          hasProhibitedRamps: false,
          hasHighSpeedRoad: false,
          hasUnpavedTrail: false,
          crossings: [],
          terrainFocus: '',
          surfaceType: '',
          auditedWayCount: 10,
          trailShare: 0.05,
          pathShare: 0.05,
        },
      }),
      'mountain_bike',
      4
    );
    const trailsClose = buildRouteCandidate(
      line(offset(0, 0), offset(4250, 0), 20),
      baseRes({
        audit: {
          hasProhibitedRamps: false,
          hasHighSpeedRoad: false,
          hasUnpavedTrail: true,
          crossings: [],
          terrainFocus: '',
          surfaceType: '',
          auditedWayCount: 10,
          trailShare: 0.75,
          pathShare: 0.8,
        },
      }),
      'mountain_bike',
      4
    );
    expect(pickBestRouteCandidate([roadsExact, trailsClose], 'mountain_bike', 4, 0.1)).toBe(
      trailsClose
    );
  });

  it('trims audited node IDs to the part of an Out & Back that is actually ridden', () => {
    const coords = line(offset(0, 0), offset(3000, 0), 31); // 100 m spacing
    const ids = coords.map((_, i) => 500 + i);
    const trimmed = trimNodeIdsToDistance(coords, ids, 1.0);
    expect(trimmed[0]).toBe(500);
    expect(trimmed.length).toBeGreaterThanOrEqual(11);
    expect(trimmed.length).toBeLessThanOrEqual(12);
    // Misaligned arrays are never trimmed (audit everything = safe default)
    expect(trimNodeIdsToDistance(coords, ids.slice(0, 10), 1.0)).toHaveLength(10);
  });
});

// ---------------------------------------------------------------------------
describe('Road bike Out & Back avoids dirt (end-to-end with mocked OSRM + Overpass)', () => {
  it('re-routes the outbound leg through paved streets when the direct leg hits a dirt path', async () => {
    const DIRT_NODE = 1010;
    const pavedStreet = line(offset(200, 60), offset(2600, 60), 40);
    const nodeCoords = new Map<number, [number, number]>();

    mocks.overpassHandler = (query: string) => {
      if (query.includes('->.corr')) {
        return {
          elements: [
            {
              type: 'way',
              id: 4242,
              tags: { highway: 'residential', name: 'Paved Ave', surface: 'asphalt' },
              geometry: pavedStreet.map(([lat, lon]) => ({ lat, lon })),
            },
          ],
        };
      }
      // Route audit: ways containing the queried nodes
      const ids = (query.match(/node\(id:([\d,]+)\)/)?.[1] || '').split(',').map(Number);
      const dirtIds = ids.filter((id) => id >= DIRT_NODE - 2 && id <= DIRT_NODE + 2);
      const otherIds = ids.filter((id) => !dirtIds.includes(id));
      return {
        elements: [
          ...ids.map((id) => {
            const c = nodeCoords.get(id) ?? [START.lat, START.lng];
            return { type: 'node', id, lat: c[0], lon: c[1] };
          }),
          { type: 'way', id: 1, tags: { highway: 'residential', surface: 'asphalt' }, nodes: otherIds },
          ...(dirtIds.length > 0
            ? [{ type: 'way', id: 2, tags: { highway: 'path', surface: 'dirt' }, nodes: dirtIds }]
            : []),
        ],
      };
    };

    const requested: string[] = [];
    mocks.fetchHandler = async (url: string) => {
      requested.push(url);
      const coordPart = url.split('/driving/')[1].split('?')[0];
      const wps = coordPart.split(';').map((p) => {
        const [lng, lat] = p.split(',').map(Number);
        return [lat, lng] as [number, number];
      });
      // Street-like geometry: each leg bends at a corner (real roads are never one straight line)
      const geom: [number, number][] = [];
      for (let i = 0; i < wps.length - 1; i++) {
        const a = wps[i];
        const b = wps[i + 1];
        const corner: [number, number] = [a[0], b[1]]; // go east/west first, then north/south
        const seg = [...line(a, corner, 13), ...line(corner, b, 13).slice(1)];
        geom.push(...(i === 0 ? seg : seg.slice(1)));
      }
      // Requests through a point on "Paved Ave" (60 m north) are paved; the direct probe crosses dirt
      const viaPaved = wps
        .slice(1)
        .some((p) => Math.abs((p[0] - START.lat) * M_PER_DEG_LAT - 60) < 5);
      const base = viaPaved ? 2000 : 1000;
      const nodes = geom.map((_, i) => base + i);
      nodes.forEach((id, i) => nodeCoords.set(id, geom[i]));
      return jsonResponse({
        code: 'Ok',
        routes: [
          {
            geometry: { coordinates: geom.map(([lat, lng]) => [lng, lat]) },
            legs: [{ annotation: { nodes }, steps: [] }],
          },
        ],
      });
    };

    const result = await generateRoadOutAndBackRoute(
      START,
      4,
      'road_bike',
      createRoutingBudget(20),
      0
    );

    // The turnaround now snaps onto the paved street itself (update 10), so the direct leg may
    // already be paved; either way the WINNING route must be the paved one.
    expect(requested.length).toBeGreaterThanOrEqual(1);
    // The winning route is the paved one: it contains no node from the dirt probe
    expect(result.routeNodeIds.some((id) => id >= DIRT_NODE - 2 && id <= DIRT_NODE + 2)).toBe(false);
    expect(result.routeNodeIds.every((id) => id >= 2000)).toBe(true);
    expect(calculateTotalDistanceKm(result.coordinates)).toBeGreaterThan(3);
  }, 30000);
});

// ---------------------------------------------------------------------------
describe('Elevation (chart was blank)', () => {
  const coords = line(offset(0, 0), offset(2000, 0), 60);

  it('returns real elevations when Open-Meteo answers', async () => {
    mocks.fetchHandler = async (url: string) => {
      const n = (url.match(/latitude=([^&]+)/)?.[1] || '').split(',').length;
      return jsonResponse({ elevation: Array.from({ length: n }, (_, i) => 1600 + i) });
    };
    const res = await fetchRealElevationProfile(coords, 'mi');
    expect(res.elevationSource).toBe('open-meteo');
    expect(res.highestM).toBeGreaterThan(1600);
    expect(res.profile).toHaveLength(coords.length);
  });

  it('reports "unavailable" (not a flat 0 m line) when Open-Meteo fails, and logs why', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    mocks.fetchHandler = async () => jsonResponse({ error: true, reason: 'test failure' }, 400);
    const res = await fetchRealElevationProfile(coords, 'mi');
    expect(res.elevationSource).toBe('unavailable');
    expect(warn).toHaveBeenCalled();
    expect(String(warn.mock.calls[0][0])).toContain('HTTP 400');
  }, 15000);

  it('omits <ele> from the GPX when elevation was unavailable', () => {
    const route = {
      id: 'r',
      name: 'Test',
      activity: 'run',
      routeType: 'loop',
      coordinates: [coords[0], coords[1]],
      elevationProfile: [
        { distance: 0, elevation: 0, grade: 0, lat: coords[0][0], lng: coords[0][1] },
        { distance: 0.02, elevation: 0, grade: 0, lat: coords[1][0], lng: coords[1][1] },
      ],
      elevationAvailable: false,
      stats: {
        distanceKm: 0.03,
        distanceMi: 0.02,
        elevationGainM: 0,
        elevationLossM: 0,
        estimatedDurationMinutes: 1,
        estimatedCalories: 1,
        turnCount: 0,
        highestPointM: 0,
        lowestPointM: 0,
      },
      createdAt: new Date().toISOString(),
      startingAddress: 'Test',
    } as GeneratedRoute;
    expect(generateGpxString(route)).not.toContain('<ele>');
    expect(generateGpxString({ ...route, elevationAvailable: true })).toContain('<ele>');
  });
});

// ---------------------------------------------------------------------------
// Round 2: screenshots from the Boise foothills (trails right next to the pin)
// ---------------------------------------------------------------------------
function corridor(
  id: number,
  geom: [number, number][],
  type: CorridorNode['type'],
  extra: Partial<CorridorNode> = {}
): CorridorNode {
  let nearest = geom[0];
  for (const p of geom) {
    if (
      calculateDistanceMeters([START.lat, START.lng], p) <
      calculateDistanceMeters([START.lat, START.lng], nearest)
    )
      nearest = p;
  }
  let lengthM = 0;
  for (let i = 1; i < geom.length; i++) lengthM += calculateDistanceMeters(geom[i - 1], geom[i]);
  return {
    wayId: id,
    lat: nearest[0],
    lng: nearest[1],
    geometry: geom,
    type,
    lengthM,
    distanceFromStartM: calculateDistanceMeters([START.lat, START.lng], nearest),
    ...extra,
  };
}

/** Long dirt trails start 80 m NORTH of the pin; short neighbourhood footpaths lie SOUTH. */
function foothillsScenario(type: CorridorNode['type']): CorridorNode[] {
  const trails = [
    corridor(1, line(offset(0, 80), offset(0, 2500), 40), type, { name: 'Gulch Trail', surface: 'dirt' }),
    corridor(2, line(offset(0, 2500), offset(1800, 3200), 40), type, { name: 'Ridge Trail', surface: 'dirt' }),
    corridor(3, line(offset(1800, 3200), offset(1500, 600), 40), type, { name: 'Creek Trail', surface: 'dirt' }),
    corridor(4, line(offset(1500, 600), offset(0, 300), 30), type, { name: 'Connector Trail', surface: 'dirt' }),
  ];
  // 25 short (60 m) footpaths scattered through the subdivision to the south
  const connectors = Array.from({ length: 25 }, (_, i) =>
    corridor(
      100 + i,
      line(offset(-600 + (i % 5) * 300, -300 - Math.floor(i / 5) * 250), offset(-560 + (i % 5) * 300, -300 - Math.floor(i / 5) * 250), 3),
      type
    )
  );
  return [...trails, ...connectors];
}

describe('Trail direction & builders (MTB loop / hike out & back going into neighbourhoods)', () => {
  it('ranks the direction with long trails above short neighbourhood connectors', () => {
    const segs = buildTrailSegments(foothillsScenario('mtb_trail'), 'mountain_bike');
    const ranked = rankTrailBearings([START.lat, START.lng], segs, 3);
    // Best direction points into the northern half (the foothills), never the subdivision
    const deg = (ranked[0].bearing * 180) / Math.PI;
    expect(deg).toBeGreaterThan(0);
    expect(deg).toBeLessThan(180);
  });

  it('builds MTB loop waypoints in the foothills trails, not the subdivision', () => {
    const wps = buildTrailLoopWaypoints(START, 10, foothillsScenario('mtb_trail'), 'mountain_bike', 0)!;
    expect(wps).not.toBeNull();
    for (const wp of wps.slice(1, -1)) {
      expect(wp[0]).toBeGreaterThan(START.lat); // all north of the pin = in the foothills
    }
  });

  it('builds a hike out & back that heads up the trail, and a different one on the next click', () => {
    const net = foothillsScenario('trail');
    const v0 = buildTrailOutAndBackWaypoints(START, 6, net, 'hike', 0)!;
    const v1 = buildTrailOutAndBackWaypoints(START, 6, net, 'hike', 1)!;
    expect(v0).not.toBeNull();
    expect(v1).not.toBeNull();
    expect(v0[v0.length - 1][0]).toBeGreaterThan(START.lat + 0.005); // > ~550 m north
    const end0 = v0[v0.length - 1];
    const end1 = v1[v1.length - 1];
    expect(calculateDistanceMeters(end0, end1)).toBeGreaterThan(150); // repeat click = new route
  });

  it('estimates trail share from geometry when the tag check is unavailable', () => {
    const segs = buildTrailSegments(foothillsScenario('trail'), 'hike');
    const onTrail = line(offset(0, 100), offset(0, 2000), 30);
    const onStreet = line(offset(-800, 0), offset(-2500, 0), 30);
    expect(estimateTrailShareFromSegments(onTrail, segs)).toBeGreaterThan(0.9);
    expect(estimateTrailShareFromSegments(onStreet, segs)).toBeLessThan(0.1);
  });
});

describe('Hike loop end-to-end when the Overpass tag check is down', () => {
  it('still picks the trail loop (geometry-based trail share) over street loops', async () => {
    const net = foothillsScenario('trail');
    const trailSegs = buildTrailSegments(net, 'hike').filter((sg) => sg.weight >= 0.3);
    mocks.overpassHandler = (query: string) => {
      if (query.includes('->.corr')) {
        return {
          elements: net.map((c) => ({
            type: 'way',
            id: c.wayId,
            tags: {
              highway: 'path',
              ...(c.surface ? { surface: c.surface } : {}),
              ...(c.name ? { name: c.name } : {}),
            },
            geometry: c.geometry.map(([lat, lon]) => ({ lat, lon })),
          })),
        };
      }
      return null; // tag audit unavailable
    };
    mocks.fetchHandler = async (url: string) => {
      const coordPart = url.split('/driving/')[1].split('?')[0];
      const wps = coordPart.split(';').map((p) => {
        const [lng, lat] = p.split(',').map(Number);
        return [lat, lng] as [number, number];
      });
      // Like the real router, follow a trail when one is close; otherwise go straight (streets)
      const geom: [number, number][] = [];
      for (let i = 0; i < wps.length - 1; i++) {
        const seg = line(wps[i], wps[i + 1], 15).map((pt) => {
          const hit = nearestTrailPoint(pt, trailSegs);
          return hit && hit.distM < 350 ? hit.pt : pt;
        });
        geom.push(...(i === 0 ? seg : seg.slice(1)));
      }
      return jsonResponse({
        code: 'Ok',
        routes: [
          {
            geometry: { coordinates: geom.map(([lat, lng]) => [lng, lat]) },
            legs: [{ annotation: { nodes: geom.map((_, i) => 5000 + i) }, steps: [] }],
          },
        ],
      });
    };

    const res = await generateRoadLoopRoute(START, 9, 'hike', createRoutingBudget(20), 0);
    const northShare =
      res.coordinates.filter((c) => c[0] >= START.lat - 0.0005).length / res.coordinates.length;
    expect(northShare).toBeGreaterThan(0.9); // loop stays in the foothills, not the subdivision
  }, 30000);
});

describe('Road bike: slow-segment dirt detection & Overpass resilience', () => {
  it('flags a sustained slow stretch (unpaved / walking) from OSRM per-segment speeds', () => {
    const coords = line(offset(0, 0), offset(1000, 0), 21); // 20 segments of 50 m
    const distance = Array(20).fill(50);
    const duration = distance.map((d, i) => (i >= 8 && i < 12 ? d / 1.8 : d / 4.2)); // 200 m slow
    const route = { legs: [{ annotation: { distance, duration } }] };
    expect(findSlowUnpavedStretches(route, coords)).toHaveLength(1);
    // A single slow 50 m bit (e.g. a crossing) is NOT dirt
    const one = distance.map((d, i) => (i === 5 ? d / 1.8 : d / 4.2));
    expect(findSlowUnpavedStretches({ legs: [{ annotation: { distance, duration: one } }] }, coords)).toHaveLength(0);
    // Slow stretch beyond the ridden part of an Out & Back is ignored
    expect(findSlowUnpavedStretches(route, coords, 0.3)).toHaveLength(0);
  });

  it('never runs out of Overpass mirrors after timeouts', () => {
    expect(getOrderedOverpassMirrors().length).toBe(OVERPASS_MIRRORS.length);
  });

  it('adds an explicit bbox to every corridor clause (near-pin trails come first)', () => {
    const out = withClauseBbox('way["highway"="path"];\n  node["highway"="trailhead"];', '1,2,3,4');
    expect(out).toContain('way["highway"="path"](1,2,3,4);');
    expect(out).toContain('node["highway"="trailhead"](1,2,3,4);');
  });
});
