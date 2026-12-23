/**
 * Street-network planner (update 25) for Run and Road Bike Loops / Out & Backs.
 *
 * Until now these were built by picking a few corner points and asking the public street router
 * (OSRM) to join them. That router doesn't know what Wayline wants: its bike profile happily
 * rides singletrack, its foot profile walks along busy arterials, and every resize to hit the
 * distance costs more requests (~1 per second), so loops ran out of time and missed the distance.
 *
 * Now the street network around the pin is downloaded once (Postpass, free, same source as the
 * rest of the app) and the route is planned here:
 *   - Road Bike: the network holds ONLY paved streets and paved bike paths (no tracks, no
 *     untagged or dirt paths, no freeways), one-way streets respected → it cannot ride dirt.
 *   - Run: no freeways, ramps or private roads; greenways / paths preferred; busy arterials,
 *     industrial land and unsignalized busy crossings cost extra.
 *   - The distance is hit directly (the length is known while planning), it takes no routing
 *     requests, and every Regenerate picks different corners (seeded per click).
 */
import { classifyOsmWayTags } from './roadPolicy';
import { classifyUnpaved } from './surfaceIndex';
import { postpassEnvelope, postpassToOverpassElements, queryPostpass } from './net/postpass';
import type { AreaContext } from './areaContext';
import { pointInIndustrial } from './areaContext';
import { buildTrailGraph, distM, type Pt, type TrailGraph, type TrailLine } from './trailGraph';

export type NetActivity = 'run' | 'road_bike';

/** Download radius (km) for a route of this length. */
export function networkRadiusKm(activity: NetActivity, targetKm: number): number {
  return activity === 'run' ? Math.min(6, Math.max(1.5, targetKm * 0.33)) : Math.min(10, Math.max(3, targetKm * 0.3));
}

/** Road bike over 5 km radius: residential streets are left out (data size); the pin connects. */
export function includesResidential(activity: NetActivity, radiusKm: number): boolean {
  return activity === 'run' || radiusKm <= 5;
}

export function buildNetworkSql(center: { lat: number; lng: number }, radiusKm: number, activity: NetActivity): string {
  const env = postpassEnvelope(center, radiusKm);
  const pt = `ST_SetSRID(ST_MakePoint(${center.lng.toFixed(6)},${center.lat.toFixed(6)}),4326)`;
  const res = includesResidential(activity, radiusKm) ? `,'residential','living_street'` : '';
  const classes =
    activity === 'run'
      ? `'primary','secondary','tertiary','unclassified','residential','living_street','pedestrian','service','footway','path','cycleway','track'`
      : `'primary','secondary','tertiary','unclassified','cycleway','path','footway'${res}`;
  // geometry NOT simplified: shared nodes (junctions) must keep their exact coordinates
  return `SELECT osm_type, osm_id, 'network' AS src, jsonb_build_object('highway', tags->>'highway', 'service', tags->>'service',
    'footway', tags->>'footway', 'foot', tags->>'foot', 'bicycle', tags->>'bicycle', 'access', tags->>'access',
    'surface', tags->>'surface', 'tracktype', tags->>'tracktype', 'smoothness', tags->>'smoothness',
    'mtb:scale', tags->>'mtb:scale', 'sac_scale', tags->>'sac_scale', 'oneway', tags->>'oneway',
    'oneway:bicycle', tags->>'oneway:bicycle', 'cycleway', tags->>'cycleway', 'cycleway:right', tags->>'cycleway:right',
    'cycleway:left', tags->>'cycleway:left', 'cycleway:both', tags->>'cycleway:both', 'maxspeed', tags->>'maxspeed',
    'sidewalk', tags->>'sidewalk', 'name', tags->>'name') AS tags, geom
FROM postpass_line
WHERE geom && ${env} AND tags->>'highway' IN (${classes})
  AND COALESCE(tags->>'access','') NOT IN ('private','no')
  AND COALESCE(tags->>'footway','') NOT IN ('sidewalk','crossing')${
    activity === 'road_bike'
      ? `
  AND (tags->>'highway' NOT IN ('path','footway') OR tags->>'bicycle' IN ('designated','yes'))`
      : ''
  }
ORDER BY geom <-> ${pt}
LIMIT 20000`;
}

