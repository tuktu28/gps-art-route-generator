import { SafeCrossing } from '../types/route';
import { postpassEnvelope, postpassToOverpassElements, queryPostpass } from './net/postpass';
import { isBusyRoadForCrossing, isHighwayClassRoad, isMajorRoadForRunning, isTrueTrafficSignal, SafeCrossingNode } from './roadPolicy';
import {
  buildUnpavedIndex as buildLineIndex,
  findUnpavedAlongRoute as alongRoute,
  LineIndex,
  segDistance,
  segmentsNear,
  toXY,
} from './surfaceIndex';

/**
 * Street-safety context for Run / Road Bike that does NOT depend on Overpass (Postpass, free):
 *  - busy roads (tertiary and up, 30 mph+, 3+ lanes) incl. bridge / tunnel tags
 *  - real traffic signals and all-way stops
 *  - parking aisles and drive-throughs
 *  - pedestrian bridges / underpasses (grade-separated crossings)
 * Downloaded once per generation, then every candidate is checked locally.
 */

type Pt = [number, number];

export interface AreaContext {
  bbox: [number, number, number, number];
  busy: LineIndex;
  /** Busy roads with NO bike lane / track (what road bikes should avoid). */
  busyNoBikeLane: LineIndex;
  /** Highways, ramps, trunk / primary roads and 4+ lane roads (runs never run along these). */
  major: LineIndex;
  /** Industrial land, quarries, construction sites, landfills: polygons + their edges. */
  industrial: { polys: { bbox: [number, number, number, number]; ring: Pt[] }[]; edges: LineIndex };
  /** Freeways, expressways and their ramps only. */
  highway: LineIndex;
  /** Marked crosswalks without signals (shown blue; still unprotected for runs). */
  marked: { lat: number; lng: number; name?: string }[];
  service: LineIndex;
  grade: LineIndex;
  signals: SafeCrossingNode[];
}

export function buildAreaContextSql(center: { lat: number; lng: number }, radiusKm: number, limit = 20000): string {
  const env = postpassEnvelope(center, radiusKm);
  const lineTags = `jsonb_build_object('highway',tags->>'highway','name',COALESCE(tags->>'name',tags->>'ref'),'lanes',tags->>'lanes','maxspeed',tags->>'maxspeed','bridge',tags->>'bridge','tunnel',tags->>'tunnel','service',tags->>'service','cycleway',tags->>'cycleway','cycleway:right',tags->>'cycleway:right','cycleway:left',tags->>'cycleway:left','cycleway:both',tags->>'cycleway:both')`;
  const simp = 'ST_SimplifyPreserveTopology(geom, 0.00002)';
  return `SELECT * FROM (
  SELECT 'busy' AS kind, osm_type, osm_id, ${lineTags} AS tags, ${simp} AS geom FROM postpass_line
  WHERE geom && ${env} AND (
    tags->>'highway' IN ('motorway','motorway_link','trunk','trunk_link','primary','primary_link','secondary','secondary_link','tertiary','tertiary_link')
    OR (tags->>'highway' IN ('residential','unclassified','road') AND (tags ? 'lanes' OR tags ? 'maxspeed')))
  UNION ALL
  SELECT 'service' AS kind, osm_type, osm_id, ${lineTags} AS tags, ${simp} AS geom FROM postpass_line
  WHERE geom && ${env} AND tags->>'highway' = 'service' AND tags->>'service' IN ('parking_aisle','drive-through')
  UNION ALL
  SELECT 'grade' AS kind, osm_type, osm_id, ${lineTags} AS tags, ${simp} AS geom FROM postpass_line
  WHERE geom && ${env} AND tags->>'highway' IN ('footway','path','cycleway','pedestrian','steps','bridleway')
    AND ((tags ? 'bridge' AND tags->>'bridge' <> 'no') OR (tags ? 'tunnel' AND tags->>'tunnel' <> 'no'))
  UNION ALL
  SELECT 'signal' AS kind, osm_type, osm_id, jsonb_build_object('highway',tags->>'highway','crossing',tags->>'crossing','crossing:signals',tags->>'crossing:signals','traffic_signals',tags->>'traffic_signals','flashing_lights',tags->>'flashing_lights','stop',tags->>'stop','name',tags->>'name') AS tags, geom FROM postpass_point
  WHERE geom && ${env} AND (tags->>'highway' IN ('traffic_signals','stop') OR tags->>'crossing' IN ('traffic_signals','marked','zebra','uncontrolled') OR tags->>'crossing:signals' = 'yes')
  UNION ALL
  SELECT 'industrial' AS kind, osm_type, osm_id, jsonb_build_object('landuse',tags->>'landuse','man_made',tags->>'man_made','name',tags->>'name') AS tags,
    ST_SimplifyPreserveTopology(geom, 0.00008) AS geom FROM postpass_polygon
  WHERE geom && ${env} AND (tags->>'landuse' IN ('industrial','quarry','construction','landfill','brownfield','depot') OR tags->>'man_made' = 'works')
) AS c
LIMIT ${limit}`;
}

