/** Time & Pace goal helpers ("run 45 min at 10:30/mi" -> route distance). */

export const KM_PER_MI = 1.60934;

/** Distance in km covered in `totalMinutes` at `paceSecPerKm`. */
export function distanceFromTimeGoalKm(totalMinutes: number, paceSecPerKm: number): number {
  if (!(totalMinutes > 0) || !(paceSecPerKm > 0)) return 0;
  return (totalMinutes * 60) / paceSecPerKm;
}

/** "10:30" per mile/km -> seconds per km. */
export function paceToSecPerKm(min: number, sec: number, unit: 'km' | 'mi'): number {
  const total = Math.max(0, min) * 60 + Math.max(0, Math.min(59, sec));
  return total / (unit === 'mi' ? KM_PER_MI : 1);
}

/** Average speed (mph or km/h) -> seconds per km. */
export function speedToSecPerKm(speed: number, unit: 'km' | 'mi'): number {
  const kmh = speed * (unit === 'mi' ? KM_PER_MI : 1);
  return kmh > 0 ? 3600 / kmh : 0;
}
