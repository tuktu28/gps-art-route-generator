import { describe, expect, it } from 'vitest';
import {
  calculateTotalDistanceKm,
  eliminateSpursAndInAndOuts,
  enforceDistanceTolerance,
  minimizeMicroTurns,
} from '../routingEngine';

describe('routing geometry cleanup and distance enforcement (R1, R9, C-8)', () => {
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
});