/** A painted lane, a separated track, or a separately mapped bike path next to the road. */
export function hasBikeLane(tags: Record<string, string> = {}): boolean {
  const vals = [tags.cycleway, tags['cycleway:right'], tags['cycleway:left'], tags['cycleway:both']]
    .filter(Boolean)
    .map((v) => String(v).toLowerCase());
  return vals.some((v) => /^(lane|track|separate|buffered_lane|opposite_lane|opposite_track)$/.test(v));
}

const clean = (tags: Record<string, any> = {}): Record<string, string> => {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(tags)) if (v !== null && v !== undefined) out[k] = String(v);
  return out;
};

export function buildAreaContext(elements: any[], bbox: [number, number, number, number]): AreaContext {
  const busy: any[] = [];
  const service: any[] = [];
  const grade: any[] = [];
  const signals: SafeCrossingNode[] = [];
  const marked: { lat: number; lng: number; name?: string }[] = [];
  const industrialAreas: any[] = [];
  for (const raw of elements) {
    const el = { ...raw, tags: clean(raw.tags) };
    if (el.kind === 'industrial' && el.type === 'area' && Array.isArray(el.geometry) && el.geometry.length >= 4) {
      industrialAreas.push(el);
      continue;
    }
    if (el.kind === 'busy' && (isBusyRoadForCrossing(el.tags) || isMajorRoadForRunning(el.tags))) busy.push(el);
    else if (el.kind === 'service') service.push(el);
    else if (el.kind === 'grade') grade.push(el);
    else if (el.kind === 'signal' && el.type === 'node') {
      const t = el.tags;
      const allWayStop = t.highway === 'stop' && (t.stop === 'all' || t.direction === 'all');
      if (isTrueTrafficSignal(t)) signals.push({ lat: el.lat, lng: el.lon, type: 'traffic_signals', name: t.name });
      else if (allWayStop) signals.push({ lat: el.lat, lng: el.lon, type: 'stop', name: t.name });
      else if (/^(marked|zebra|uncontrolled)$/.test(String(t.crossing || ''))) marked.push({ lat: el.lat, lng: el.lon, name: t.name });
    }
  }
  return {
    bbox,
    busy: buildLineIndex(busy, bbox),
    busyNoBikeLane: buildLineIndex(busy.filter((el) => !hasBikeLane(el.tags)), bbox),
    major: buildLineIndex(busy.filter((el) => isMajorRoadForRunning(el.tags)), bbox),
    highway: buildLineIndex(busy.filter((el) => isHighwayClassRoad(el.tags)), bbox),
    marked,
    service: buildLineIndex(service, bbox),
    grade: buildLineIndex(grade, bbox),
    signals,
    industrial: {
      polys: industrialAreas.map((el) => {
        const ring: Pt[] = el.geometry.map((g: any) => [g.lat, g.lon] as Pt);
        const lats = ring.map((p) => p[0]);
        const lngs = ring.map((p) => p[1]);
        return { ring, bbox: [Math.min(...lats), Math.min(...lngs), Math.max(...lats), Math.max(...lngs)] as [number, number, number, number] };
      }),
      edges: buildLineIndex(industrialAreas.map((el) => ({ ...el, type: 'way' })), bbox),
    },
  };
}