const GREEN_NAME = /\b(greenbelt|greenway|river ?walk|bikeway|bike path|multi-?use|pathway|canal|rail trail)\b/i;
const hasBikeLane = (t: Record<string, string>) =>
  ['cycleway', 'cycleway:right', 'cycleway:left', 'cycleway:both'].some((k) => /^(lane|track|shared_lane|opposite_lane)$/.test(t[k] || ''));
const mph = (t: Record<string, string>) => {
  const m = /(\d+)\s*(mph)?/.exec(t.maxspeed || '');
  if (!m) return 0;
  return m[2] ? +m[1] : +m[1] / 1.609;
};

/** Cost multiplier for a way, or null = not part of this activity's network. */
export function wayCost(tags: Record<string, string>, activity: NetActivity): number | null {
  const hwy = tags.highway || '';
  const cls = classifyOsmWayTags(tags);
  if (cls.isMotorwayOrTrunk || /_link$/.test(hwy)) return null; // freeways and on/off-ramps never
  if (/^(parking_aisle|driveway|drive-through)$/.test(tags.service || '')) return null;
  if (activity === 'run') {
    if (tags.foot === 'no') return null;
    if (tags.footway === 'sidewalk' || tags.footway === 'crossing') return null; // the street carries them
    if (hwy === 'track') return cls.isUnpaved ? 1.2 : 1.1;
    if (/^(path|footway|cycleway|pedestrian)$/.test(hwy)) return GREEN_NAME.test(tags.name || '') ? 0.6 : 0.75;
    if (/^(residential|living_street)$/.test(hwy)) return 1;
    if (hwy === 'service') return 1.3;
    if (hwy === 'unclassified') return 1.1;
    const fast = mph(tags) >= 40 ? 1.4 : 1;
    if (hwy === 'tertiary') return 1.3 * fast;
    if (hwy === 'secondary') return 1.9 * fast;
    if (hwy === 'primary') return 2.6 * fast;
    return null;
  }
  // road bike: paved only
  if (tags.bicycle === 'no') return null;
  if (classifyUnpaved(tags) !== null) return null; // dirt, gravel, tracks, untagged trails
  if (/^(path|footway)$/.test(hwy)) {
    // paved multi-use path (classifyUnpaved already returned null: tagged paved or a designated bike path)
    if (tags.footway === 'sidewalk' || tags.footway === 'crossing') return null;
    if (!(tags.bicycle === 'designated' || tags.bicycle === 'yes' || GREEN_NAME.test(tags.name || ''))) return null;
    return 0.75;
  }
  if (hwy === 'cycleway') return 0.7;
  const lane = hasBikeLane(tags);
  const fast = mph(tags) >= 45 ? 1.4 : 1;
  if (/^(residential|living_street)$/.test(hwy)) return 1;
  if (hwy === 'unclassified') return 1.1;
  if (hwy === 'tertiary') return (lane ? 0.9 : 1.1) * fast;
  if (hwy === 'secondary') return (lane ? 1.05 : 1.4) * fast;
  if (hwy === 'primary') return (lane ? 1.3 : 1.9) * fast;
  return null;
}

/** One-way for a road bike: 1 forward, -1 reverse, 0 both. */
function onewayDir(tags: Record<string, string>, activity: NetActivity): 0 | 1 | -1 {
  if (activity !== 'road_bike') return 0;
  if (tags['oneway:bicycle'] === 'no') return 0;
  if (tags.oneway === 'yes' || tags.oneway === '1' || tags.oneway === 'true') return 1;
  if (tags.oneway === '-1' || tags.oneway === 'reverse') return -1;
  return 0;
}

const BUSY = /^(primary|secondary|tertiary)$/;

/**
 * Lines for the graph from Postpass features. Run: industrial land ×2.5; minor streets that
 * meet a busy street where there is no signal / marked crossing within 25 m get +120 m-equivalent
 * at that end (so crossing a busy road away from a signal costs ~ a 240 m detour).
 */
