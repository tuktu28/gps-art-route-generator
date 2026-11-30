import { afterEach, describe, expect, it, vi } from 'vitest';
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
  isLikelyUnpavedRoadBikeStep,
  minimizeMicroTurns,
} from '../routingEngine';

describe('routing geometry cleanup and distance enforcement (R1, R9, C-8)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    resetThrottleForTests();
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
    expect(getOrderedOverpassMirrors()).toEqual([]);

    const callsAfterFirstFailure = fetchMock.mock.calls.length;
    const secondTry = await queryOverpassJson('[out:json];node(1);out;', { timeoutMs: 2000 });
    expect(secondTry).toBeNull();
    expect(fetchMock.mock.calls.length).toBe(callsAfterFirstFailure);
  });

  it('fetches corridors and safe crossings together in one Overpass request', async () => {
    resetThrottleForTests();
    const fetchMock = vi.fn(async () =>
      new Response(
        JSON.stringify({
          elements: [
            {
              type: 'way',
              id: 501,
              tags: { highway: 'cycleway', name: 'River Greenway', surface: 'asphalt' },
              geometry: [
                { lat: 40.002, lon: -105.002 },
                { lat: 40.005, lon: -105.002 },
              ],
            },
            {
              type: 'node',
              id: 901,
              lat: 40.003,
              lon: -105.001,
              tags: { highway: 'traffic_signals', name: 'Main St Signal' },
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    );
    vi.stubGlobal('fetch', fetchMock);

    const ctx = await discoverCorridorAndCrossingContext(
      { lat: 40.0, lng: -105.0 },
      2,
      'run',
      []
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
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
    expect(
      isLikelyUnpavedRoadBikeStep({ mode: 'cycling', name: '', distance: 120, duration: 60, maneuver: { type: 'turn' } }, 'road_bike')
    ).toBe(true);
    expect(
      isLikelyUnpavedRoadBikeStep({ mode: 'cycling', name: 'Main St', distance: 400, duration: 85, maneuver: { type: 'turn' } }, 'road_bike')
    ).toBe(false);
    expect(
      isLikelyUnpavedRoadBikeStep({ mode: 'pushing bike', name: 'Trail', distance: 80, duration: 40 }, 'mountain_bike')
    ).toBe(false);
  });
});