function insideRing(p: Pt, ring: Pt[]): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [yi, xi] = ring[i];
    const [yj, xj] = ring[j];
    if (yi > p[0] !== yj > p[0] && p[1] < ((xj - xi) * (p[0] - yi)) / (yj - yi || 1e-12) + xi) inside = !inside;
  }
  return inside;
}

/**
 * Share (0–1) of the route inside, or within 30 m of, industrial land / quarries / construction
 * sites / landfills (a road between two gravel yards counts, though the road itself isn't inside).
 */
export function industrialShare(ctx: AreaContext, coords: Pt[], withinKm?: number): number {
  if (!ctx.industrial || ctx.industrial.polys.length === 0 || coords.length < 2) return 0;
  let total = 0;
  let hit = 0;
  const limitM = withinKm && withinKm > 0 ? withinKm * 1000 : Infinity;
  for (let i = 1; i < coords.length && total < limitM; i++) {
    const a = coords[i - 1];
    const b = coords[i];
    const len = distM(a, b);
    if (len <= 0) continue;
    const n = Math.max(1, Math.ceil(len / 25));
    for (let k = 0; k < n; k++) {
      const t = (k + 0.5) / n;
      const p: Pt = [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
      const piece = len / n;
      total += piece;
      let near = ctx.industrial.polys.some(
        (pg) => p[0] >= pg.bbox[0] && p[0] <= pg.bbox[2] && p[1] >= pg.bbox[1] && p[1] <= pg.bbox[3] && insideRing(p, pg.ring)
      );
      if (!near) {
        for (const sg of segmentsNear(ctx.industrial.edges, p, p)) {
          if (segDistance(p, sg).d <= 30) {
            near = true;
            break;
          }
        }
      }
      if (near) hit += piece;
    }
  }
  return total > 0 ? hit / total : 0;
}

const distM = (a: Pt, b: Pt) => {
  const [x, y] = toXY(a, b);
  return Math.hypot(x, y);
};

/** Point `offsetM` metres before/after position (segment i, fraction t) along the route. */
function pointAlong(coords: Pt[], cum: number[], i: number, t: number, offsetM: number): Pt {
  const target = cum[i] + t * (cum[i + 1] - cum[i]) + offsetM;
  if (target <= 0) return coords[0];
  if (target >= cum[cum.length - 1]) return coords[coords.length - 1];
  let k = 0;
  while (k < cum.length - 2 && cum[k + 1] < target) k++;
  const f = (target - cum[k]) / Math.max(1e-9, cum[k + 1] - cum[k]);
  return [coords[k][0] + (coords[k + 1][0] - coords[k][0]) * f, coords[k][1] + (coords[k + 1][1] - coords[k][1]) * f];
}

/**
 * At-grade crossings of busy roads, found geometrically (the route line crosses the road line).
 * Protected = real traffic signal or all-way stop within 25 m. Skipped: road on a bridge / in a
 * tunnel, route on a pedestrian bridge / underpass, or the route just running along the road.
 */
export function detectCrossingsGeometric(ctx: AreaContext, coords: Pt[], withinKm?: number): SafeCrossing[] {
  const cum: number[] = [0];
  for (let i = 1; i < coords.length; i++) cum.push(cum[i - 1] + distM(coords[i - 1], coords[i]));
  const limitM = withinKm && withinKm > 0 ? withinKm * 1000 + 60 : Infinity;
  const out: SafeCrossing[] = [];
  const cos25 = Math.cos((25 * Math.PI) / 180);

  for (let i = 1; i < coords.length; i++) {
    if (cum[i - 1] > limitM) break;
    const a = coords[i - 1];
    const b = coords[i];
    const [bx, by] = toXY(a, b);
    const rLen = Math.hypot(bx, by);
    if (rLen < 0.5) continue;
    for (const s of segmentsNear(ctx.busy, a, b)) {
      const t = s.tags || {};
      if ((t.bridge && t.bridge !== 'no') || (t.tunnel && t.tunnel !== 'no')) continue;
      if (t.highway === 'motorway') continue; // never crossed at grade (the route must use a bridge / underpass)
      const [px, py] = toXY(a, s.a);
      const [qx, qy] = toXY(a, s.b);
      const sx = qx - px;
      const sy = qy - py;
      const sLen = Math.hypot(sx, sy);
      if (sLen < 0.5) continue;
      if (Math.abs((bx * sx + by * sy) / (rLen * sLen)) > cos25) continue; // running along, not across
      const den = bx * sy - by * sx;
      if (Math.abs(den) < 1e-9) continue;
      const tr = (px * sy - py * sx) / den; // along route segment
      const ts = (px * by - py * bx) / den; // along road segment
      if (tr < 0 || tr > 1 || ts < 0 || ts > 1) continue;
      const X: Pt = [a[0] + (b[0] - a[0]) * tr, a[1] + (b[1] - a[1]) * tr];

      // Must really get to the other side (20 m before vs after, >2 m off the road line)
      const side = (p: Pt) => {
        const [x, y] = toXY(s.a, p);
        const [ex, ey] = toXY(s.a, s.b);
        return (ex * y - ey * x) / Math.max(1e-9, Math.hypot(ex, ey));
      };
      const before = side(pointAlong(coords, cum, i - 1, tr, -20));
      const after = side(pointAlong(coords, cum, i - 1, tr, 20));
      if (!(before * after < 0 && Math.abs(before) > 2 && Math.abs(after) > 2)) continue;

      // Pedestrian bridge / underpass carrying the route over / under the road
      const g = alongRoute(ctx.grade, [pointAlong(coords, cum, i - 1, tr, -12), pointAlong(coords, cum, i - 1, tr, 12)], {
        maxDistM: 8,
        maxAngleDeg: 35,
        minRunM: 4,
      });
      if (g.found) continue;

      if (out.some((c) => distM([c.lat, c.lng], X) <= 35)) continue; // dual carriageway = one crossing

      let prot: SafeCrossingNode | null = null;
      let best = 25;
      for (const sn of ctx.signals) {
        const d = distM(X, [sn.lat, sn.lng]);
        if (d <= best) {
          best = d;
          prot = sn;
        }
      }
      const roadName = t.name || 'Main Road';
      // No signal: a marked crosswalk within 15 m is shown as such (still unprotected for runs)
      const mark = prot ? null : ctx.marked.find((m) => distM(X, [m.lat, m.lng]) <= 15) || null;
      out.push(
        prot
          ? { lat: prot.lat, lng: prot.lng, type: prot.type, name: prot.name || `${roadName} Protected Crossing`, roadName }
          : mark
          ? { lat: mark.lat, lng: mark.lng, type: 'marked_crossing', name: `${roadName} Marked Crosswalk`, roadName }
          : { lat: X[0], lng: X[1], type: 'uncontrolled', name: `${roadName} Uncontrolled Crossing`, roadName }
      );
    }
  }
  return out;
}

/** Metres of the route running along a highway, ramp, trunk / primary road or 4+ lane road. */
export function majorRoadMetres(ctx: AreaContext, coords: Pt[], withinKm?: number): number {
  return alongRoute(ctx.major, coords, { maxDistM: 26, maxAngleDeg: 20, minRunM: 60, withinKm }).totalM;
}

/** Metres of the route along a freeway / expressway or one of its ramps. */
export function highwayRoadMetres(ctx: AreaContext, coords: Pt[], withinKm?: number): number {
  return alongRoute(ctx.highway, coords, { maxDistM: 22, maxAngleDeg: 25, minRunM: 40, withinKm }).totalM;
}

/** Metres of the route spent in parking-lot aisles / drive-throughs. */
export function parkingLotMetres(ctx: AreaContext, coords: Pt[], withinKm?: number): number {
  return alongRoute(ctx.service, coords, { maxDistM: 8, maxAngleDeg: 35, minRunM: 30, withinKm }).totalM;
}

/**
 * Metres of the route running along a busy road (on it, or on its sidewalk ~10–15 m away).
 * excludeBikeLanes: road bikes don't mind busy roads that have a bike lane / track.
 */
export function busyRoadMetres(ctx: AreaContext, coords: Pt[], withinKm?: number, excludeBikeLanes = false): number {
  const index = excludeBikeLanes ? ctx.busyNoBikeLane : ctx.busy;
  // 26 m: on a wide arterial the separately mapped sidewalk sits 15–25 m from the centreline
  return alongRoute(index, coords, { maxDistM: 26, maxAngleDeg: 20, minRunM: 100, withinKm }).totalM;
}

// ---------------------------------------------------------------------------
const loaded: { key: string; ctx: AreaContext }[] = [];
const inFlight = new Map<string, Promise<AreaContext | null>>();

export function resetAreaContextForTests(): void {
  loaded.length = 0;
  inFlight.clear();
}

export async function ensureAreaContext(center: { lat: number; lng: number }, radiusKm: number): Promise<AreaContext | null> {
  const r = Math.min(12, Math.max(1, radiusKm));
  const key = `${center.lat.toFixed(3)}_${center.lng.toFixed(3)}_${Math.round(r * 2)}`;
  const hit = loaded.find((l) => l.key === key);
  if (hit) return hit.ctx;
  const pending = inFlight.get(key);
  if (pending) return pending;
  const p = (async () => {
    const fc = await queryPostpass(buildAreaContextSql(center, r), { timeoutMs: 10000 });
    if (!fc) return null;
    const dLat = r / 111.32;
    const dLng = r / (111.32 * Math.max(0.2, Math.cos((center.lat * Math.PI) / 180)));
    const ctx = buildAreaContext(postpassToOverpassElements(fc), [
      center.lat - dLat,
      center.lng - dLng,
      center.lat + dLat,
      center.lng + dLng,
    ]);
    loaded.unshift({ key, ctx });
    if (loaded.length > 4) loaded.pop();
    return ctx;
  })();
  inFlight.set(key, p);
  try {
    return await p;
  } finally {
    inFlight.delete(key);
  }
}

/** A loaded context covering the route (all points, or the first `withinKm` of it). */
export function getAreaContextFor(coords: Pt[], withinKm?: number): AreaContext | null {
  if (coords.length === 0) return null;
  let pts = coords;
  if (withinKm && withinKm > 0) {
    let acc = 0;
    let end = coords.length;
    for (let i = 1; i < coords.length; i++) {
      acc += distM(coords[i - 1], coords[i]);
      if (acc > withinKm * 1000 + 60) {
        end = i + 1;
        break;
      }
    }
    pts = coords.slice(0, end);
  }
  // Long routes can run past the downloaded area: use it for the part it covers (it used to be
  // skipped entirely, so 20 mi rides got no crossing / busy-road checks at all)
  for (const { ctx } of loaded) {
    const [a, b, c, d] = ctx.bbox;
    const inside = (p: Pt) => p[0] >= a && p[0] <= c && p[1] >= b && p[1] <= d;
    if (!inside(pts[0])) continue;
    if (pts.filter(inside).length / pts.length >= 0.5) return ctx;
  }
  return null;
}

/** A loaded context whose area contains this point (e.g. the start pin). */
export function getAreaContextNear(p: { lat: number; lng: number }): AreaContext | null {
  for (const { ctx } of loaded) {
    const [a, b, c, d] = ctx.bbox;
    if (p.lat >= a && p.lat <= c && p.lng >= b && p.lng <= d) return ctx;
  }
  return null;
}

/** Is p on industrial land / a quarry / construction site (inside one of the polygons)? */
export function pointInIndustrial(ctx: AreaContext, p: Pt): boolean {
  if (!ctx.industrial) return false;
  for (const poly of ctx.industrial.polys) {
    const [s, w, n, e] = poly.bbox;
    if (p[0] < s || p[0] > n || p[1] < w || p[1] > e) continue;
    if (insideRing(p, poly.ring)) return true;
  }
  return false;
}
