import { buildPostpassUnpavedSql, postpassToOverpassElements, queryPostpass } from './net/postpass';
import { isLikelyPavedBikePath } from './roadPolicy';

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
  /** Road bike: untagged paths that MIGHT be unpaved (lower the score; never reject). */
  soft?: UnpavedIndex;
}

const UNPAVED_RE =
  /^(unpaved|dirt|dirt\/sand|gravel|fine_gravel|crushed_limestone|limestone|compacted|ground|earth|soil|clay|sand|mud|grass|turf|woodchips?|bark|pebblestone|rocks?|grass_paver)$/;
const PAVED_RE = /^(paved|asphalt|concrete|concrete:plates|concrete:lanes|paving_stones|sett|chipseal|metal|wood)$/;

/**
 * 'hard' = known dirt (tagged unpaved surface, graded track, bad smoothness, MTB / hiking scale,
 *          untagged track / bridleway) → road bike never rides it.
 * 'soft' = untagged path that is not a likely paved bike path → allowed, but ranked down.
 * null   = paved, or a likely paved multi-use path (e.g. `path` + `bicycle=designated`).
 */
export function classifyUnpaved(tags: Record<string, string | null> = {}): 'hard' | 'soft' | null {
  const t: Record<string, string> = {};
  for (const [k, v] of Object.entries(tags)) if (v !== null && v !== undefined) t[k] = String(v);
  const hwy = (t.highway || '').toLowerCase();
  const surface = (t.surface || '').toLowerCase();
  if (surface && UNPAVED_RE.test(surface)) return 'hard';
  if (/^grade[2-5]$/.test((t.tracktype || '').toLowerCase())) return 'hard';
  if (/^(bad|very_bad|horrible|very_horrible|impassable)$/.test((t.smoothness || '').toLowerCase())) return 'hard';
  if (t['mtb:scale'] || t.sac_scale) return 'hard';
  if (surface && PAVED_RE.test(surface)) return null;
  if (hwy === 'track' || hwy === 'bridleway') return 'hard';
  if (/^(path|footway)$/.test(hwy)) return isLikelyPavedBikePath(t) ? null : 'soft';
  return null;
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
  const r = Math.min(12, Math.max(1, radiusKm));
  const key = `${center.lat.toFixed(3)}_${center.lng.toFixed(3)}_${Math.round(r * 2)}`;
  const hit = loaded.find((l) => l.key === key);
  if (hit) return hit.index;
  const pending = inFlight.get(key);
  if (pending) return pending;

  const p = (async () => {
    const fc = await queryPostpass(buildPostpassUnpavedSql(center, r), { timeoutMs: 10000 });
    if (!fc) return null;
    const dLat = r / 111.32;
    const dLng = r / (111.32 * Math.max(0.2, Math.cos((center.lat * Math.PI) / 180)));
    const bbox: [number, number, number, number] = [
      center.lat - dLat,
      center.lng - dLng,
      center.lat + dLat,
      center.lng + dLng,
    ];
    const els = postpassToOverpassElements(fc);
    const index = buildUnpavedIndex(
      els.filter((e) => classifyUnpaved(e.tags) === 'hard'),
      bbox
    );
    index.soft = buildUnpavedIndex(
      els.filter((e) => classifyUnpaved(e.tags) === 'soft'),
      bbox
    );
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

const insideBox = (bb: [number, number, number, number], [lat, lng]: Pt) =>
  lat >= bb[0] && lat <= bb[2] && lng >= bb[1] && lng <= bb[3];

/**
 * The loaded index around this route's start. Long rides can run past the downloaded area: the
 * part inside is still checked (it used to skip the whole route), see unpavedIndexCoverage.
 */
export function getUnpavedIndexFor(coords: Pt[]): UnpavedIndex | null {
  if (coords.length === 0) return null;
  // Share by LENGTH (every ~100 m), not by vertex count: a simplified route has few vertices,
  // so a long straight leg used to count as one point
  const samples: Pt[] = [coords[0]];
  for (let i = 1; i < coords.length; i++) {
    const [x, y] = toXY(coords[i - 1], coords[i]);
    const n = Math.max(1, Math.ceil(Math.hypot(x, y) / 100));
    for (let k = 1; k <= n; k++) {
      const t = k / n;
      samples.push([coords[i - 1][0] + (coords[i][0] - coords[i - 1][0]) * t, coords[i - 1][1] + (coords[i][1] - coords[i - 1][1]) * t]);
    }
  }
  for (const { index } of loaded) {
    if (!insideBox(index.bbox, coords[0])) continue;
    const inside = samples.filter((p) => insideBox(index.bbox, p)).length;
    if (inside / samples.length >= 0.5) return index;
  }
  return null;
}

/** Share (0–1) of the route (or its first `withinKm`) inside the downloaded unpaved-path area. */
export function unpavedIndexCoverage(coords: Pt[], withinKm?: number): number {
  const idx = getUnpavedIndexFor(coords);
  if (!idx || coords.length === 0) return 0;
  let pts = coords;
  if (withinKm && withinKm > 0) {
    let acc = 0;
    let end = coords.length;
    for (let i = 1; i < coords.length; i++) {
      const [x, y] = toXY(coords[i - 1], coords[i]);
      acc += Math.hypot(x, y);
      if (acc > withinKm * 1000 + 60) {
        end = i + 1;
        break;
      }
    }
    pts = coords.slice(0, end);
  }
  return pts.filter((p) => insideBox(idx.bbox, p)).length / pts.length;
}
