import { buildPostpassUnpavedSql, postpassToOverpassElements, queryPostpass } from './net/postpass';

/**
 * Road-bike surface check that does NOT depend on Overpass.
 *
 * Once per generation, the unpaved ways around the start (tagged dirt/gravel/…, or paths/tracks
 * with no paved surface) are downloaded from Postpass. Every candidate route is then checked
 * locally: a stretch counts as unpaved when the route runs ALONG one of those ways (within ~5 m
 * and in the same direction) for 60 m or more. Crossing a dirt path, or a dirt path running
 * beside a road, does not count.
 */

type Pt = [number, number];
export interface Seg {
  a: Pt;
  b: Pt;
  name?: string;
  tags?: Record<string, string>;
}

export interface UnpavedIndex {
  bbox: [number, number, number, number]; // minLat, minLng, maxLat, maxLng
  cells: Map<string, Seg[]>;
  segCount: number;
}

export const CELL_DEG = 0.002; // ~200 m

/** Generic line index (same structure for unpaved paths, busy roads, parking aisles, …). */
export type LineIndex = UnpavedIndex;

export function buildUnpavedIndex(elements: any[], bbox: [number, number, number, number]): UnpavedIndex {
  const cells = new Map<string, Seg[]>();
  let segCount = 0;
  for (const el of elements) {
    if (el?.type !== 'way' || !Array.isArray(el.geometry)) continue;
    const pts: Pt[] = el.geometry
      .filter((g: any) => Number.isFinite(g?.lat) && Number.isFinite(g?.lon))
      .map((g: any) => [g.lat, g.lon] as Pt);
    for (let i = 1; i < pts.length; i++) {
      const seg: Seg = { a: pts[i - 1], b: pts[i], name: el.tags?.name, tags: el.tags };
      segCount++;
      const la0 = Math.floor(Math.min(seg.a[0], seg.b[0]) / CELL_DEG);
      const la1 = Math.floor(Math.max(seg.a[0], seg.b[0]) / CELL_DEG);
      const ln0 = Math.floor(Math.min(seg.a[1], seg.b[1]) / CELL_DEG);
      const ln1 = Math.floor(Math.max(seg.a[1], seg.b[1]) / CELL_DEG);
      for (let x = la0; x <= la1; x++) {
        for (let y = ln0; y <= ln1; y++) {
          const k = `${x}:${y}`;
          const list = cells.get(k);
          if (list) list.push(seg);
          else cells.set(k, [seg]);
        }
      }
    }
  }
  return { bbox, cells, segCount };
}

export function toXY(origin: Pt, p: Pt): [number, number] {
  const kx = 111320 * Math.cos((origin[0] * Math.PI) / 180);
  return [(p[1] - origin[1]) * kx, (p[0] - origin[0]) * 111320];
}

/** Distance (m) from p to segment, and the segment's unit direction (local metres). */
export function segDistance(p: Pt, s: Seg): { d: number; dir: [number, number] } {
  const [bx, by] = toXY(s.a, s.b);
  const [px, py] = toXY(s.a, p);
  const len2 = bx * bx + by * by;
  const t = len2 > 0 ? Math.max(0, Math.min(1, (px * bx + py * by) / len2)) : 0;
  const dx = px - t * bx;
  const dy = py - t * by;
  const len = Math.sqrt(len2) || 1;
  return { d: Math.hypot(dx, dy), dir: [bx / len, by / len] };
}

export interface UnpavedMatch {
  found: boolean;
  points: Pt[];
  names: string[];
  longestRunM: number;
  /** Total metres of qualifying runs (each >= minRunM). */
  totalM: number;
}

