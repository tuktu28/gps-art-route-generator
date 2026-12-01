/**
 * How far a generated route may land from the requested distance.
 *
 * Shorter routes get a tighter window:
 *   3.1 mi  -> ±0.10 mi (3.0 – 3.2 mi)
 *   5 mi    -> ±0.18 mi
 *   10 mi+  -> ±5%      (9.5 – 10.5 mi at 10 mi)
 * Never tighter than ±0.1 mi: below that, real street grids can't be hit reliably.
 */
export const KM_PER_MILE = 1.60934;
const MIN_TOLERANCE_KM = 0.1 * KM_PER_MILE;

export function distanceToleranceFraction(targetDistanceKm: number): number {
  if (!(targetDistanceKm > 0)) return 0.05;
  const miles = targetDistanceKm / KM_PER_MILE;
  const pct = Math.min(0.05, Math.max(0.025, 0.02 + 0.003 * miles));
  const toleranceKm = Math.max(MIN_TOLERANCE_KM, pct * targetDistanceKm);
  return toleranceKm / targetDistanceKm;
}

/** [min, max] allowed distance in km for a target. */
export function distanceWindowKm(targetDistanceKm: number): [number, number] {
  const f = distanceToleranceFraction(targetDistanceKm);
  return [targetDistanceKm * (1 - f), targetDistanceKm * (1 + f)];
}
