import { throttledFetch } from './throttle';

/**
 * Postpass (https://postpass.geofabrik.de) — a free, public OpenStreetMap PostGIS service run by
 * Geofabrik. Same OSM data as Overpass (updated every few minutes), queried with SQL, answered
 * as GeoJSON. Used for trail data and the road-bike surface check because the public Overpass
 * servers are overloaded (timeouts / 502s).
 *
 * Tables: postpass_line (ways/relations as lines: osm_type, osm_id, tags jsonb, length_m, geom)
 *         postpass_point (nodes: osm_type, osm_id, tags jsonb, geom). All geometry is EPSG:4326.
 */
export const POSTPASS_URL = 'https://postpass.geofabrik.de/api/0.2/interpreter';

let lastWarnAt = 0;

// After a timeout / network failure, skip Postpass for a minute instead of making every step of
// route generation wait for it again (the live log showed repeated 12–15 s timeouts).
const POSTPASS_OUTAGE_MS = 60 * 1000;
let postpassDownUntil = 0;
export function resetPostpassForTests(): void {
  postpassDownUntil = 0;
  lastWarnAt = 0;
}
export function isPostpassInOutage(): boolean {
  return Date.now() < postpassDownUntil;
}
function warn(reason: string): void {
  const now = Date.now();
  if (now - lastWarnAt < 15000) return;
  lastWarnAt = now;
  console.warn(`[Wayline] Postpass: ${reason}`);
}

/** Runs one SQL query; returns the GeoJSON FeatureCollection, or null on any failure. */
export async function queryPostpass(
  sql: string,
  options: { timeoutMs?: number; signal?: AbortSignal } = {}
): Promise<{ type: string; features: any[] } | null> {
  if (isPostpassInOutage()) return null;
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, options.timeoutMs ?? 10000);
  const onAbort = () => controller.abort();
  options.signal?.addEventListener('abort', onAbort, { once: true });
  try {
    const res = await throttledFetch(
      POSTPASS_URL,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: `data=${encodeURIComponent(sql)}`,
        signal: controller.signal,
      },
      600,
      0
    );
    if (!res.ok) {
      warn(`HTTP ${res.status}`);
      if (res.status >= 500 || res.status === 429) postpassDownUntil = Date.now() + POSTPASS_OUTAGE_MS;
      return null;
    }
    const data = await res.json();
    if (!data || !Array.isArray(data.features)) {
      warn('unexpected response');
      return null;
    }
    return data;
  } catch {
    if (!options.signal?.aborted) {
      warn(timedOut ? 'timed out (skipping Postpass for 60 s)' : 'no answer (server down or overloaded, or blocked by this browser / network)');
      postpassDownUntil = Date.now() + POSTPASS_OUTAGE_MS;
    }
    return null;
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', onAbort);
  }
}

/** SQL bounding box for a center + radius (lng/lat order, SRID 4326). */
export function postpassEnvelope(center: { lat: number; lng: number }, radiusKm: number): string {
  const dLat = radiusKm / 111.32;
  const dLng = radiusKm / (111.32 * Math.max(0.2, Math.cos((center.lat * Math.PI) / 180)));
  const r = (v: number) => v.toFixed(5);
  return `ST_MakeEnvelope(${r(center.lng - dLng)},${r(center.lat - dLat)},${r(center.lng + dLng)},${r(
    center.lat + dLat
  )},4326)`;
}

function parseTags(raw: unknown): Record<string, string> {
  if (raw && typeof raw === 'object') return raw as Record<string, string>;
  if (typeof raw === 'string') {
    try {
      const v = JSON.parse(raw);
      return v && typeof v === 'object' ? v : {};
    } catch {
      return {};
    }
  }
  return {};
}

/**
 * Converts Postpass GeoJSON into the same element shape Overpass `out geom` returns, so the
 * existing parsers (trails, crossings) work unchanged. Multi-part lines become one way per part.
 */
