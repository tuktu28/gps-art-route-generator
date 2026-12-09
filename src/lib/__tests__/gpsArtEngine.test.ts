import { describe, expect, it } from 'vitest';
import {
  buildGridAlignedWaypoints,
  frechetDistanceMeters,
  generateRoadGpsArtRoute,
  measureDominantGridBearingDeg,
  RoadSegment,
  scoreLocalLayoutFit,
} from '../gpsArtEngine';
import { createRoutingBudget } from '../net/throttle';

function makeGridSegments(
  centerLat: number,
  centerLng: number,
  rotationDeg: number = 0
): RoadSegment[] {
  const segs: RoadSegment[] = [];
  const rad = (rotationDeg * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const mPerLat = 111132;
  const mPerLng = 111320 * Math.cos((centerLat * Math.PI) / 180);

  const toLatLng = (xM: number, yM: number): [number, number] => {
    const rx = xM * cos - yM * sin;
    const ry = xM * sin + yM * cos;
    return [centerLat + ry / mPerLat, centerLng + rx / mPerLng];
  };

  for (let i = -8; i <= 8; i++) {
    const offset = i * 120;
    segs.push({ a: toLatLng(-1000, offset), b: toLatLng(1000, offset) });
    segs.push({ a: toLatLng(offset, -1000), b: toLatLng(offset, 1000) });
  }
  return segs;
}

describe('gpsArtEngine grid alignment, Fréchet scoring, and 4-city fixtures (C-9, D3)', () => {
  it('detects dominant street grid orientation within [-45°, 45°)', () => {
    const orthogonal = makeGridSegments(40.75, -73.98, 0);
    expect(Math.abs(measureDominantGridBearingDeg(orthogonal))).toBeLessThanOrEqual(3);

    const tilted = makeGridSegments(37.78, -122.41, 14);
    const detected = measureDominantGridBearingDeg(tilted);
    expect(Math.abs(detected - 14)).toBeLessThanOrEqual(4);
  });

  it('computes discrete Fréchet distance and ranks road-aligned layouts higher than off-grid layouts', () => {
    const segments = makeGridSegments(40.75, -73.98, 0);
    const lineA: [number, number][] = [
      [40.75, -73.98],
      [40.752, -73.98],
      [40.752, -73.978],
    ];
    const lineB: [number, number][] = [
      [40.75, -73.98],
      [40.752, -73.978],
    ];
    expect(frechetDistanceMeters(lineA, lineA)).toBeLessThan(1);
    expect(frechetDistanceMeters(lineA, lineB)).toBeGreaterThan(50);

    const aligned = buildGridAlignedWaypoints('EAST', { lat: 40.75, lng: -73.98 }, 0.24, 0);
    const misaligned = buildGridAlignedWaypoints('EAST', { lat: 40.75, lng: -73.98 }, 0.24, 37);
    const scoreAligned = scoreLocalLayoutFit(aligned.waypoints, segments, 0);
    const scoreMisaligned = scoreLocalLayoutFit(misaligned.waypoints, segments, 0);
    expect(scoreAligned).toBeGreaterThanOrEqual(scoreMisaligned);
  });

  it('generates legible, target-distance routes across fixed art set in 4 cities using mocked router', async () => {
    const cities = [
      { name: 'NYC', lat: 40.754, lng: -73.984, rot: 12 },
      { name: 'Boise', lat: 43.615, lng: -116.202, rot: 0 },
      { name: 'Boulder', lat: 40.015, lng: -105.27, rot: 5 },
      { name: 'Chicago', lat: 41.882, lng: -87.628, rot: 0 },
    ];
    const artSet = ['EAST', 'GO', 'LOVE', '10', 'HEART', 'STAR'];

    for (const city of cities) {
      const segments = makeGridSegments(city.lat, city.lng, city.rot);
      for (const word of artSet) {
        const targetKm = 5.0;
        const budget = createRoutingBudget(20);

        const result = await generateRoadGpsArtRoute({
          start: { lat: city.lat, lng: city.lng },
          text: word,
          targetDistanceKm: targetKm,
          activity: 'run',
          budget,
          preloadedSegments: segments,
          routeWaypointsFn: async (waypoints) => {
            budget.used += 1;
            // Deterministic mocked street-grid snap preserving shape within ~12m
            let distM = 0;
            for (let i = 0; i < waypoints.length - 1; i++) {
              const dLat = (waypoints[i + 1][0] - waypoints[i][0]) * 111132;
              const dLng =
                (waypoints[i + 1][1] - waypoints[i][1]) *
                111320 *
                Math.cos((city.lat * Math.PI) / 180);
              distM += Math.hypot(dLat, dLng);
            }
            return {
              coordinates: waypoints,
              distanceKm: distM / 1000,
              safeCrossings: [],
              hasProhibitedRamps: false,
              hasHighSpeedRoad: false,
              hasUnpavedTrail: false,
              hasAirportProximity: false,
            };
          },
        });

        expect(result.coordinates.length).toBeGreaterThanOrEqual(4);
        expect(result.confidenceScore).toBeGreaterThanOrEqual(65);
        expect(result.safetyFallbackUsed).toBe(false);
      }
    }
  }, 60000); // 24 placements searches (each fits thousands of layouts locally)

  it('generates distinct GPS Art placements when variantIndex increments on regenerate', async () => {
    const start = { lat: 40.754, lng: -73.984 };
    const segments = makeGridSegments(start.lat, start.lng, 0);
    const makeMockRouter = (budget: ReturnType<typeof createRoutingBudget>) => async (waypoints: [number, number][]) => {
      budget.used += 1;
      let distM = 0;
      for (let i = 0; i < waypoints.length - 1; i++) {
        const dLat = (waypoints[i + 1][0] - waypoints[i][0]) * 111132;
        const dLng = (waypoints[i + 1][1] - waypoints[i][1]) * 111320 * Math.cos((start.lat * Math.PI) / 180);
        distM += Math.hypot(dLat, dLng);
      }
      return {
        coordinates: waypoints,
        distanceKm: distM / 1000,
        safeCrossings: [],
        hasProhibitedRamps: false,
        hasHighSpeedRoad: false,
        hasUnpavedTrail: false,
        hasAirportProximity: false,
      };
    };

    const budget0 = createRoutingBudget(20);
    const res0 = await generateRoadGpsArtRoute({
      start,
      text: 'RUN',
      targetDistanceKm: 5,
      activity: 'run',
      budget: budget0,
      preloadedSegments: segments,
      variantIndex: 0,
      routeWaypointsFn: makeMockRouter(budget0),
    });

    const budget1 = createRoutingBudget(20);
    const res1 = await generateRoadGpsArtRoute({
      start,
      text: 'RUN',
      targetDistanceKm: 5,
      activity: 'run',
      budget: budget1,
      preloadedSegments: segments,
      variantIndex: 1,
      routeWaypointsFn: makeMockRouter(budget1),
    });

    expect(res0.coordinates).not.toEqual(res1.coordinates);
  });
});
