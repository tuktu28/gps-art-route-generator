import { afterEach, describe, expect, it, vi } from 'vitest';
import { ensureAreaContext, resetAreaContextForTests } from '../areaContext';
import {
  getOrderedOverpassMirrors,
  OVERPASS_MIRRORS,
  queryOverpassJson,
  resetThrottleForTests,
} from '../net/throttle';
import {
  calculateTotalDistanceKm,
  discoverAirportZones,
  discoverCorridorAndCrossingContext,
  eliminateSpursAndInAndOuts,
  enforceDistanceTolerance,
  fetchRealRoadPath,
  generateFullRoute,
  getActivityBearingOffsetRad,
  getFossgisEndpoints,
  isLikelyUnpavedRoadBikeStep,
  minimizeMicroTurns,
  resetGenerationVariantsForTests,
} from '../routingEngine';

describe('routing geometry cleanup and distance enforcement (R1, R9, C-8)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    resetThrottleForTests();
    resetAreaContextForTests();
  });

  it('removes dead-end cul-de-sac spurs returning within 8m while preserving main road corners', () => {
    const withSpur: [number, number][] = [
      [40.0, -105.0],
      [40.001, -105.0], // junction
      [40.001, -104.9994], // ~51m down cul-de-sac
      [40.001, -104.999], // cul-de-sac bulb (~85m)
      [40.00102, -104.99998], // returns within ~2m of junction
      [40.002, -105.0], // continues north
      [40.002, -104.9985], // genuine 90-degree turn east
    ];

    const cleaned = eliminateSpursAndInAndOuts(withSpur, false);
    // Cul-de-sac points (-104.9994, -104.999) should be pruned, 90-deg turn kept
    expect(cleaned.some(([, lng]) => lng > -104.9995 && lng < -104.9988)).toBe(false);
    expect(cleaned[cleaned.length - 1][1]).toBeCloseTo(-104.9985, 4);
  });

  it('flattens small lateral sidewalk/curb-cut jogs without clipping 90-degree street turns', () => {
    const corridorWithJog: [number, number][] = [
      [40.0, -105.0],
      [40.0005, -105.0],
      [40.0007, -104.99996], // ~3.4m lateral sidewalk/curb jog
      [40.0009, -105.0],
      [40.0015, -105.0],
      [40.0025, -105.0],
      [40.0025, -104.9985], // genuine 90° intersection east
    ];

    const smoothed = minimizeMicroTurns(corridorWithJog, false);
    // Lateral jog node should be smoothed away, genuine eastern intersection preserved
    expect(smoothed.length).toBeLessThan(corridorWithJog.length);
    expect(smoothed[smoothed.length - 1]).toEqual([40.0025, -104.9985]);
  });

  it('trims open paths exceeding target distance tolerance cleanly along the polyline', () => {
    const path: [number, number][] = [
      [40.0, -105.0],
      [40.01, -105.0],
      [40.02, -105.0],
      [40.03, -105.0], // ~3.33 km total
    ];
    const trimmed = enforceDistanceTolerance(path, 2.0, 0.05);
    const dist = calculateTotalDistanceKm(trimmed);
    expect(dist).toBeGreaterThanOrEqual(1.9);
    expect(dist).toBeLessThanOrEqual(2.1);
  });

  it('fails over across Overpass mirrors and prioritizes the working mirror on subsequent calls', async () => {
    resetThrottleForTests();
    const fetchMock = vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (url === OVERPASS_MIRRORS[0]) {
        return new Response('<html>406 Not Acceptable</html>', { status: 406 });
      }
      if (url === OVERPASS_MIRRORS[1]) {
        return new Response(
          JSON.stringify({
            elements: [
              {
                type: 'way',
                id: 99,
                tags: { aeroway: 'runway', name: 'Runway 10R' },
                geometry: [
                  { lat: 43.56, lon: -116.22 },
                  { lat: 43.57, lon: -116.21 },
                ],
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response('error', { status: 503 });
    });
    vi.stubGlobal('fetch', fetchMock);

    const zones = await discoverAirportZones({ lat: 43.565, lng: -116.215 }, 3);
    expect(zones).toHaveLength(1);
    expect(zones[0].bufferM).toBe(500);
    expect(getOrderedOverpassMirrors()[0]).toBe(OVERPASS_MIRRORS[1]);

    const data2 = await queryOverpassJson('[out:json];node(1);out;', { timeoutMs: 2000 });
    expect(data2?.elements).toHaveLength(1);
    expect(String(fetchMock.mock.calls[2][0])).toBe(OVERPASS_MIRRORS[1]);
  });

  it('degrades gracefully without throwing when all Overpass mirrors fail and cools down failing mirrors', async () => {
    resetThrottleForTests();
    const fetchMock = vi.fn(async () => new Response('Not Acceptable', { status: 406 }));
    vi.stubGlobal('fetch', fetchMock);

    const zones = await discoverAirportZones({ lat: 41.1234, lng: -73.4567 }, 2);
    expect(zones).toEqual([]);
    // Failing mirrors are cooled down but never ALL locked out: the least-recently
    // failed mirror is still offered, so trail lookups can't silently stop for minutes.
    expect(getOrderedOverpassMirrors()).toHaveLength(OVERPASS_MIRRORS.length);

    // Every mirror failed = outage: the next lookups return at once instead of waiting ~10 s each
    const callsAfterFirstFailure = fetchMock.mock.calls.length;
    const secondTry = await queryOverpassJson('[out:json];node(1);out;', { timeoutMs: 2000 });
    expect(secondTry).toBeNull();
    expect(fetchMock.mock.calls.length).toBe(callsAfterFirstFailure);
    // ...but an explicit retry still reaches the servers
    await queryOverpassJson('[out:json];node(1);out;', { timeoutMs: 2000, force: true });
    expect(fetchMock.mock.calls.length).toBeGreaterThan(callsAfterFirstFailure);
  });

  it('plans from Postpass only: greenways from Postpass, signals from the Postpass street data, no Overpass', async () => {
    resetThrottleForTests();
    const fetchMock = vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      const sql = decodeURIComponent(String(init?.body || '').replace(/^data=/, ''));
      const feats = sql.includes("'busy' AS kind")
        ? [
            {
              type: 'Feature',
              properties: { kind: 'signal', osm_type: 'N', osm_id: 901, tags: { highway: 'traffic_signals', name: 'Main St Signal' } },
              geometry: { type: 'Point', coordinates: [-105.001, 40.003] },
            },
          ]
        : sql.includes('AS named')
        ? [
            {
              type: 'Feature',
              properties: { osm_type: 'W', osm_id: 501, tags: { highway: 'cycleway', name: 'River Greenway', surface: 'asphalt' } },
              geometry: { type: 'LineString', coordinates: [[-105.002, 40.002], [-105.002, 40.005]] },
            },
          ]
        : [];
      return new Response(JSON.stringify({ type: 'FeatureCollection', features: feats }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    await ensureAreaContext({ lat: 40.0, lng: -105.0 }, 2); // generation loads this first
    const ctx = await discoverCorridorAndCrossingContext({ lat: 40.0, lng: -105.0 }, 2, 'run', []);
    const urls = fetchMock.mock.calls.map((c: any[]) => String(c[0]));
    expect(urls.filter((u) => !u.includes('postpass.geofabrik.de'))).toHaveLength(0); // no Overpass
    expect(ctx.corridors).toHaveLength(1);
    expect(ctx.corridors[0].type).toBe('greenway');
    expect(ctx.safeCrossingNodes).toHaveLength(1);
    expect(ctx.safeCrossingNodes[0].type).toBe('traffic_signals');
  });

  it('skips per-pass Overpass tag audits when skipOverpassAudit is true while capturing routeNodeIds', async () => {
    resetThrottleForTests();
    const fetchMock = vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (url.includes('routing.openstreetmap.de')) {
        return new Response(
          JSON.stringify({
            code: 'Ok',
            routes: [
              {
                geometry: {
                  coordinates: [
                    [-105.0, 40.0],
                    [-105.0, 40.005],
                    [-104.995, 40.005],
                  ],
                },
                legs: [
                  {
                    annotation: { nodes: [11, 22, 33] },
                    steps: [{ name: 'Oak St', maneuver: { type: 'depart' } }],
                  },
                ],
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      throw new Error(`Unexpected Overpass call: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    const res = await fetchRealRoadPath(
      [
        [40.0, -105.0],
        [40.005, -104.995],
      ],
      'run',
      { skipOverpassAudit: true }
    );
    expect(res).not.toBeNull();
    expect(res?.routeNodeIds).toEqual([11, 22, 33]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('detects unpaved road_bike steps from pushing-bike mode, trail names, and slow unnamed off-road speeds', () => {
    expect(
      isLikelyUnpavedRoadBikeStep({ mode: 'pushing bike', name: 'Canal Path', distance: 80, duration: 40 }, 'road_bike')
    ).toBe(true);
    expect(
      isLikelyUnpavedRoadBikeStep({ mode: 'cycling', name: 'Dirt Fire Road', distance: 200, duration: 50 }, 'road_bike')
    ).toBe(true);
    // Short unnamed slow bits are sidewalk / plaza connectors (paved), not dirt
    expect(
      isLikelyUnpavedRoadBikeStep({ mode: 'cycling', name: '', distance: 120, duration: 60, maneuver: { type: 'turn' } }, 'road_bike')
    ).toBe(false);
    // ...but a long unnamed crawl is still a (weak) dirt hint
    expect(
      isLikelyUnpavedRoadBikeStep({ mode: 'cycling', name: '', distance: 300, duration: 150, maneuver: { type: 'turn' } }, 'road_bike')
    ).toBe(true);
    // Walking a bike across a named bridge walkway / against a one-way street is slow but paved
    expect(
      isLikelyUnpavedRoadBikeStep({ mode: 'pushing bike', name: 'Robert F. Kennedy Bridge', distance: 900, duration: 540, maneuver: { type: 'turn' } }, 'road_bike')
    ).toBe(false);
    expect(
      isLikelyUnpavedRoadBikeStep({ mode: 'pushing bike', name: '31st Street', distance: 250, duration: 150, maneuver: { type: 'turn' } }, 'road_bike')
    ).toBe(false);
    expect(
      isLikelyUnpavedRoadBikeStep({ mode: 'cycling', name: 'Main St', distance: 400, duration: 85, maneuver: { type: 'turn' } }, 'road_bike')
    ).toBe(false);
    expect(
      isLikelyUnpavedRoadBikeStep({ mode: 'pushing bike', name: 'Trail', distance: 80, duration: 40 }, 'mountain_bike')
    ).toBe(false);
    expect(
      isLikelyUnpavedRoadBikeStep({ mode: 'cycling', name: 'Canal Towpath', distance: 150, duration: 45, maneuver: { type: 'turn' } }, 'road_bike')
    ).toBe(true);
    expect(
      isLikelyUnpavedRoadBikeStep({ mode: 'cycling', name: 'Pine Trail', distance: 120, duration: 60, maneuver: { type: 'turn' } }, 'road_bike')
    ).toBe(true);
  });

  it('uses distinct FOSSGIS profiles and bearings across run, road_bike, mountain_bike, and hike', () => {
    expect(getFossgisEndpoints('0,0;1,1', 'run', false, true)[0]).toContain('routed-foot');
    expect(getFossgisEndpoints('0,0;1,1', 'hike', false, true)[0]).toContain('routed-foot');
    expect(getFossgisEndpoints('0,0;1,1', 'road_bike', false, false)[0]).toContain('routed-bike');
    expect(getFossgisEndpoints('0,0;1,1', 'mountain_bike', false, false)[0]).toContain('routed-bike');

    const offsets = [
      getActivityBearingOffsetRad('run'),
      getActivityBearingOffsetRad('road_bike'),
      getActivityBearingOffsetRad('mountain_bike'),
      getActivityBearingOffsetRad('hike'),
    ];
    expect(new Set(offsets).size).toBe(4);
  });

  it('produces different routes per activity and different routes on regenerate even when Overpass fails', async () => {
    resetThrottleForTests();
    resetGenerationVariantsForTests();

    const fetchMock = vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (url.includes('overpass') || url.includes('maps.mail.ru')) {
        return new Response('Not Acceptable', { status: 406 });
      }
      if (url.includes('open-meteo')) {
        return new Response(JSON.stringify({ elevation: [1600, 1605, 1602, 1600, 1600] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes('routing.openstreetmap.de')) {
        const match = url.match(/driving\/([^?]+)/);
        const coords = (match?.[1] || '')
          .split(';')
          .map((pair) => pair.split(',').map(Number) as [number, number]);
        // Build a synthetic closed loop following the requested waypoints so geometry reflects waypoint bearing & profile
        const profileBias = url.includes('routed-foot') ? 0.0004 : 0;
        const corners = coords.map(([lng, lat], idx) =>
          idx === 0 || idx === coords.length - 1 ? [lng, lat] : [lng + profileBias, lat + profileBias]
        );
        // Real routes are densely sampled lines, not just the turn points
        const pts: number[][] = [corners[0]];
        for (let i = 1; i < corners.length; i++) {
          for (let k = 1; k <= 10; k++) {
            pts.push([
              corners[i - 1][0] + ((corners[i][0] - corners[i - 1][0]) * k) / 10,
              corners[i - 1][1] + ((corners[i][1] - corners[i - 1][1]) * k) / 10,
            ]);
          }
        }
        return new Response(
          JSON.stringify({
            code: 'Ok',
            routes: [
              {
                geometry: { type: 'LineString', coordinates: pts },
                legs: [{ annotation: { nodes: [] }, steps: [{ name: 'Oak St', distance: 1500, duration: 350, maneuver: { type: 'turn' } }] }],
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response('err', { status: 404 });
    });
    vi.stubGlobal('fetch', fetchMock);

    const common = {
      startLocation: { lat: 40.015, lng: -105.27 },
      startingAddress: 'Boulder, CO',
      routeType: 'loop' as const,
      targetDistanceKm: 8,
    };

    const runRoute1 = await generateFullRoute({ ...common, activity: 'run' });
    const runRoute2 = await generateFullRoute({ ...common, activity: 'run' });
    const roadBikeRoute = await generateFullRoute({ ...common, activity: 'road_bike' });
    const mtbRoute = await generateFullRoute({ ...common, activity: 'mountain_bike' });
    const hikeRoute = await generateFullRoute({ ...common, activity: 'hike' });

    expect(runRoute1.coordinates).not.toEqual(runRoute2.coordinates);
    expect(runRoute1.coordinates).not.toEqual(roadBikeRoute.coordinates);
    expect(roadBikeRoute.coordinates).not.toEqual(mtbRoute.coordinates);
    expect(runRoute1.coordinates).not.toEqual(hikeRoute.coordinates);
  }, 90000);

  it('prefers paved route alternatives for road_bike when route 0 includes dirt/slow trail steps', async () => {
    resetThrottleForTests();
    const fetchMock = vi.fn(async () =>
      new Response(
        JSON.stringify({
          code: 'Ok',
          routes: [
            {
              geometry: {
                coordinates: [
                  [-105.0, 40.0],
                  [-105.002, 40.005],
                  [-104.995, 40.01],
                ],
              },
              legs: [
                {
                  annotation: { nodes: [1, 2, 3] },
                  steps: [
                    { name: 'Dirt Canal Track', distance: 400, duration: 180, mode: 'cycling', maneuver: { type: 'turn', location: [-105.002, 40.005] } },
                  ],
                },
              ],
            },
            {
              geometry: {
                coordinates: [
                  [-105.0, 40.0],
                  [-104.996, 40.005],
                  [-104.995, 40.01],
                ],
              },
              legs: [
                {
                  annotation: { nodes: [10, 20, 30] },
                  steps: [
                    { name: 'Paved Baseline Ave', distance: 900, duration: 200, mode: 'cycling', maneuver: { type: 'turn', location: [-104.996, 40.005] } },
                  ],
                },
              ],
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    );
    vi.stubGlobal('fetch', fetchMock);

    const res = await fetchRealRoadPath(
      [
        [40.0, -105.0],
        [40.01, -104.995],
      ],
      'road_bike',
      { skipOverpassAudit: true }
    );

    expect(res).not.toBeNull();
    expect(res?.hasUnpavedTrail).toBe(false);
    expect(res?.routeNodeIds).toEqual([10, 20, 30]);
  });
});