export function postpassToOverpassElements(fc: { features: any[] } | null): any[] {
  const out: any[] = [];
  for (const f of fc?.features || []) {
    const p = f?.properties || {};
    const tags = parseTags(p.tags);
    const id = Number(p.osm_id);
    const g = f?.geometry;
    if (!g || !Number.isFinite(id)) continue;
    if (g.type === 'Point' && Array.isArray(g.coordinates)) {
      out.push({ type: 'node', id, lat: g.coordinates[1], lon: g.coordinates[0], tags, kind: p.kind });
      continue;
    }
    // Areas (industrial land, quarries, construction sites): outer rings only
    if (g.type === 'Polygon' || g.type === 'MultiPolygon') {
      const polys: number[][][][] = g.type === 'Polygon' ? [g.coordinates] : g.coordinates;
      polys.forEach((poly, k) => {
        const ring = poly?.[0];
        if (!Array.isArray(ring) || ring.length < 4) return;
        out.push({
          type: 'area',
          id: k === 0 ? id : -(id * 100 + k),
          tags,
          kind: p.kind,
          geometry: ring.map(([lon, lat]) => ({ lat, lon })),
        });
      });
      continue;
    }
    const parts: number[][][] =
      g.type === 'LineString' ? [g.coordinates] : g.type === 'MultiLineString' ? g.coordinates : [];
    parts.forEach((line, k) => {
      if (!Array.isArray(line) || line.length < 2) return;
      out.push({
        type: 'way',
        // keep ids unique per part (relations / split ways)
        id: k === 0 ? id : -(id * 100 + k),
        tags,
        kind: p.kind,
        geometry: line.map(([lon, lat]) => ({ lat, lon })),
      });
    });
  }
  return out;
}

const TRAIL_SQL_FILTER: Record<'hike' | 'mountain_bike', string> = {
  hike: `(tags->>'highway' IN ('path','track','bridleway','footway')
      AND COALESCE(tags->>'footway','') NOT IN ('sidewalk','crossing','traffic_island','access_aisle')
      AND COALESCE(tags->>'foot','') <> 'no'
      AND COALESCE(tags->>'access','') NOT IN ('private','no'))`,
  mountain_bike: `((tags->>'highway' IN ('track','path','bridleway')
        AND COALESCE(tags->>'bicycle','') <> 'no'
        AND COALESCE(tags->>'access','') NOT IN ('private','no')
        AND COALESCE(tags->>'footway','') NOT IN ('sidewalk','crossing'))
      OR (tags ? 'mtb:scale' AND COALESCE(tags->>'bicycle','') <> 'no')
      OR (tags->>'highway' = 'cycleway' AND tags->>'surface' IN
          ('gravel','fine_gravel','compacted','dirt','unpaved','ground','earth')
          AND COALESCE(tags->>'bicycle','') <> 'no'))`,
};

/** Hike / MTB trails around a point, nearest first (so trails at the pin are never cut off). */
export function buildPostpassTrailSql(
  center: { lat: number; lng: number },
  radiusKm: number,
  activity: 'hike' | 'mountain_bike',
  limit = 900
): string {
  const env = postpassEnvelope(center, radiusKm);
  const pt = `ST_SetSRID(ST_MakePoint(${center.lng.toFixed(6)},${center.lat.toFixed(6)}),4326)`;
  // ORDER BY on a UNION needs a wrapping SELECT (expressions aren't allowed on the UNION itself)
  return `SELECT * FROM (
  SELECT osm_type, osm_id, tags, ST_SimplifyPreserveTopology(geom, 0.00002) AS geom
  FROM postpass_line
  WHERE geom && ${env} AND ${TRAIL_SQL_FILTER[activity]}
  UNION ALL
  SELECT osm_type, osm_id, tags, geom FROM postpass_point
  WHERE geom && ${env} AND tags->>'highway' = 'trailhead'
) AS t
ORDER BY ST_Distance(t.geom, ${pt})
LIMIT ${limit}`;
}

const UNPAVED_SURFACES =
  "'unpaved','dirt','dirt/sand','gravel','fine_gravel','crushed_limestone','limestone','compacted','ground','earth','soil','clay','sand','mud','grass','turf','woodchips','woodchip','bark','pebblestone','rock','rocks','grass_paver'";
const PAVED_SURFACES =
  "'paved','asphalt','concrete','concrete:plates','concrete:lanes','paving_stones','sett','chipseal','metal','wood'";