export function findUnpavedAlongRoute(
  index: UnpavedIndex,
  coords: Pt[],
  opts: { maxDistM?: number; maxAngleDeg?: number; minRunM?: number; withinKm?: number } = {}
): UnpavedMatch {
  // 5 m: a route ON a path follows it within a few metres; a sidewalk path beside the road is 8-15 m away
  const maxDist = opts.maxDistM ?? 5;
  const cosMax = Math.cos(((opts.maxAngleDeg ?? 30) * Math.PI) / 180);
  const minRun = opts.minRunM ?? 60;
  const limitM = opts.withinKm && opts.withinKm > 0 ? opts.withinKm * 1000 + 60 : Infinity;

  const points: Pt[] = [];
  const names = new Set<string>();
  let longest = 0;
  let totalM = 0;
  let run = 0;
  let runStart: Pt | null = null;
  let runName: string | undefined;
  let travelled = 0;

  const close = (end: Pt) => {
    if (run >= minRun && runStart) {
      totalM += run;
      points.push([(runStart[0] + end[0]) / 2, (runStart[1] + end[1]) / 2]);
      if (runName) names.add(runName);
    }
    longest = Math.max(longest, run);
    run = 0;
    runStart = null;
    runName = undefined;
  };

  for (let i = 1; i < coords.length && travelled <= limitM; i++) {
    const a = coords[i - 1];
    const b = coords[i];
    const [vx, vy] = toXY(a, b);
    const segLen = Math.hypot(vx, vy);
    if (segLen < 0.5) continue;
    const ux = vx / segLen;
    const uy = vy / segLen;
    const steps = Math.max(1, Math.ceil(segLen / 10));
    for (let k = 0; k < steps; k++) {
      const t = (k + 0.5) / steps;
      const p: Pt = [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
      const stepLen = segLen / steps;
      travelled += stepLen;
      let hit: Seg | null = null;
      const cx = Math.floor(p[0] / CELL_DEG);
      const cy = Math.floor(p[1] / CELL_DEG);
      for (let dx = -1; dx <= 1 && !hit; dx++) {
        for (let dy = -1; dy <= 1 && !hit; dy++) {
          for (const s of index.cells.get(`${cx + dx}:${cy + dy}`) || []) {
            const { d, dir } = segDistance(p, s);
            if (d > maxDist) continue;
            const cos = Math.abs(dir[0] * ux + dir[1] * uy); // either travel direction
            if (cos >= cosMax) {
              hit = s;
              break;
            }
          }
        }
      }
      if (hit) {
        if (!runStart) runStart = p;
        run += stepLen;
        runName = runName || hit.name;
      } else if (run > 0) {
        close(p);
      }
    }
  }
  if (run > 0) close(coords[coords.length - 1]);
  return { found: points.length > 0, points, names: [...names], longestRunM: longest, totalM };
}

// ---------------------------------------------------------------------------
// Area cache: one download per area, reused by every candidate and the final check.
// ---------------------------------------------------------------------------
const loaded: { key: string; index: UnpavedIndex }[] = [];
const inFlight = new Map<string, Promise<UnpavedIndex | null>>();

export function resetSurfaceIndexForTests(): void {
  loaded.length = 0;
  inFlight.clear();
}

export async function ensureUnpavedIndex(
  center: { lat: number; lng: number },
  radiusKm: number
): Promise<UnpavedIndex | null> {
  const r = Math.min(15, Math.max(1, radiusKm));
  const key = `${center.lat.toFixed(3)}_${center.lng.toFixed(3)}_${Math.round(r * 2)}`;
  const hit = loaded.find((l) => l.key === key);
  if (hit) return hit.index;
  const pending = inFlight.get(key);
  if (pending) return pending;

  const p = (async () => {
    const fc = await queryPostpass(buildPostpassUnpavedSql(center, r), { timeoutMs: 15000 });
    if (!fc) return null;
    const dLat = r / 111.32;
    const dLng = r / (111.32 * Math.max(0.2, Math.cos((center.lat * Math.PI) / 180)));
    const index = buildUnpavedIndex(postpassToOverpassElements(fc), [
      center.lat - dLat,
      center.lng - dLng,
      center.lat + dLat,
      center.lng + dLng,
    ]);
    loaded.unshift({ key, index });
    if (loaded.length > 4) loaded.pop();
    return index;
  })();
  inFlight.set(key, p);
  try {
    return await p;
  } finally {
    inFlight.delete(key);
  }
}

/** A loaded index that covers every point of the route (or null: surfaces unknown here). */
/** Segments whose grid cells touch the box around a and b (expanded by one cell). */
export function segmentsNear(index: LineIndex, a: Pt, b: Pt): Seg[] {
  const out = new Set<Seg>();
  const la0 = Math.floor(Math.min(a[0], b[0]) / CELL_DEG) - 1;
  const la1 = Math.floor(Math.max(a[0], b[0]) / CELL_DEG) + 1;
  const ln0 = Math.floor(Math.min(a[1], b[1]) / CELL_DEG) - 1;
  const ln1 = Math.floor(Math.max(a[1], b[1]) / CELL_DEG) + 1;
  for (let x = la0; x <= la1; x++) {
    for (let y = ln0; y <= ln1; y++) {
      for (const sg of index.cells.get(`${x}:${y}`) || []) out.add(sg);
    }
  }
  return [...out];
}

export function getUnpavedIndexFor(coords: Pt[]): UnpavedIndex | null {
  if (coords.length === 0) return null;
  for (const { index } of loaded) {
    const [a, b, c, d] = index.bbox;
    if (coords.every(([lat, lng]) => lat >= a && lat <= c && lng >= b && lng <= d)) return index;
  }
  return null;
}