export function networkLinesFrom(
  elements: any[],
  activity: NetActivity,
  ctx: AreaContext | null,
  signals: { lat: number; lng: number }[] = []
): { lines: TrailLine[]; busyEnds: Map<string, boolean> } {
  const lines: (TrailLine & { busy: boolean })[] = [];
  for (const el of elements) {
    if (!Array.isArray(el.geometry) || el.geometry.length < 2) continue;
    const tags: Record<string, string> = {};
    for (const [k, v] of Object.entries(el.tags || {})) if (v !== null && v !== undefined) tags[k] = String(v);
    let cost = wayCost(tags, activity);
    if (cost === null) continue;
    let coords: Pt[] = el.geometry.map((g: any) => [g.lat, g.lon] as Pt);
    const dir = onewayDir(tags, activity);
    if (dir === -1) coords = coords.reverse();
    if (activity === 'run' && ctx && pointInIndustrial(ctx, coords[Math.floor(coords.length / 2)])) cost *= 2.5;
    lines.push({ coords, cost, oneway: dir !== 0, busy: BUSY.test(tags.highway || '') });
  }
  // vertices that lie on a busy street
  const key = (p: Pt) => `${p[0].toFixed(6)},${p[1].toFixed(6)}`;
  const busyEnds = new Map<string, boolean>();
  if (activity === 'run') {
    const busyV = new Set<string>();
    for (const l of lines) if (l.busy) for (const p of l.coords) busyV.add(key(p));
    const sigCell = new Map<string, { lat: number; lng: number }[]>();
    const cellOf = (lat: number, lng: number) => `${Math.floor(lat / 0.0005)}:${Math.floor(lng / 0.0005)}`;
    for (const s of signals) {
      const k = cellOf(s.lat, s.lng);
      const arr = sigCell.get(k) ?? [];
      arr.push(s);
      sigCell.set(k, arr);
    }
    const hasSignal = (p: Pt) => {
      const cy = Math.floor(p[0] / 0.0005);
      const cx = Math.floor(p[1] / 0.0005);
      for (let dy = -1; dy <= 1; dy++)
        for (let dx = -1; dx <= 1; dx++)
          for (const s of sigCell.get(`${cy + dy}:${cx + dx}`) ?? []) if (distM(p, [s.lat, s.lng]) <= 25) return true;
      return false;
    };
    for (const l of lines) {
      if (l.busy) continue;
      for (const p of [l.coords[0], l.coords[l.coords.length - 1]]) {
        const k = key(p);
        if (busyV.has(k) && !busyEnds.has(k)) busyEnds.set(k, !hasSignal(p));
      }
    }
  }
  return { lines, busyEnds };
}

/** Builds the graph and applies the unsignalized-busy-crossing cost to edges ending there. */
export function buildNetworkGraph(lines: TrailLine[], busyEnds: Map<string, boolean>): TrailGraph {
  const g = buildTrailGraph(lines, 3); // streets join at shared nodes; only tiny gaps are snapped
  if (busyEnds.size > 0) {
    const key = (p: Pt) => `${p[0].toFixed(6)},${p[1].toFixed(6)}`;
    for (const e of g.edges) {
      let extra = 0;
      if (busyEnds.get(key(g.nodes[e.a]))) extra += 120;
      if (busyEnds.get(key(g.nodes[e.b]))) extra += 120;
      if (extra > 0 && e.cost < 1.3) e.extra = extra; // only minor streets / paths pay it
    }
  }
  return g;
}

const cache = new Map<string, Promise<{ g: TrailGraph; radiusKm: number; residential: boolean } | null>>();

/** Network graph around center (cached per area, so Regenerate doesn't download again). */
export function loadNetworkGraph(
  center: { lat: number; lng: number },
  targetKm: number,
  activity: NetActivity,
  ctx: AreaContext | null,
  signals: { lat: number; lng: number }[] = []
): Promise<{ g: TrailGraph; radiusKm: number; residential: boolean } | null> {
  const radiusKm = networkRadiusKm(activity, targetKm);
  const key = `${activity}_${center.lat.toFixed(3)}_${center.lng.toFixed(3)}_${Math.round(radiusKm * 2)}`;
  let p = cache.get(key);
  if (!p) {
    p = (async () => {
      const fc = await queryPostpass(buildNetworkSql(center, radiusKm, activity), { timeoutMs: 15000 });
      if (!fc || !Array.isArray(fc.features) || fc.features.length === 0) return null;
      const { lines, busyEnds } = networkLinesFrom(postpassToOverpassElements(fc), activity, ctx, signals);
      if (lines.length < 10) return null;
      return { g: buildNetworkGraph(lines, busyEnds), radiusKm, residential: includesResidential(activity, radiusKm) };
    })();
    cache.set(key, p);
    p.then((r) => {
      if (!r) cache.delete(key); // a failed download may work next time
    });
    if (cache.size > 6) cache.delete(cache.keys().next().value as string);
  }
  return p;
}

export function resetNetworkCacheForTests(): void {
  cache.clear();
}