/**
 * Road bike: every way in the area that is (or is probably) NOT paved — tagged unpaved surface,
 * paths / tracks / bridleways without a paved surface, graded tracks, or very bad smoothness.
 */
export function buildPostpassUnpavedSql(center: { lat: number; lng: number }, radiusKm: number, limit = 8000): string {
  const env = postpassEnvelope(center, radiusKm);
  return `SELECT osm_type, osm_id, jsonb_build_object('highway', tags->>'highway', 'surface', tags->>'surface', 'name', tags->>'name',
    'bicycle', tags->>'bicycle', 'tracktype', tags->>'tracktype', 'smoothness', tags->>'smoothness',
    'mtb:scale', tags->>'mtb:scale', 'sac_scale', tags->>'sac_scale') AS tags,
  ST_SimplifyPreserveTopology(geom, 0.00002) AS geom
FROM postpass_line
WHERE geom && ${env} AND tags ? 'highway' AND (
  tags->>'surface' IN (${UNPAVED_SURFACES})
  OR (tags->>'highway' IN ('path','track','bridleway') AND COALESCE(tags->>'surface','') NOT IN (${PAVED_SURFACES}))
  OR (tags ? 'tracktype' AND tags->>'tracktype' <> 'grade1')
  OR tags->>'smoothness' IN ('bad','very_bad','horrible','very_horrible','impassable')
)
LIMIT ${limit}`;
}

const GREENWAY_NAME_RE_SQL = 'greenbelt|greenway|riverwalk|river path|esplanade|bikeway|bike path|multi-use|pathway|canal|rail trail';

/**
 * Run / Road Bike: greenways, greenbelts, paved multi-use paths (and, for road bike, streets with
 * bike lanes). Named greenways come first, then nearest — so a big greenbelt 2–3 km away is
 * never cut off by short park paths next to the pin.
 */
export function buildPostpassGreenwaySql(
  center: { lat: number; lng: number },
  radiusKm: number,
  activity: 'run' | 'road_bike',
  limit = 1500
): string {
  const env = postpassEnvelope(center, radiusKm);
  const pt = `ST_SetSRID(ST_MakePoint(${center.lng.toFixed(6)},${center.lat.toFixed(6)}),4326)`;
  const notSidewalk = `COALESCE(tags->>'footway','') NOT IN ('sidewalk','crossing','traffic_island','access_aisle')
      AND COALESCE(tags->>'access','') NOT IN ('private','no')`;
  const filter =
    activity === 'run'
      ? `((tags->>'highway' IN ('cycleway','path','footway','pedestrian') AND ${notSidewalk} AND COALESCE(tags->>'foot','') <> 'no')
      OR (tags->>'name' ~* '${GREENWAY_NAME_RE_SQL}' AND tags ? 'highway' AND COALESCE(tags->>'foot','') <> 'no'))`
      : `((tags->>'highway' = 'cycleway' AND COALESCE(tags->>'surface','') NOT IN (${UNPAVED_SURFACES}))
      OR (tags->>'highway' IN ('path','footway') AND tags->>'bicycle' IN ('yes','designated')
          AND COALESCE(tags->>'surface','asphalt') IN (${PAVED_SURFACES}) AND NOT tags ? 'mtb:scale' AND ${notSidewalk})
      OR (tags->>'name' ~* '${GREENWAY_NAME_RE_SQL}' AND tags ? 'highway'
          AND COALESCE(tags->>'surface','asphalt') IN (${PAVED_SURFACES}) AND NOT tags ? 'mtb:scale')
      OR (tags->>'highway' IN ('residential','unclassified','tertiary','secondary')
          AND (tags->>'cycleway' IN ('lane','track') OR tags->>'cycleway:right' IN ('lane','track') OR tags->>'cycleway:both' IN ('lane','track'))))`;
  return `SELECT * FROM (
  SELECT osm_type, osm_id, tags, ST_SimplifyPreserveTopology(geom, 0.00002) AS geom,
    (COALESCE(tags->>'name','') ~* '${GREENWAY_NAME_RE_SQL}') AS named
  FROM postpass_line
  WHERE geom && ${env} AND ${filter}
) AS g
ORDER BY g.named DESC, ST_Distance(g.geom, ${pt})
LIMIT ${limit}`;
}
