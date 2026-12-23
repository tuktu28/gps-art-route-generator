import {
  ActivityType,
  DistanceUnit,
  GeneratedRoute,
  LatLng,
  RouteStats,
  RouteType,
  SafeCrossing,
  TechnicalSegmentWarning,
} from '../types/route';
import { distanceToleranceFraction } from './distanceTolerance';
import {
  buildPostpassGreenwaySql,
  buildPostpassTrailSql,
  postpassToOverpassElements,
  queryPostpass,
} from './net/postpass';
import { ensureUnpavedIndex, findUnpavedAlongRoute, getUnpavedIndexFor, segmentsNear, unpavedIndexCoverage } from './surfaceIndex';
import { fetchPhotonCorridorElements } from './photonCorridors';
import {
  busyRoadMetres,
  detectCrossingsGeometric,
  ensureAreaContext,
  getAreaContextFor,
  getAreaContextNear,
  highwayRoadMetres,
  industrialShare,
  majorRoadMetres,
  parkingLotMetres,
} from './areaContext';
import { fetchRealElevationProfile } from './elevationService';
import { generateRoadGpsArtRoute as runGridGpsArt } from './gpsArtEngine';
import {
  buildTrailGraph,
  insertNodeOnEdge,
  nearestOnNetwork,
  planTrailLoop,
  planTrailOutAndBack,
  planTrailPath,
  reachableLengthM,
  seededRandom,
  type TrailGraph,
  type TrailLine,
} from './trailGraph';
import { loadNetworkGraph, resetNetworkCacheForTests, type NetActivity } from './streetNetwork';
import {
  budgetSpent,
  createRoutingBudget,
  formatOverpassBbox,
  queryOverpassJson,
  RoutingBudget,
  throttledFetch,
} from './net/throttle';
import {
  evaluateRouteWayTags,
  isLikelyPavedBikePath,
  isTrueTrafficSignal,
  isWayAllowedForActivity,
  OsmWayInfo,
  RouteTagAuditResult,
  SafeCrossingNode,
} from './roadPolicy';

const EARTH_RADIUS_M = 6371000;

/**
 * Calculates Haversine distance in meters between two [lat, lng] points
 */
export function calculateDistanceMeters(p1: [number, number], p2: [number, number]): number {
  const lat1 = (p1[0] * Math.PI) / 180;
  const lat2 = (p2[0] * Math.PI) / 180;
  const dLat = ((p2[0] - p1[0]) * Math.PI) / 180;
  const dLng = ((p2[1] - p1[1]) * Math.PI) / 180;

  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLng / 2) * Math.sin(dLng / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));

  return EARTH_RADIUS_M * c;
}

/**
 * Calculate total distance along a polyline in kilometers
 */
export function calculateTotalDistanceKm(points: [number, number][]): number {
  let totalM = 0;
  for (let i = 0; i < points.length - 1; i++) {
    totalM += calculateDistanceMeters(points[i], points[i + 1]);
  }
  return totalM / 1000;
}

/**
 * Corridor discovered via OpenStreetMap using real `out geom` path geometry
 */
export interface CorridorNode {
  wayId: number;
  lat: number;
  lng: number;
  geometry: [number, number][];
  type:
    | 'park'
    | 'greenway'
    | 'trail'
    | 'sidewalk'
    | 'waterway'
    | 'quiet_street'
    | 'bike_lane'
    | 'mtb_trail'
    | 'gravel_path';
  name?: string;
  surface?: string;
  mtbScale?: number;
  distanceFromStartM: number;
  /** Full length of the OSM way in metres (used to tell real trails from short connectors). */
  lengthM?: number;
}

export function isBikeActivity(activity: ActivityType): boolean {
  return activity === 'road_bike' || activity === 'mountain_bike' || activity === 'bike';
}

export function getActivityBearingOffsetRad(activity: ActivityType): number {
  switch (activity) {
    case 'run':
      return 0;
    case 'road_bike':
    case 'bike':
      return Math.PI / 2;
    case 'mountain_bike':
      return Math.PI;
    case 'hike':
      return (3 * Math.PI) / 2;
    default:
      return 0;
  }
}

export interface AirportZone {
  centerLat: number;
  centerLng: number;
  rings: [number, number][][];
  bufferM: number;
  name?: string;
}

const corridorCache = new Map<string, CorridorNode[]>();
const airportCache = new Map<string, AirportZone[]>();
const safeCrossingCache = new Map<string, SafeCrossingNode[]>();
const generationVariantMap = new Map<string, number>();
/** Last route shown per (activity, type, start, distance) — so "Generate" never repeats it. */
const lastRouteByKey = new Map<string, [number, number][]>();
/** Loop / Out & Back generation time limits. */
const GENERATION_TIME_LIMIT_MS = 45000;
const COMPOSED_TIME_LIMIT_MS = 25000;
const RETRY_CUTOFF_MS = 28000;
/** The last few routes shown per request, so Regenerate doesn't flip between the same two. */
const recentRoutesByKey = new Map<string, [number, number][][]>();
const RECENT_ROUTES_KEPT = 6;
const RECENT_STORAGE_KEY = 'wayline.recentRoutes.v1';
const IN_TESTS = typeof process !== 'undefined' && !!(process as any).env?.VITEST;
/**
 * Regenerate variety (update 22). Every page load gets its own random seed, so two devices (or
 * two visits) don't walk through the same routes in the same order, and the last few routes per
 * request are kept in this browser (localStorage, no account / server) so a reload doesn't
 * start over with the same route. Tests use seed 0 (deterministic).
 */
let sessionSeed = IN_TESTS ? 0 : Math.floor(Math.random() * 2 ** 31);
/** Deterministic pseudo-random number in [0, 1) for (session, variant, salt). */
export function variantRandom(variantIndex: number, salt: number): number {
  let h = (sessionSeed ^ Math.imul(variantIndex + 1, 0x9e3779b1) ^ Math.imul(salt + 7, 0x85ebca6b)) >>> 0;
  h = Math.imul(h ^ (h >>> 16), 0x7feb352d) >>> 0;
  h = Math.imul(h ^ (h >>> 15), 0x846ca68b) >>> 0;
  return ((h ^ (h >>> 16)) >>> 0) / 2 ** 32;
}
/** Tests: fix the session seed (0 = the default deterministic order). */
export function setVariantSeedForTests(seed: number): void {
  sessionSeed = seed;
}
function loadStoredRecent(): void {
  if (IN_TESTS) return;
  try {
    const raw = typeof localStorage !== 'undefined' ? localStorage.getItem(RECENT_STORAGE_KEY) : null;
    if (!raw) return;
    const obj = JSON.parse(raw) as Record<string, [number, number][][]>;
    for (const [k, v] of Object.entries(obj)) if (Array.isArray(v)) recentRoutesByKey.set(k, v.slice(0, RECENT_ROUTES_KEPT));
  } catch {
    // storage blocked or corrupt: start empty
  }
}
function saveStoredRecent(): void {
  if (IN_TESTS) return;
  try {
    if (typeof localStorage === 'undefined') return;
    const entries = [...recentRoutesByKey.entries()].slice(-30); // newest 30 requests
    localStorage.setItem(RECENT_STORAGE_KEY, JSON.stringify(Object.fromEntries(entries)));
  } catch {
    // quota / private mode: memory only
  }
}
loadStoredRecent();
const rememberRoute = (key: string, coords: [number, number][]) => {
  lastRouteByKey.set(key, coords);
  // stored thinned (40 points is plenty to recognise a route again)
  const thin = coords.length > 40 ? resampleLine(coords, 40).map(([a, b]) => [+a.toFixed(5), +b.toFixed(5)] as [number, number]) : coords;
  const list = [thin, ...(recentRoutesByKey.get(key) ?? [])].slice(0, RECENT_ROUTES_KEPT);
  recentRoutesByKey.delete(key); // re-insert = newest
  recentRoutesByKey.set(key, list);
  saveStoredRecent();
};
/** Road bike: the most unpaved / unmarked path a route may include (short connectors), metres. */
export function roadBikeDirtAllowanceM(routeKm: number): number {
  return Math.max(300, routeKm * 1000 * 0.02);
}
/** A route that was refused after all (dirt / distance) was never shown: don't count it. */
const forgetLastRoute = (key: string) => {
  const list = recentRoutesByKey.get(key);
  if (list && list.length > 0) {
    recentRoutesByKey.set(key, list.slice(1));
    saveStoredRecent();
  }
};

/** Evenly spaced points along a line (by distance). */
function resampleLine(coords: [number, number][], n: number): [number, number][] {
  const cum: number[] = [0];
  for (let i = 1; i < coords.length; i++) cum.push(cum[i - 1] + calculateDistanceMeters(coords[i - 1], coords[i]));
  const total = cum[cum.length - 1];
  if (total <= 0) return coords.slice(0, 1);
  const out: [number, number][] = [];
  let k = 0;
  for (let j = 0; j < n; j++) {
    const t = (total * j) / (n - 1);
    while (k < cum.length - 2 && cum[k + 1] < t) k++;
    const f = (t - cum[k]) / Math.max(1e-9, cum[k + 1] - cum[k]);
    out.push([coords[k][0] + (coords[k + 1][0] - coords[k][0]) * f, coords[k][1] + (coords[k + 1][1] - coords[k][1]) * f]);
  }
  return out;
}

/** True when two routes are practically the same (every point within ~60 m, same length ±3%). */
export function isSameRoute(a: [number, number][], b: [number, number][]): boolean {
  if (a.length < 2 || b.length < 2) return false;
  const la = calculateTotalDistanceKm(a);
  const lb = calculateTotalDistanceKm(b);
  if (Math.abs(la - lb) / Math.max(la, lb, 0.01) > 0.03) return false;
  const ra = resampleLine(a, 40);
  const rb = resampleLine(b, 40);
  const near = (p: [number, number], pts: [number, number][]) =>
    pts.some((q) => calculateDistanceMeters(p, q) < 60);
  return ra.every((p) => near(p, rb)) && rb.every((p) => near(p, ra));
}

/**
 * How much of route a lies on route b (0–1): share of evenly spaced points of a within 80 m of b.
 * "Same route" to a person is mostly-the-same, not exactly-the-same: a loop that only differs by
 * one block still looks like a repeat.
 */
export function routeOverlap(a: [number, number][], b: [number, number][]): number {
  if (a.length < 2 || b.length < 2) return 0;
  const ra = resampleLine(a, 60);
  const rb = resampleLine(b, 120);
  let hit = 0;
  for (const p of ra) if (rb.some((q) => calculateDistanceMeters(p, q) < 80)) hit++;
  return hit / ra.length;
}

/** Regenerate: a route counts as a repeat when ≥ 75% of it (both ways) lies on an earlier one. */
export function isRepeatRoute(a: [number, number][], b: [number, number][]): boolean {
  return isSameRoute(a, b) || Math.min(routeOverlap(a, b), routeOverlap(b, a)) >= 0.75;
}

export function resetGenerationVariantsForTests(): void {
  generationVariantMap.clear();
  lastRouteByKey.clear();
  recentRoutesByKey.clear();
}

/** Tests reuse made-up OSM node ids; real ids never collide, so this only matters in tests. */
export function resetRoutingCachesForTests(): void {
  resetNetworkCacheForTests();
  wayAuditCache.clear();
  corridorCache.clear();
  safeCrossingCache.clear();
  photonCorridorCache.clear();
  lastRouteByKey.clear();
  recentRoutesByKey.clear();
}

const wayAuditCache = new Map<
  string,
  {
    waysById: Map<number, OsmWayInfo>;
    waysByNodeId: Map<number, OsmWayInfo[]>;
    nodeCoordsById: Map<number, [number, number]>;
    nodeTagsById: Map<number, Record<string, string>>;
  }
>();

function pointToSegmentDistanceMeters(
  p: [number, number],
  a: [number, number],
  b: [number, number]
): number {
  const latRad = (a[0] * Math.PI) / 180;
  const mPerLat = 111132.0;
  const mPerLng = 111320.0 * Math.cos(latRad);

  const bx = (b[1] - a[1]) * mPerLng;
  const by = (b[0] - a[0]) * mPerLat;
  const px = (p[1] - a[1]) * mPerLng;
  const py = (p[0] - a[0]) * mPerLat;

  const lenSq = bx * bx + by * by;
  if (lenSq < 1e-6) return Math.hypot(px, py);

  const t = Math.max(0, Math.min(1, (px * bx + py * by) / lenSq));
  return Math.hypot(px - t * bx, py - t * by);
}

function isPointInPolygon(pt: [number, number], ring: [number, number][]): boolean {
  if (ring.length < 3) return false;
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const xi = ring[i][1];
    const yi = ring[i][0];
    const xj = ring[j][1];
    const yj = ring[j][0];

    const intersect =
      yi > pt[0] !== yj > pt[0] &&
      pt[1] < ((xj - xi) * (pt[0] - yi)) / (yj - yi + 1e-12) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

/**
 * Checks if a coordinate falls inside an aerodrome polygon/polyline OR within its 500 m buffer (C-6).
 */
export function isPointNearAirportZone(pt: [number, number], zones: AirportZone[]): boolean {
  for (const zone of zones) {
    if (zone.rings.length === 0) {
      if (calculateDistanceMeters(pt, [zone.centerLat, zone.centerLng]) <= zone.bufferM) {
        return true;
      }
      continue;
    }

    for (const ring of zone.rings) {
      if (ring.length >= 4) {
        const first = ring[0];
        const last = ring[ring.length - 1];
        if (calculateDistanceMeters(first, last) <= 30 && isPointInPolygon(pt, ring)) {
          return true;
        }
      }
      for (let i = 0; i < ring.length - 1; i++) {
        if (pointToSegmentDistanceMeters(pt, ring[i], ring[i + 1]) <= zone.bufferM) {
          return true;
        }
      }
      if (ring.length === 1 && calculateDistanceMeters(pt, ring[0]) <= zone.bufferM) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Checks if a road, way, or name belongs to airport infrastructure
 */
export function isAirportInfrastructure(
  tags?: Record<string, string>,
  name?: string,
  ref?: string
): boolean {
  if (tags) {
    if (tags.aeroway) return true;
    if (tags.amenity === 'airport' || tags.amenity === 'airfield') return true;
    if (tags.military === 'airfield' || tags.military === 'air_base') return true;
    if (tags.landuse === 'aerodrome') return true;
  }
  const checkStr = `${name || ''} ${ref || ''} ${tags?.name || ''} ${tags?.ref || ''} ${
    tags?.description || ''
  }`.toLowerCase();
  return /\b(airport|airfield|airstrip|aerodrome|runway|taxiway|hangar|boeing|lockheed|terminal st|terminal way|terminal rd|aviation|flightline|air cargo)\b/i.test(
    checkStr
  );
}

/**
 * Discovers aerodrome outlines (`out geom`) + 500 m buffer across backup Overpass mirrors.
 * Degrades safely to an empty list if Overpass is unavailable.
 */
export async function discoverAirportZones(
  center: LatLng,
  radiusKm: number
): Promise<AirportZone[]> {
  const cacheKey = `${center.lat.toFixed(2)}_${center.lng.toFixed(2)}`;
  if (airportCache.has(cacheKey)) {
    return airportCache.get(cacheKey)!;
  }

  const radiusMeters = Math.min(25000, Math.max(3000, Math.round(radiusKm * 1000 * 1.5)));
  const bbox = formatOverpassBbox(center, radiusMeters);
  const queryBody = `
    [out:json][timeout:14][bbox:${bbox}];
    (
      way["aeroway"~"aerodrome|runway|taxiway|apron"];
      node["aeroway"~"aerodrome|terminal"];
      relation["aeroway"="aerodrome"];
    );
    out geom 40;
  `;

  const data = await queryOverpassJson(queryBody, {
    timeoutMs: 4500,
    totalBudgetMs: 6500,
    passes: 1,
  });
  if (!data) {
    return [];
  }

  const zones: AirportZone[] = [];

  for (const el of data.elements) {
    const rings: [number, number][][] = [];
    if (Array.isArray(el.geometry) && el.geometry.length > 0) {
      rings.push(el.geometry.map((g: any) => [g.lat, g.lon] as [number, number]));
    } else if (Array.isArray(el.members)) {
      for (const m of el.members) {
        if (Array.isArray(m.geometry) && m.geometry.length > 0) {
          rings.push(m.geometry.map((g: any) => [g.lat, g.lon] as [number, number]));
        }
      }
    } else if (typeof el.lat === 'number' && typeof el.lon === 'number') {
      rings.push([[el.lat, el.lon]]);
    }

    if (rings.length === 0) continue;
    const flat = rings.flat();
    const centerLat = flat.reduce((s, p) => s + p[0], 0) / flat.length;
    const centerLng = flat.reduce((s, p) => s + p[1], 0) / flat.length;

    zones.push({
      centerLat,
      centerLng,
      rings,
      bufferM: rings.length === 1 && rings[0].length === 1 ? 1200 : 500,
      name: el.tags?.name,
    });
  }

  airportCache.set(cacheKey, zones);
  return zones;
}

/** Adds an explicit (south,west,north,east) filter to every statement of a clause block. */
export function withClauseBbox(clauses: string, bbox: string): string {
  return clauses
    .split('\n')
    .map((line) => {
      const t = line.trim();
      return t.endsWith(';') ? line.replace(/;\s*$/, `(${bbox});`) : line;
    })
    .join('\n');
}

function buildCorridorQueryClauses(activity: ActivityType): string {
  if (activity === 'hike') {
    // Real trails only: sidewalks/crossings are excluded (they made hikes follow roads), and
    // nature-reserve outlines are dropped because their boundaries usually run along roads.
    return `
      way["highway"~"^(path|track|bridleway|footway)$"]["footway"!~"sidewalk|crossing|traffic_island|access_aisle"]["foot"!~"no"]["access"!~"private|no"]["aeroway"!~"."];
      node["highway"="trailhead"];
    `;
  }
  if (activity === 'mountain_bike') {
    return `
      way["highway"~"^(track|path|bridleway)$"]["bicycle"!~"no"]["access"!~"private|no"]["footway"!~"sidewalk|crossing"]["aeroway"!~"."];
      way["mtb:scale"]["bicycle"!~"no"];
      way["route"="mtb"];
      node["highway"="trailhead"];
      way["highway"="cycleway"]["surface"~"gravel|fine_gravel|compacted|dirt|unpaved|ground|earth"]["bicycle"!~"no"];
    `;
  }
  if (activity === 'road_bike' || activity === 'bike') {
    const pavedPattern = 'paved|asphalt|concrete|concrete:plates|concrete:lanes|paving_stones|sett|chipseal';
    const unpavedPattern =
      'unpaved|dirt|dirt/sand|gravel|fine_gravel|crushed_limestone|limestone|compacted|ground|earth|soil|clay|sand|mud|grass|turf|cobblestone|wood|woodchip|woodchips|bark|pebblestone|rock';
    return `
      way["name"~"greenbelt|greenway|cycleway|bike path",i]["highway"!~"track|path|bridleway|footway|construction|proposed"]["surface"~"${pavedPattern}"]["tracktype"!~"."]["smoothness"!~"bad|very_bad|horrible|very_horrible|impassable"]["aeroway"!~"."];
      way["highway"="cycleway"]["surface"~"${pavedPattern}"]["tracktype"!~"."]["smoothness"!~"bad|very_bad|horrible|very_horrible|impassable"]["aeroway"!~"."];
      way["cycleway"~"lane|track|opposite_lane|opposite_track"]["highway"!~"track|path|bridleway|footway"]["surface"!~"${unpavedPattern}"]["tracktype"!~"."]["aeroway"!~"."];
      way["bicycle"="designated"]["highway"!~"track|path|bridleway|footway"]["surface"~"${pavedPattern}"]["tracktype"!~"."]["aeroway"!~"."];
      way["highway"~"residential|living_street|tertiary"]["surface"!~"${unpavedPattern}"]["tracktype"!~"."]["smoothness"!~"bad|very_bad|horrible|very_horrible|impassable"]["bicycle"!~"no"]["aeroway"!~"."];
    `;
  }
  return `
    way["name"~"greenbelt|greenway|riverwalk|river path|esplanade",i]["footway"!~"sidewalk|crossing"];
    way["highway"~"cycleway|path|pedestrian|footway"]["footway"!~"sidewalk|crossing|traffic_island|access_aisle"]["foot"!~"no"]["highway"!~"motorway|trunk|primary|secondary|service|construction"]["aeroway"!~"."];
    way["leisure"~"park|garden|nature_reserve"];
    way["highway"~"living_street|residential|unclassified"]["aeroway"!~"."];
  `;
}

export function parseCorridorElements(
  elements: any[],
  center: LatLng,
  radiusKm: number,
  activity: ActivityType,
  airportZones: AirportZone[] = []
): CorridorNode[] {
  const byWayId = new Map<number, CorridorNode>();

  for (const el of elements) {
    const tags = el.tags || {};
    // Crossing nodes (traffic_signals / stop) from merged queries are not corridors
    if (el.type === 'node' && tags.highway !== 'trailhead') continue;

    const wayId = Number(el.id);
    if (!Number.isFinite(wayId) || byWayId.has(wayId)) continue;

    if (isAirportInfrastructure(tags, tags.name, tags.ref)) continue;

    // Extract geometry points from way, relation members, or trailhead node
    const geomPts: [number, number][] = [];
    if (Array.isArray(el.geometry)) {
      for (const g of el.geometry) {
        if (typeof g.lat === 'number' && typeof g.lon === 'number') {
          geomPts.push([g.lat, g.lon]);
        }
      }
    } else if (Array.isArray(el.members)) {
      for (const m of el.members) {
        if (Array.isArray(m.geometry)) {
          for (const g of m.geometry) {
            if (typeof g.lat === 'number' && typeof g.lon === 'number') {
              geomPts.push([g.lat, g.lon]);
            }
          }
        }
      }
    } else if (typeof el.lat === 'number' && typeof el.lon === 'number') {
      geomPts.push([el.lat, el.lon]);
    }

    if (geomPts.length === 0) continue;

    // Find the nearest point on the element's real geometry to `center` (C-7)
    let nearestPt = geomPts[0];
    let minDistM = calculateDistanceMeters([center.lat, center.lng], nearestPt);
    for (let i = 1; i < geomPts.length; i++) {
      const d = calculateDistanceMeters([center.lat, center.lng], geomPts[i]);
      if (d < minDistM) {
        minDistM = d;
        nearestPt = geomPts[i];
      }
    }

    const isTrailActivity = activity === 'hike' || activity === 'mountain_bike';
    // Trails right next to the start pin are the BEST option for hike/MTB, so only drop the
    // start's own street for road-based activities.
    if (minDistM > radiusKm * 1500 || (!isTrailActivity && minDistM < 30)) continue;
    if (isPointNearAirportZone(nearestPt, airportZones)) continue;

    // Enforce C-5 road tag checks (speed limit, unpaved for road_bike, sidewalk exclusion)
    if (!isWayAllowedForActivity(tags, activity)) continue;

    const surfaceTag = (tags.surface || '').toLowerCase();
    let nodeType: CorridorNode['type'] = 'greenway';
    let mtbScale: number | undefined;

    if (activity === 'hike') {
      nodeType = 'trail';
    } else if (activity === 'mountain_bike') {
      const scaleStr = tags['mtb:scale'] || tags['mtb:scale:uphill'];
      if (scaleStr !== undefined) {
        const match = String(scaleStr).match(/(\d+)/);
        if (match) mtbScale = parseInt(match[1], 10);
      }

      const isExplicitMtb =
        tags.route === 'mtb' || tags.highway === 'trailhead' || mtbScale !== undefined;
      const isGravelOrUnpaved =
        /gravel|fine_gravel|compacted|dirt|unpaved|ground|earth/i.test(surfaceTag) ||
        tags.highway === 'track' ||
        (tags.highway === 'path' && !isExplicitMtb);

      if (isExplicitMtb) nodeType = 'mtb_trail';
      else if (isGravelOrUnpaved) nodeType = 'gravel_path';
      else if (tags.highway === 'residential') nodeType = 'quiet_street';
      else nodeType = 'gravel_path';
    } else if (activity === 'road_bike' || activity === 'bike') {
      if (tags.name && /greenbelt|greenway|riverwalk|river path|cycleway|bike path/i.test(tags.name)) {
        nodeType = 'greenway';
      } else if (tags.cycleway || tags.bicycle === 'designated') {
        nodeType = 'bike_lane';
      } else if (
        tags.highway === 'cycleway' ||
        /paved|asphalt|concrete/i.test(surfaceTag)
      ) {
        nodeType = 'greenway';
      } else {
        nodeType = 'quiet_street';
      }
    } else {
      // Same greenway test as road bike: unnamed greenbelt pieces are usually mapped as
      // highway=path + bicycle=designated (paved). They used to count as plain streets for runs,
      // so the run never "saw" those parts of the greenbelt.
      if (
        (tags.name && /greenbelt|greenway|riverwalk|river path|esplanade/i.test(tags.name)) ||
        tags.highway === 'cycleway' ||
        isLikelyPavedBikePath(tags)
      ) {
        nodeType = 'greenway';
      } else if (tags.leisure === 'park' || tags.leisure === 'garden' || tags.leisure === 'nature_reserve') {
        nodeType = 'park';
      } else {
        nodeType = 'quiet_street';
      }
    }

    // Downsample stored geometry for efficient traversal. Trails keep more points because
    // waypoints are now placed ON the trail geometry (not just its point nearest the start).
    const maxGeomPts = isTrailActivity ? 48 : 24;
    const step = Math.max(1, Math.floor(geomPts.length / maxGeomPts));
    const sampledGeom: [number, number][] = [];
    for (let i = 0; i < geomPts.length; i += step) {
      sampledGeom.push(geomPts[i]);
    }
    const last = geomPts[geomPts.length - 1];
    if (sampledGeom[sampledGeom.length - 1] !== last) sampledGeom.push(last);

    let wayLengthM = 0;
    for (let gi = 1; gi < geomPts.length; gi++) {
      wayLengthM += calculateDistanceMeters(geomPts[gi - 1], geomPts[gi]);
    }

    byWayId.set(wayId, {
      wayId,
      lat: nearestPt[0],
      lng: nearestPt[1],
      lengthM: wayLengthM,
      geometry: sampledGeom,
      type: nodeType,
      name: tags.name,
      surface: tags.surface,
      mtbScale,
      distanceFromStartM: minDistM,
    });
  }

  return Array.from(byWayId.values())
    .sort((a, b) => a.distanceFromStartM - b.distanceFromStartM)
    .filter((c, i, arr) => {
      const cap = activity === 'hike' || activity === 'mountain_bike' ? 260 : 140;
      if (i < cap) return true;
      // Run / road bike: keep greenways beyond the cap (a big greenbelt 2–3 km away matters
      // more than the 141st short park path next to the pin)
      return c.type === 'greenway' && arr.slice(cap, i).filter((x) => x.type === 'greenway').length < 120;
    });
}

/**
 * Returns the point on a corridor's real geometry that is closest to `target`.
 * Previously every corridor was represented only by its point nearest the START pin, so
 * waypoints landed on trail ends next to roads and the router stayed on streets.
 */
export function nearestCorridorPoint(
  node: CorridorNode,
  target: [number, number]
): { pt: [number, number]; distM: number } {
  const pts = node.geometry && node.geometry.length > 0 ? node.geometry : [[node.lat, node.lng] as [number, number]];
  let best: [number, number] = pts[0];
  let bestD = calculateDistanceMeters(target, best);
  for (let i = 1; i < pts.length; i++) {
    const d = calculateDistanceMeters(target, pts[i]);
    if (d < bestD) {
      bestD = d;
      best = pts[i];
    }
  }
  return { pt: best, distM: bestD };
}

/** Corridor types that count as "trail" for an activity (hike / MTB). */
export function trailTypesForActivity(activity: ActivityType): CorridorNode['type'][] {
  if (activity === 'mountain_bike') return ['mtb_trail', 'gravel_path', 'trail'];
  if (activity === 'hike') return ['trail'];
  return [];
}

function parseSafeCrossingElements(elements: any[]): SafeCrossingNode[] {
  const nodes: SafeCrossingNode[] = [];
  for (const el of elements) {
    if (el.type !== 'node') continue;
    const lat = el.lat;
    const lng = el.lon;
    if (typeof lat !== 'number' || typeof lng !== 'number') continue;

    const tags = el.tags || {};
    // Flashers / emergency / ramp-meter signals are not protection (isTrueTrafficSignal)
    const isSignal = isTrueTrafficSignal(tags);
    const isAllWayStop =
      tags.highway === 'stop' &&
      (tags.stop === 'all' || tags.direction === 'all' || tags.all_way === 'yes');

    if (!isSignal && !isAllWayStop) continue;

    nodes.push({
      lat,
      lng,
      type: isSignal ? 'traffic_signals' : 'stop',
      name: tags.name,
      roadName: tags['addr:street'] || tags.name,
    });
  }
  return nodes;
}

/** Greenway / trail corridors from Photon (backup when Overpass AND Postpass are down). */
const photonCorridorCache = new Map<string, { at: number; corridors: CorridorNode[] }>();
async function photonCorridorFallback(
  center: LatLng,
  radiusKm: number,
  activity: ActivityType,
  airportZones: AirportZone[]
): Promise<CorridorNode[]> {
  // Cached 5 min, empty answers included (each lookup is ~3 short requests)
  const key = `${activity}_${center.lat.toFixed(3)}_${center.lng.toFixed(3)}_${Math.round(radiusKm)}`;
  const hit = photonCorridorCache.get(key);
  if (hit && Date.now() - hit.at < 5 * 60 * 1000) return hit.corridors;
  const corridors = await photonCorridorFallbackUncached(center, radiusKm, activity, airportZones);
  photonCorridorCache.set(key, { at: Date.now(), corridors });
  return corridors;
}

async function photonCorridorFallbackUncached(
  center: LatLng,
  radiusKm: number,
  activity: ActivityType,
  airportZones: AirportZone[]
): Promise<CorridorNode[]> {
  try {
    const { elements, lengths } = await fetchPhotonCorridorElements(center, Math.min(12, radiusKm * 1.3), activity);
    if (elements.length === 0) return [];
    const parsed = parseCorridorElements(elements, center, radiusKm, activity, airportZones);
    for (const c of parsed) c.lengthM = lengths.get(c.wayId) ?? c.lengthM;
    return parsed;
  } catch {
    return [];
  }
}

/**
 * Fetches activity corridors AND protected crossing nodes in ONE bounded Overpass query
 * so upfront discovery never burns two sequential mirror cycles.
 */
export async function discoverCorridorAndCrossingContext(
  center: LatLng,
  radiusKm: number,
  activity: ActivityType,
  airportZones: AirportZone[] = []
): Promise<{ corridors: CorridorNode[]; safeCrossingNodes: SafeCrossingNode[] }> {
  const corridorKey = `${activity}_${center.lat.toFixed(2)}_${center.lng.toFixed(2)}_${Math.round(
    radiusKm * 10
  )}`;
  const crossingKey = `${center.lat.toFixed(2)}_${center.lng.toFixed(2)}_${Math.round(
    radiusKm * 10
  )}`;

  const cachedCorridors = corridorCache.get(corridorKey);
  const cachedCrossings = safeCrossingCache.get(crossingKey);
  if (cachedCorridors && cachedCrossings) {
    return { corridors: cachedCorridors, safeCrossingNodes: cachedCrossings };
  }

  const radiusMeters = Math.min(20000, Math.max(800, Math.round(radiusKm * 1000 * 1.3)));
  const isTrailActivityEarly = activity === 'hike' || activity === 'mountain_bike';

  // Hike / MTB: trails from Postpass first (public Overpass is overloaded and often returns
  // nothing, which left hikes and MTB with no trail data). Overpass stays as the backup.
  if (isTrailActivityEarly && !cachedCorridors) {
    const fc = await queryPostpass(
      buildPostpassTrailSql(center, radiusMeters / 1000, activity as 'hike' | 'mountain_bike'),
      { timeoutMs: 12000 }
    );
    if (fc) {
      try {
        const fromPostpass = parseCorridorElements(
          postpassToOverpassElements(fc),
          center,
          radiusKm,
          activity,
          airportZones
        );
        if (fromPostpass.length > 0) {
          corridorCache.set(corridorKey, fromPostpass);
          return { corridors: fromPostpass, safeCrossingNodes: cachedCrossings ?? [] };
        }
      } catch {
        // fall through to Overpass
      }
    }
  }

  // Run / Road Bike: greenways, paved paths and bike-lane roads from Postpass. Overpass is no
  // longer asked while planning (update 20): the public servers have been at capacity for months,
  // and every lookup used to wait out their timeouts. Signals / all-way stops come from the
  // Postpass street data (area context) that generation loads first.
  let corridors = cachedCorridors ?? [];
  if (!cachedCorridors) {
    if (!isTrailActivityEarly) {
      const isGreenwayActivity = activity === 'run' || activity === 'road_bike' || activity === 'bike';
      if (isGreenwayActivity) {
        const fc = await queryPostpass(
          buildPostpassGreenwaySql(center, radiusMeters / 1000, activity === 'run' ? 'run' : 'road_bike'),
          { timeoutMs: 12000 }
        );
        if (fc) {
          try {
            corridors = parseCorridorElements(postpassToOverpassElements(fc), center, radiusKm, activity, airportZones);
          } catch {
            corridors = [];
          }
        }
      }
    }
    // Postpass empty or down → greenway / trail pieces from Photon (search-box service)
    if (corridors.length === 0) {
      corridors = await photonCorridorFallback(center, radiusKm, activity, airportZones);
    }
    if (corridors.length > 0) corridorCache.set(corridorKey, corridors);
  }

  let safeCrossingNodes = cachedCrossings ?? [];
  if (!cachedCrossings) {
    safeCrossingNodes = getAreaContextNear(center)?.signals ?? [];
    if (safeCrossingNodes.length > 0) safeCrossingCache.set(crossingKey, safeCrossingNodes);
  }
  return { corridors, safeCrossingNodes };
}

/**
 * Discovers corridors tailored to activity using `out geom`, picking the nearest point on each
 * element's real geometry to `center`, deduplicating 1 result per way ID, and sorting by distance
 * before capping (C-7).
 */
export async function discoverCorridorNodes(
  center: LatLng,
  radiusKm: number,
  activity: ActivityType,
  airportZones: AirportZone[] = []
): Promise<CorridorNode[]> {
  const cacheKey = `${activity}_${center.lat.toFixed(2)}_${center.lng.toFixed(2)}_${Math.round(
    radiusKm * 10
  )}`;
  if (corridorCache.has(cacheKey)) {
    return corridorCache.get(cacheKey)!;
  }

  const radiusMeters = Math.min(20000, Math.max(800, Math.round(radiusKm * 1000 * 1.3)));
  const bbox = formatOverpassBbox(center, radiusMeters);
  const queryBody = `
    [out:json][timeout:6][bbox:${bbox}];
    (
      ${buildCorridorQueryClauses(activity)}
    );
    out geom 220;
  `;

  const data = await queryOverpassJson(queryBody, {
    timeoutMs: 4500,
    totalBudgetMs: 6500,
    passes: 1,
    requireElements: true,
  });

  if (data) {
    try {
      const sorted = parseCorridorElements(
        data.elements,
        center,
        radiusKm,
        activity,
        airportZones
      );
      if (sorted.length > 0) {
        corridorCache.set(cacheKey, sorted);
        return sorted;
      }
    } catch {
      // Fall through to empty list
    }
  }

  return [];
}

/**
 * Discovers ONLY genuinely protected crossings (C-1):
 * - traffic_signals / crossing=traffic_signals / crossing:signals=yes
 * - 4-way/all-way stops (`highway=stop` with `stop=all`, `direction=all`, or `all_way=yes`)
 * Plain two-way stops are NOT counted as protected main-road crossings.
 */
export async function discoverSafeCrossings(
  center: LatLng,
  radiusKm: number
): Promise<SafeCrossingNode[]> {
  const cacheKey = `${center.lat.toFixed(2)}_${center.lng.toFixed(2)}_${Math.round(radiusKm * 10)}`;
  if (safeCrossingCache.has(cacheKey)) {
    return safeCrossingCache.get(cacheKey)!;
  }

  const radiusMeters = Math.min(15000, Math.max(500, Math.round(radiusKm * 1000 * 1.3)));
  const bbox = formatOverpassBbox(center, radiusMeters);
  const queryBody = `
    [out:json][timeout:6][bbox:${bbox}];
    (
      node["highway"="traffic_signals"];
      node["crossing"="traffic_signals"];
      node["crossing:signals"="yes"];
      node["highway"="stop"]["stop"="all"];
      node["highway"="stop"]["direction"="all"];
      node["highway"="stop"]["all_way"="yes"];
    );
    out 120;
  `;

  const data = await queryOverpassJson(queryBody, {
    timeoutMs: 4500,
    totalBudgetMs: 6500,
    passes: 1,
  });
  if (data) {
    const nodes = parseSafeCrossingElements(data.elements);
    safeCrossingCache.set(cacheKey, nodes);
    return nodes;
  }

  return [];
}

/**
 * Planning-time route check from the Postpass street data: freeway / expressway running
 * (high-speed road). Crossings, busy roads, parking and dirt are measured by the caller from the
 * same data. Reported as `auditFailed` (no exact tag check), so surfaces count as verified only
 * where the Postpass dirt index covers the route.
 */
function postpassPlanningAudit(coords: [number, number][], withinKm?: number): RouteTagAuditResult {
  const ctx = getAreaContextFor(coords, withinKm);
  return {
    hasProhibitedRamps: false,
    hasHighSpeedRoad: ctx ? highwayRoadMetres(ctx, coords, withinKm) > 40 : false,
    hasUnpavedTrail: false,
    crossings: [],
    terrainFocus: 'OSM Road Network',
    surfaceType: ctx ? 'Paved Street Layout' : 'Tag check unavailable',
    auditedWayCount: 0,
    auditFailed: true,
  };
}

/**
 * Run-only circuit breaker: when the tag check just failed (Overpass down/slow), runs skip it for a
 * short while instead of waiting ~12 s per candidate. Road bike / MTB / hike keep their checks.
 */
const RUN_AUDIT_BREAKER_MS = 45 * 1000;
let auditFailedAt = 0;
export function resetAuditBreakerForTests(): void {
  auditFailedAt = 0;
}

/**
 * Queries real OSM highway tags for OSRM `annotation.nodes` via Overpass `way(bn)` (C-5).
 */
async function auditRouteNodesViaOverpass(
  routeNodeIds: number[],
  activity: ActivityType,
  safeCrossingNodes: SafeCrossingNode[],
  light: boolean = false
): Promise<RouteTagAuditResult> {
  const uniqueIds = Array.from(new Set(routeNodeIds.filter((id) => Number.isFinite(id) && id > 0)));
  if (uniqueIds.length === 0) {
    return {
      hasProhibitedRamps: false,
      hasHighSpeedRoad: false,
      hasUnpavedTrail: false,
      crossings: [],
      terrainFocus: 'OSM Road Network',
      surfaceType: 'Paved Street Layout',
      auditedWayCount: 0,
    };
  }

  // Every route node is queried (up to 2500 ≈ 50+ km): a busy-road crossing is ONE shared node,
  // so the old "every Nth node" sampling silently skipped crossings on longer routes.
  const stride = Math.max(1, Math.ceil(uniqueIds.length / 2500));
  const queryIds: number[] = [];
  for (let i = 0; i < uniqueIds.length; i += stride) {
    queryIds.push(uniqueIds[i]);
  }

  const midId = queryIds[Math.floor(queryIds.length / 2)];
  const cacheKey = `${queryIds[0]}_${midId}_${queryIds[queryIds.length - 1]}_${queryIds.length}`;
  let cached = wayAuditCache.get(cacheKey);

  const breakerOpen = activity === 'run' && Date.now() - auditFailedAt < RUN_AUDIT_BREAKER_MS;
  if (!cached && !breakerOpen) {
    const queryBody = `
      [out:json][timeout:8];
      node(id:${queryIds.join(',')})->.rnodes;
      .rnodes out body;
      way(bn.rnodes)["highway"];
      out body;
    `;

    // Two passes: a failed audit used to be read as "no unpaved roads", so dirt routes passed
    // as safe whenever Overpass was slow (fail-open). Now we retry, then report auditFailed.
    // Light (finished-route confirmation): one pass, ≤ 8 s, skipped outright during an outage
    const data = await queryOverpassJson(
      queryBody,
      light ? { timeoutMs: 6000, totalBudgetMs: 8000, passes: 1 } : { timeoutMs: 8000, totalBudgetMs: 12000, passes: 2 }
    );
    if (data) {
      const waysById = new Map<number, OsmWayInfo>();
      const waysByNodeId = new Map<number, OsmWayInfo[]>();
      const nodeCoordsById = new Map<number, [number, number]>();
      const nodeTagsById = new Map<number, Record<string, string>>();

      for (const el of data.elements) {
        if (el.type === 'node' && typeof el.lat === 'number' && typeof el.lon === 'number') {
          nodeCoordsById.set(el.id, [el.lat, el.lon]);
          if (el.tags) nodeTagsById.set(el.id, el.tags);
        } else if (el.type === 'way' && el.tags) {
          const wayInfo: OsmWayInfo = {
            id: el.id,
            tags: el.tags,
            nodes: Array.isArray(el.nodes) ? el.nodes : [],
          };
          waysById.set(el.id, wayInfo);
          for (const nid of wayInfo.nodes) {
            const list = waysByNodeId.get(nid);
            if (list) list.push(wayInfo);
            else waysByNodeId.set(nid, [wayInfo]);
          }
        }
      }

      cached = { waysById, waysByNodeId, nodeCoordsById, nodeTagsById };
      wayAuditCache.set(cacheKey, cached);
    } else {
      auditFailedAt = Date.now();
    }
  }

  if (!cached) {
    return {
      hasProhibitedRamps: false,
      hasHighSpeedRoad: false,
      hasUnpavedTrail: false,
      crossings: [],
      terrainFocus: 'OSM Road Network',
      surfaceType: 'Tag check unavailable',
      auditedWayCount: 0,
      auditFailed: true,
    };
  }

  return evaluateRouteWayTags(
    routeNodeIds,
    cached.waysById,
    cached.waysByNodeId,
    cached.nodeCoordsById,
    activity,
    safeCrossingNodes,
    cached.nodeTagsById
  );
}

/**
 * True when an OSRM step is a ferry ride. The foot and bike profiles happily "walk" across a
 * river on a ferry line, which drew routes over water where there is no bridge.
 */
export function isFerryStep(step: any): boolean {
  if (!step) return false;
  if (step.mode === 'ferry') return true;
  if (Array.isArray(step.intersections)) {
    for (const ix of step.intersections) {
      if (Array.isArray(ix?.classes) && ix.classes.includes('ferry')) return true;
    }
  }
  return false;
}

/**
 * Detects if a step maneuver explicitly indicates a freeway/motorway ramp
 */
export function isProhibitedFreewayOrRamp(step: any): boolean {
  if (!step) return false;
  if (
    step.maneuver?.type === 'on ramp' ||
    step.maneuver?.type === 'off ramp' ||
    (step.maneuver?.type === 'merge' &&
      /highway|freeway|interstate|expressway/i.test(step.name || ''))
  ) {
    return true;
  }
  return false;
}

const DIRT_NAME_RE =
  /\b(dirt|unpaved|gravel|singletrack|fire\s*road|bridle|horse\s*trail|nature\s*trail|hiking\s*trail|jeep\s*road|atv|ohv|canal\s*(?:road|path|trail|bank)|ditch\s*(?:road|bank)|levee\s*(?:road|trail)|towpath)\b/i;
const TRAILISH_NAME_RE = /\b(trail|path|track|singletrack|dirt|gravel)\b/i;

/**
 * Road bike: how strongly an OSRM step suggests dirt.
 *  - 'strong': the name says so (dirt/gravel/singletrack…) or a named Trail ridden at off-road speed.
 *  - 'weak'  : speed only (long UNNAMED stretch at walking-a-bike speed). Paved sidewalks, plazas and
 *              bridge walkways look exactly like this, so weak signals only count when the map-data
 *              (Overpass) tag check is unavailable.
 * Named streets and bridges are never flagged by speed (walking a bike against a one-way street or
 * across a bridge walkway is slow but paved).
 */
export function roadBikeStepUnpavedSignal(step: any, activity: ActivityType): 'strong' | 'weak' | null {
  if (!step || (activity !== 'road_bike' && activity !== 'bike')) return null;
  const name = String(step.name || '').trim();
  const hasLabel = !!name || !!step.ref;
  if (name && DIRT_NAME_RE.test(name)) return 'strong';
  // Numbered trail systems ("#13 Cobb", "#11 West Highland Valley") are dirt
  if (/^#\s?\d+/.test(name)) return 'strong';

  const mType = String(step.maneuver?.type || '');
  if (mType === 'roundabout' || mType === 'rotary' || mType === 'exit roundabout' || mType === 'arrive') {
    return null;
  }
  const dist = typeof step.distance === 'number' ? step.distance : 0;
  const speedMps =
    typeof step.duration === 'number' && step.duration > 0 ? dist / step.duration : Infinity;

  if (name && /\btrail\b/i.test(name) && dist >= 65 && speedMps < 3.4) return 'strong';
  if (hasLabel && !TRAILISH_NAME_RE.test(name)) return null; // named street / bridge / greenway
  if (dist >= 150 && (step.mode === 'pushing bike' || speedMps < 2.6)) return 'weak';
  return null;
}

/** Back-compat wrapper (any signal). */
export function isLikelyUnpavedRoadBikeStep(step: any, activity: ActivityType): boolean {
  return roadBikeStepUnpavedSignal(step, activity) !== null;
}

function calculateHeadingDeg(p1: [number, number], p2: [number, number]): number {
  const dLat = p2[0] - p1[0];
  const dLng = (p2[1] - p1[1]) * Math.cos((p1[0] * Math.PI) / 180);
  let deg = (Math.atan2(dLng, dLat) * 180) / Math.PI;
  if (deg < 0) deg += 360;
  return deg;
}

function calculateAngleDelta(a: number, b: number): number {
  const diff = Math.abs(a - b) % 360;
  return diff > 180 ? 360 - diff : diff;
}

/**
 * Removes "petals": places where the route goes out along a street / path and comes straight back
 * the same way (a U-turn at a waypoint, a cul-de-sac dip, a stub of path). Such a there-and-back
 * never helps connectivity, so it is folded away. Arms longer than maxArmM are kept (a long
 * retrace is a deliberate stem, and folding it would wreck the distance).
 */
export function foldRetracedSpurs(
  coordinates: [number, number][],
  maxArmM: number = 1200,
  tolM: number = 18
): [number, number][] {
  if (!coordinates || coordinates.length < 5) return coordinates || [];
  const pts = [...coordinates];
  let j = 1;
  let guard = 0;
  while (j < pts.length - 1 && guard++ < 20000) {
    // A U-turn at j: heading in vs heading out differ by more than 150°
    let a = j - 1;
    while (a > 0 && calculateDistanceMeters(pts[a], pts[j]) < 10) a--;
    let b = j + 1;
    while (b < pts.length - 1 && calculateDistanceMeters(pts[b], pts[j]) < 10) b++;
    if (
      calculateDistanceMeters(pts[a], pts[j]) < 5 ||
      calculateDistanceMeters(pts[b], pts[j]) < 5 ||
      calculateAngleDelta(calculateHeadingDeg(pts[a], pts[j]), calculateHeadingDeg(pts[j], pts[b])) < 150
    ) {
      j++;
      continue;
    }
    // Walk forward while each point lies on the way in (searching backwards from the matched spot)
    let s = j; // back-arm vertex matched so far
    let k = j + 1;
    let armM = 0;
    let tooLong = false;
    for (; k < pts.length; k++) {
      let bestS = -1;
      let bestD = Infinity;
      for (let t = s; t >= Math.max(1, s - 40); t--) {
        const d = pointToSegmentDistanceMeters(pts[k], pts[t - 1], pts[t]);
        if (d < bestD) {
          bestD = d;
          bestS = t;
        }
      }
      if (bestS < 0 || bestD > tolM) break;
      s = bestS;
      armM += calculateDistanceMeters(pts[k - 1], pts[k]);
      if (armM > maxArmM) {
        tooLong = true;
        break;
      }
    }
    const lastK = k - 1; // last point still on the way in
    const iKeep = Math.max(0, s - 1); // where the way in is rejoined
    if (tooLong || armM < 20 || lastK <= j || k >= pts.length) {
      // k === pts.length: the route ENDS on the retrace (an out-and-back leg's own turnaround)
      j++;
      continue;
    }
    pts.splice(iKeep + 1, lastK - iKeep); // join pts[iKeep] → pts[lastK + 1]
    j = Math.max(1, iKeep);
  }
  return pts;
}

/**
 * Eliminates dead-end backtrack spurs / cul-de-sac antennas (R9).
 */
export function eliminateSpursAndInAndOuts(
  coordinates: [number, number][],
  isLoop: boolean = false
): [number, number][] {
  if (!coordinates || coordinates.length < 5) return coordinates || [];

  let pts: [number, number][] = [...coordinates];
  let changed = true;
  let passes = 0;

  while (changed && passes < 10) {
    changed = false;
    passes++;

    for (let i = 0; i < pts.length - 4; i++) {
      let accumulatedPathM = 0;
      let maxReachM = 0;
      let bestK = -1;

      for (let k = i + 1; k < Math.min(pts.length, i + 80); k++) {
        accumulatedPathM += calculateDistanceMeters(pts[k - 1], pts[k]);
        if (accumulatedPathM > 500) break;

        const gapDist = calculateDistanceMeters(pts[i], pts[k]);
        if (gapDist > maxReachM) maxReachM = gapDist;

        if (k >= i + 3) {
          if (isLoop && i <= 1 && k >= pts.length - 3) continue;

          if (
            accumulatedPathM >= 25 &&
            gapDist <= 8 &&
            maxReachM >= 20 &&
            gapDist < maxReachM * 0.25
          ) {
            bestK = k;
          }
        }
      }

      if (bestK !== -1) {
        pts.splice(i + 1, bestK - i - 1);
        changed = true;
        break;
      }
    }
  }

  const clean: [number, number][] = [];
  for (let i = 0; i < pts.length; i++) {
    if (clean.length === 0 || calculateDistanceMeters(clean[clean.length - 1], pts[i]) >= 1.0) {
      clean.push(pts[i]);
    }
  }
  if (pts.length > 1 && clean[clean.length - 1] !== pts[pts.length - 1]) {
    clean.push(pts[pts.length - 1]);
  }

  // Longer there-and-back petals (up to 1.2 km each way) the short-window pass above can't see
  return foldRetracedSpurs(clean);
}

function rdpSimplifyRange(
  points: [number, number][],
  epsilonMeters: number
): [number, number][] {
  if (points.length <= 2) return points;

  let maxDist = 0;
  let splitIdx = 0;
  const start = points[0];
  const end = points[points.length - 1];

  for (let i = 1; i < points.length - 1; i++) {
    const d = pointToSegmentDistanceMeters(points[i], start, end);
    if (d > maxDist) {
      maxDist = d;
      splitIdx = i;
    }
  }

  if (maxDist > epsilonMeters && splitIdx > 0 && splitIdx < points.length - 1) {
    const left = rdpSimplifyRange(points.slice(0, splitIdx + 1), epsilonMeters);
    const right = rdpSimplifyRange(points.slice(splitIdx), epsilonMeters);
    return [...left.slice(0, -1), ...right];
  }

  return [start, end];
}

/**
 * Eliminates small lateral sidewalk/curb-cut jogs along straight corridors (R1).
 */
export function minimizeMicroTurns(
  coordinates: [number, number][],
  isClosedCircuit: boolean = false
): [number, number][] {
  if (!coordinates || coordinates.length < 4) return coordinates || [];

  let pts: [number, number][] = [...coordinates];
  let changed = true;
  let passes = 0;

  while (changed && passes < 4) {
    changed = false;
    passes++;

    for (let i = 1; i < pts.length - 3; i++) {
      let prevIdx = i - 1;
      while (prevIdx > 0 && calculateDistanceMeters(pts[prevIdx], pts[i]) < 8) {
        prevIdx--;
      }
      if (calculateDistanceMeters(pts[prevIdx], pts[i]) < 6) continue;
      const headingBefore = calculateHeadingDeg(pts[prevIdx], pts[i]);

      let removed = false;
      for (let j = Math.min(pts.length - 2, i + 12); j >= i + 2; j--) {
        const chordM = calculateDistanceMeters(pts[i], pts[j]);
        if (chordM < 8 || chordM > 75) continue;

        let nextIdx = j + 1;
        while (nextIdx < pts.length - 1 && calculateDistanceMeters(pts[j], pts[nextIdx]) < 8) {
          nextIdx++;
        }
        if (calculateDistanceMeters(pts[j], pts[nextIdx]) < 6) continue;

        const headingChord = calculateHeadingDeg(pts[i], pts[j]);
        const headingAfter = calculateHeadingDeg(pts[j], pts[nextIdx]);

        if (
          calculateAngleDelta(headingBefore, headingChord) > 22 ||
          calculateAngleDelta(headingChord, headingAfter) > 22 ||
          calculateAngleDelta(headingBefore, headingAfter) > 22
        ) {
          continue;
        }

        let maxDevM = 0;
        let subPathM = 0;
        for (let k = i + 1; k < j; k++) {
          const dev = pointToSegmentDistanceMeters(pts[k], pts[i], pts[j]);
          if (dev > maxDevM) maxDevM = dev;
        }
        for (let k = i; k < j; k++) {
          subPathM += calculateDistanceMeters(pts[k], pts[k + 1]);
        }

        if (maxDevM > 0.3 && maxDevM <= 6.0 && subPathM <= chordM + 10.0) {
          pts.splice(i + 1, j - i - 1);
          changed = true;
          removed = true;
          break;
        }
      }
      if (removed) break;
    }
  }

  if (pts.length >= 4) {
    if (isClosedCircuit && calculateDistanceMeters(pts[0], pts[pts.length - 1]) <= 60) {
      const mid = Math.floor(pts.length / 2);
      const firstHalf = rdpSimplifyRange(pts.slice(0, mid + 1), 1.6);
      const secondHalf = rdpSimplifyRange(pts.slice(mid), 1.6);
      pts = [...firstHalf.slice(0, -1), ...secondHalf];
    } else {
      pts = rdpSimplifyRange(pts, 1.6);
    }
  }

  return pts;
}

/**
 * Counts significant turns (>= 30° heading change across >= 15m legs)
 */
export function countSignificantTurns(coordinates: [number, number][]): number {
  if (!coordinates || coordinates.length < 3) return 0;

  let turns = 0;
  let i = 0;
  while (i < coordinates.length - 2) {
    let j = i + 1;
    while (j < coordinates.length - 1 && calculateDistanceMeters(coordinates[i], coordinates[j]) < 15) {
      j++;
    }
    if (j >= coordinates.length - 1) break;

    let k = j + 1;
    while (k < coordinates.length - 1 && calculateDistanceMeters(coordinates[j], coordinates[k]) < 15) {
      k++;
    }

    const h1 = calculateHeadingDeg(coordinates[i], coordinates[j]);
    const h2 = calculateHeadingDeg(coordinates[j], coordinates[k]);
    if (calculateAngleDelta(h1, h2) >= 30) {
      turns++;
    }
    i = j;
  }

  return turns;
}

export interface RealRoadPathResult {
  coordinates: [number, number][];
  distanceKm: number;
  safeCrossings: SafeCrossing[];
  hasProhibitedRamps: boolean;
  hasAirportProximity: boolean;
  hasHighSpeedRoad: boolean;
  hasUnpavedTrail: boolean;
  stepUnpavedPoints?: [number, number][];
  /** Road bike: speed-only hint of dirt while the map-data tag check was unavailable (not a reject). */
  suspectUnpaved?: boolean;
  /** Road bike: surfaces were checked (Overpass tags and/or the Postpass unpaved-path index). */
  surfaceVerified?: boolean;
  /** Run: crossings were checked (Overpass node check, or geometric check on Postpass data). */
  crossingsVerified?: boolean;
  /** Run: metres through parking-lot aisles / drive-throughs (checked part of the route). */
  parkingM?: number;
  /** Run / road bike: share (0–1) of the checked part running along a busy road. */
  busyRoadShare?: number;
  /** Road bike: metres on untagged paths that might be unpaved (ranked down, never rejected). */
  softUnpavedM?: number;
  /** Run: share of the checked part along trunk / primary or 4+ lane roads (0–1). */
  majorRoadShare?: number;
  /** Share of the checked part through / beside industrial land, quarries, construction sites. */
  industrialShare?: number;
  /** Run: metres along freeways / expressways / their ramps (checked part). */
  highwayM?: number;
  routeNodeIds?: number[];
  audit?: RouteTagAuditResult;
}

export function getFossgisEndpoints(
  coordString: string,
  activity: ActivityType,
  allowUTurns: boolean,
  preferRoadLayout: boolean,
  includeAlternatives: boolean = false
): string[] {
  const continueStraight = allowUTurns ? '' : '&continue_straight=true';
  const alternatives = includeAlternatives ? '&alternatives=true' : '';
  const extraParams = `${continueStraight}${alternatives}&steps=true&annotations=nodes,distance,duration`;

  // C-2: Never use car-only demo routers. Use FOSSGIS routed-bike / routed-foot only.
  if (activity === 'hike' || (activity === 'run' && !preferRoadLayout) || activity === 'run') {
    return [
      `https://routing.openstreetmap.de/routed-foot/route/v1/driving/${coordString}?overview=full&geometries=geojson${extraParams}`,
      `https://routing.openstreetmap.de/routed-bike/route/v1/driving/${coordString}?overview=full&geometries=geojson${extraParams}`,
    ];
  }
  if (activity === 'mountain_bike') {
    return [
      `https://routing.openstreetmap.de/routed-bike/route/v1/driving/${coordString}?overview=full&geometries=geojson${extraParams}`,
      `https://routing.openstreetmap.de/routed-foot/route/v1/driving/${coordString}?overview=full&geometries=geojson${extraParams}`,
    ];
  }
  // road_bike / bike: strictly FOSSGIS routed-bike
  return [
    `https://routing.openstreetmap.de/routed-bike/route/v1/driving/${coordString}?overview=full&geometries=geojson${extraParams}`,
  ];
}

/**
 * Keeps only the OSM node IDs (and leg steps) that fall within the first `maxKm` of the route.
 * Out & Back routes are routed past the turnaround and then sliced; auditing the unused tail
 * flagged dirt the rider never touches, which disqualified every clean candidate and let the
 * distance-closest (often dirty) fallback win.
 */
export function trimNodeIdsToDistance(
  rawCoords: [number, number][],
  nodeIds: number[],
  maxKm?: number
): number[] {
  if (!maxKm || maxKm <= 0 || nodeIds.length === 0) return nodeIds;
  // OSRM returns one annotation node per geometry vertex per leg; multi-leg routes repeat the
  // junction node, so drop consecutive duplicates before aligning with the geometry.
  const deduped = nodeIds.filter((id, i) => i === 0 || id !== nodeIds[i - 1]);
  if (deduped.length !== rawCoords.length) return nodeIds; // can't align safely: audit everything
  nodeIds = deduped;
  const limitM = maxKm * 1000 + 60;
  const kept: number[] = [nodeIds[0]];
  let cumM = 0;
  for (let i = 1; i < rawCoords.length; i++) {
    cumM += calculateDistanceMeters(rawCoords[i - 1], rawCoords[i]);
    if (cumM > limitM) break;
    kept.push(nodeIds[i]);
  }
  return kept;
}

/**
 * Finds sustained slow stretches in OSRM per-segment annotations (distance/duration).
 * Returns one representative point per stretch. Only the first `withinKm` km are checked.
 */
export function findSlowUnpavedStretches(
  route: any,
  rawCoords: [number, number][],
  withinKm?: number,
  maxSpeedMps: number = 2.6,
  minStretchM: number = 150
): [number, number][] {
  const points: [number, number][] = [];
  const limitM = withinKm && withinKm > 0 ? withinKm * 1000 + 60 : Infinity;
  let coordOffset = 0;
  let cumM = 0;
  let runM = 0;
  let runStartIdx = -1;

  const closeRun = (endIdx: number) => {
    if (runM >= minStretchM && runStartIdx >= 0) {
      const mid = Math.min(rawCoords.length - 1, Math.round((runStartIdx + endIdx) / 2));
      if (rawCoords[mid]) points.push(rawCoords[mid]);
    }
    runM = 0;
    runStartIdx = -1;
  };

  for (const leg of route?.legs || []) {
    const dists: unknown = leg?.annotation?.distance;
    const durs: unknown = leg?.annotation?.duration;
    if (!Array.isArray(dists) || !Array.isArray(durs) || dists.length !== durs.length) {
      coordOffset += Array.isArray(dists) ? dists.length : 0;
      continue;
    }
    // Which step each segment belongs to: slow segments on NAMED streets/bridges are not dirt
    const steps: any[] = Array.isArray(leg?.steps) ? leg.steps : [];
    const stepEnds: number[] = [];
    let acc = 0;
    for (const st of steps) {
      acc += typeof st?.distance === 'number' ? st.distance : 0;
      stepEnds.push(acc);
    }
    let legM = 0;
    let stepIdx = 0;
    for (let j = 0; j < dists.length; j++) {
      const d = Number(dists[j]);
      const t = Number(durs[j]);
      const idx = coordOffset + j;
      if (cumM > limitM) break;
      cumM += Number.isFinite(d) ? d : 0;
      const segMid = legM + (Number.isFinite(d) ? d / 2 : 0);
      legM += Number.isFinite(d) ? d : 0;
      while (stepIdx < stepEnds.length - 1 && segMid > stepEnds[stepIdx]) stepIdx++;
      if (!Number.isFinite(d) || !Number.isFinite(t) || d <= 0) continue;
      const st = steps[stepIdx];
      const stName = String(st?.name || '').trim();
      const namedPaved = (stName || st?.ref) && !TRAILISH_NAME_RE.test(stName) && !DIRT_NAME_RE.test(stName);
      const speed = t > 0 ? d / t : Infinity;
      if (speed < maxSpeedMps && !namedPaved) {
        if (runStartIdx < 0) runStartIdx = idx;
        runM += d;
      } else {
        closeRun(idx);
      }
    }
    closeRun(coordOffset + dists.length);
    coordOffset += dists.length;
  }
  return points;
}

function inspectOslRouteCandidate(
  route: any,
  activity: ActivityType,
  skipSpurPruning: boolean,
  airportZones: AirportZone[],
  auditWithinKm?: number
): {
  cleanCoords: [number, number][];
  distKm: number;
  hasProhibitedRamps: boolean;
  hasAirportProximity: boolean;
  hasStepUnpaved: boolean;
  /** Name-based dirt evidence (always trusted). hasStepUnpaved also includes weak speed-only hints. */
  hasStrongUnpaved: boolean;
  stepUnpavedPoints: [number, number][];
  routeNodeIds: number[];
} | null {
  const rawCoords: [number, number][] = (route?.geometry?.coordinates || []).map(
    ([lng, lat]: [number, number]) => [lat, lng]
  );
  if (rawCoords.length < 2) return null;

  const prunedCoords = skipSpurPruning
    ? rawCoords
    : eliminateSpursAndInAndOuts(rawCoords, false);
  const cleanCoords = minimizeMicroTurns(prunedCoords, false);
  const distKm = calculateTotalDistanceKm(cleanCoords);

  let hasProhibitedRamps = false;
  let hasAirportProximity = false;
  let hasStepUnpaved = false;
  let hasStrongUnpaved = false;
  const stepUnpavedPoints: [number, number][] = [];
  const routeNodeIds: number[] = [];

  let stepStartM = 0;
  const stepLimitM = auditWithinKm && auditWithinKm > 0 ? auditWithinKm * 1000 + 60 : Infinity;
  for (const leg of route.legs || []) {
    if (Array.isArray(leg.annotation?.nodes)) {
      for (const nid of leg.annotation.nodes) {
        if (typeof nid === 'number') routeNodeIds.push(nid);
      }
    }
    for (const step of leg.steps || []) {
      const thisStepStartM = stepStartM;
      stepStartM += typeof step.distance === 'number' ? step.distance : 0;
      // Ignore steps that begin after the part of the route that is actually used.
      if (thisStepStartM > stepLimitM) continue;
      if (isProhibitedFreewayOrRamp(step)) {
        hasProhibitedRamps = true;
      }
      // Ferries are never part of a run/ride/hike: reject the candidate exactly like a freeway ramp
      // (every generator, Out & Back leg and GPS Art already drops those).
      if (isFerryStep(step)) {
        hasProhibitedRamps = true;
      }
      if (isAirportInfrastructure(undefined, step.name, step.ref)) {
        hasAirportProximity = true;
      }
      const signal = roadBikeStepUnpavedSignal(step, activity);
      if (signal) {
        hasStepUnpaved = true;
        if (signal === 'strong') hasStrongUnpaved = true;
        const loc = step.maneuver?.location;
        if (Array.isArray(loc) && typeof loc[1] === 'number' && typeof loc[0] === 'number') {
          const pt: [number, number] = [loc[1], loc[0]];
          if (!stepUnpavedPoints.some((p) => calculateDistanceMeters(p, pt) < 120)) {
            stepUnpavedPoints.push(pt);
          }
        }
      }
    }
  }

  // Road bike: per-segment speed check (weak signal). A long (>= 150 m) slow stretch that is not
  // on a named street/bridge counts as possible dirt — but only when the Overpass tag check fails.
  if (activity === 'road_bike' || activity === 'bike') {
    const slow = findSlowUnpavedStretches(route, rawCoords, auditWithinKm);
    if (slow.length > 0) {
      hasStepUnpaved = true;
      for (const pt of slow) {
        if (!stepUnpavedPoints.some((p) => calculateDistanceMeters(p, pt) < 120)) {
          stepUnpavedPoints.push(pt);
        }
      }
    }
  }

  if (
    !hasAirportProximity &&
    airportZones.length > 0 &&
    cleanCoords.some((c) => isPointNearAirportZone(c, airportZones))
  ) {
    hasAirportProximity = true;
  }

  return {
    cleanCoords,
    distKm,
    hasProhibitedRamps,
    hasAirportProximity,
    hasStepUnpaved,
    hasStrongUnpaved,
    stepUnpavedPoints,
    routeNodeIds: trimNodeIdsToDistance(rawCoords, routeNodeIds, auditWithinKm),
  };
}

/**
 * Fetches real-road geometry exclusively from FOSSGIS OSRM (`routed-bike` / `routed-foot`)
 * using throttledFetch (C-15), requests `annotations=nodes`, and optionally audits OSM way tags (C-5).
 */
export async function fetchRealRoadPath(
  waypoints: [number, number][],
  activity: ActivityType,
  options: {
    skipSpurPruning?: boolean;
    allowUTurns?: boolean;
    safeCrossingNodes?: SafeCrossingNode[];
    preferRoadLayout?: boolean;
    airportZones?: AirportZone[];
    budget?: RoutingBudget;
    skipOverpassAudit?: boolean;
    /** Only audit/flag the first N km (Out & Back outbound legs are sliced at half distance). */
    auditWithinKm?: number;
  } = {}
): Promise<RealRoadPathResult | null> {
  if (waypoints.length < 2) return null;

  const {
    skipSpurPruning = false,
    allowUTurns = false,
    safeCrossingNodes = [],
    preferRoadLayout = activity !== 'hike' && activity !== 'run',
    airportZones = [],
    budget,
    skipOverpassAudit = false,
    auditWithinKm,
  } = options;

  const coordString = waypoints
    .map(([lat, lng]) => `${lng.toFixed(6)},${lat.toFixed(6)}`)
    .join(';');
  const includeAlternatives =
    waypoints.length === 2 && (activity === 'road_bike' || activity === 'bike');
  const endpoints = getFossgisEndpoints(
    coordString,
    activity,
    allowUTurns,
    preferRoadLayout,
    includeAlternatives
  );

  for (const url of endpoints) {
    if (budgetSpent(budget)) {
      break;
    }

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 5500);

    try {
      if (budget) budget.used += 1;
      const response = await throttledFetch(url, { signal: controller.signal }, 1100, 1);
      clearTimeout(timeoutId);

      if (!response.ok) continue;

      const data = await response.json();
      if (data.code !== 'Ok' || !data.routes || data.routes.length === 0) continue;

      const parsedCandidates = data.routes
        .map((r: any) =>
          inspectOslRouteCandidate(r, activity, skipSpurPruning, airportZones, auditWithinKm)
        )
        .filter((c: any): c is NonNullable<typeof c> => Boolean(c));

      if (parsedCandidates.length === 0) continue;

      // Prefer a candidate without ramps, airport proximity, or unpaved step warnings
      const picked =
        parsedCandidates.find(
          (c: any) => !c.hasProhibitedRamps && !c.hasAirportProximity && !c.hasStepUnpaved
        ) ??
        parsedCandidates.find((c: any) => !c.hasProhibitedRamps && !c.hasAirportProximity) ??
        parsedCandidates[0];

      if (skipOverpassAudit) {
        return {
          coordinates: picked.cleanCoords,
          distanceKm: picked.distKm,
          safeCrossings: [],
          hasProhibitedRamps: picked.hasProhibitedRamps,
          hasAirportProximity: picked.hasAirportProximity,
          hasHighSpeedRoad: false,
          hasUnpavedTrail: picked.hasStrongUnpaved,
          suspectUnpaved: picked.hasStepUnpaved && !picked.hasStrongUnpaved,
          stepUnpavedPoints: picked.stepUnpavedPoints,
          routeNodeIds: picked.routeNodeIds,
        };
      }

      // Planning checks come from the Postpass street data (update 20). The exact OSM tag check
      // (Overpass) runs once, on the finished route only, in generateFullRoute.
      let chosen = picked;
      let audit = postpassPlanningAudit(picked.cleanCoords, auditWithinKm);

      // Surface verdict: real OSM tags when the check worked (plus name-based evidence);
      // speed-only hints count only when the tag check failed.
      // Surface verdict = Overpass tags (if they answered) + dirt words in step names + the Postpass
      // unpaved-path index (if loaded for this area). Speed-only hints never reject (paved
      // walkways look the same); they only lower the score when nothing could be verified.
      const isRoadBikeHere = activity === 'road_bike' || activity === 'bike';
      const indexCheck = (c: typeof picked) => {
        if (!isRoadBikeHere) return null;
        const idx = getUnpavedIndexFor(c.cleanCoords);
        return idx ? findUnpavedAlongRoute(idx, c.cleanCoords, { withinKm: auditWithinKm }) : null;
      };
      const unpavedVerdict = (c: typeof picked, a: RouteTagAuditResult) =>
        a.hasUnpavedTrail || c.hasStrongUnpaved || !!indexCheck(c)?.found;

      // If Route 0 hit unpaved ways and an alternative exists, check it
      if (
        (activity === 'road_bike' || activity === 'bike') &&
        unpavedVerdict(picked, audit) &&
        parsedCandidates.length > 1
      ) {
        for (const alt of parsedCandidates) {
          if (alt === picked) continue;
          if (alt.hasProhibitedRamps || alt.hasAirportProximity || alt.hasStrongUnpaved) continue;
          const altAudit = postpassPlanningAudit(alt.cleanCoords, auditWithinKm);
          const altIndex = indexCheck(alt);
          const altVerifiedClean = altAudit.auditFailed
            ? altIndex !== null && !altIndex.found
            : !altAudit.hasUnpavedTrail && !altAudit.hasHighSpeedRoad && !altIndex?.found;
          if (altVerifiedClean) {
            chosen = alt;
            audit = altAudit;
            break;
          }
        }
      }

      const chosenIndex = indexCheck(chosen);
      const surfaceVerified =
        !audit.auditFailed ||
        (chosenIndex !== null && unpavedIndexCoverage(chosen.cleanCoords, auditWithinKm) >= 0.95);
      const softIdx = isRoadBikeHere ? getUnpavedIndexFor(chosen.cleanCoords)?.soft : undefined;
      const softUnpavedM = softIdx
        ? findUnpavedAlongRoute(softIdx, chosen.cleanCoords, { withinKm: auditWithinKm }).totalM
        : undefined;

      // Street-safety context (Postpass): crossings when Overpass is down, parking lots, busy roads
      let crossings = audit.crossings;
      let crossingsVerified = !audit.auditFailed;
      let parkingM: number | undefined;
      let majorRoadShare: number | undefined;
      let industrialShareV: number | undefined;
      let highwayM: number | undefined;
      let busyRoadShare: number | undefined;
      const wantsContext = activity === 'run' || isRoadBikeHere;
      const ctx = wantsContext ? getAreaContextFor(chosen.cleanCoords, auditWithinKm) : null;
      if (ctx) {
        if (audit.auditFailed) {
          crossings = detectCrossingsGeometric(ctx, chosen.cleanCoords, auditWithinKm);
          crossingsVerified = true;
        }
        const checkedKm = auditWithinKm && auditWithinKm > 0 ? Math.min(auditWithinKm, chosen.distKm) : chosen.distKm;
        industrialShareV = industrialShare(ctx, chosen.cleanCoords, auditWithinKm);
        if (activity === 'run') {
          parkingM = parkingLotMetres(ctx, chosen.cleanCoords, auditWithinKm);
          majorRoadShare = Math.min(1, majorRoadMetres(ctx, chosen.cleanCoords, auditWithinKm) / Math.max(1, checkedKm * 1000));
          highwayM = highwayRoadMetres(ctx, chosen.cleanCoords, auditWithinKm);
        }
        // Road bike: only busy roads WITHOUT a bike lane / track count against the route
        busyRoadShare = Math.min(
          1,
          busyRoadMetres(ctx, chosen.cleanCoords, auditWithinKm, isRoadBikeHere) / Math.max(1, checkedKm * 1000)
        );
      }
      return {
        coordinates: chosen.cleanCoords,
        distanceKm: chosen.distKm,
        safeCrossings: crossings,
        crossingsVerified,
        parkingM,
        busyRoadShare,
        softUnpavedM,
        majorRoadShare,
        industrialShare: industrialShareV,
        highwayM,
        hasProhibitedRamps: chosen.hasProhibitedRamps || audit.hasProhibitedRamps,
        hasAirportProximity: chosen.hasAirportProximity,
        hasHighSpeedRoad: audit.hasHighSpeedRoad,
        hasUnpavedTrail: unpavedVerdict(chosen, audit),
        suspectUnpaved: !surfaceVerified && chosen.hasStepUnpaved && !chosen.hasStrongUnpaved,
        surfaceVerified: isRoadBikeHere ? surfaceVerified : undefined,
        stepUnpavedPoints: [
          ...chosen.stepUnpavedPoints,
          ...(audit.unpavedPoints ?? []),
          ...(chosenIndex?.points ?? []),
        ],
        routeNodeIds: chosen.routeNodeIds,
        audit,
      };
    } catch {
      clearTimeout(timeoutId);
    }
  }

  return null;
}

/**
 * Snaps an arbitrary coordinate to the nearest real road using the SAME FOSSGIS profile
 * used for routing (C-2).
 */
export async function snapPointToNearestRoad(
  lat: number,
  lng: number,
  activity: ActivityType = 'run',
  preferRoadLayout: boolean = false,
  budget?: RoutingBudget
): Promise<[number, number]> {
  if (budget && budget.used >= budget.maxCalls) {
    return [lat, lng];
  }

  const service =
    activity === 'hike' || (activity === 'run' && !preferRoadLayout)
      ? 'routed-foot'
      : 'routed-bike';
  const url = `https://routing.openstreetmap.de/${service}/nearest/v1/driving/${lng.toFixed(
    6
  )},${lat.toFixed(6)}`;

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 3500);
  try {
    if (budgetSpent(budget)) {
      clearTimeout(timeoutId);
      return null;
    }
    if (budget) budget.used += 1;
    const res = await throttledFetch(url, { signal: controller.signal }, 1100, 1);
    clearTimeout(timeoutId);
    if (res.ok) {
      const data = await res.json();
      if (data.code === 'Ok' && data.waypoints && data.waypoints.length > 0) {
        const loc = data.waypoints[0].location;
        return [loc[1], loc[0]];
      }
    }
  } catch {
    clearTimeout(timeoutId);
  }
  return [lat, lng];
}

/**
 * Snaps multi-waypoint sequence onto real streets via FOSSGIS. Never returns straight lines (C-3).
 */
export async function snapWaypointsToRealRoads(
  waypoints: [number, number][],
  activity: ActivityType,
  options: {
    allowUTurns?: boolean;
    preferRoadLayout?: boolean;
    safeCrossingNodes?: SafeCrossingNode[];
    airportZones?: AirportZone[];
    budget?: RoutingBudget;
    skipOverpassAudit?: boolean;
  } = {}
): Promise<RealRoadPathResult | null> {
  if (waypoints.length < 2) return null;

  const cleanWaypoints: [number, number][] = [waypoints[0]];
  for (let i = 1; i < waypoints.length; i++) {
    const prev = cleanWaypoints[cleanWaypoints.length - 1];
    const curr = waypoints[i];
    if (calculateDistanceMeters(prev, curr) >= 3.0) {
      cleanWaypoints.push(curr);
    }
  }
  if (cleanWaypoints.length < 2) return null;

  // Primary strategy: single unbroken FOSSGIS query
  if (cleanWaypoints.length <= 100) {
    const full = await fetchRealRoadPath(cleanWaypoints, activity, {
      ...options,
      skipSpurPruning: true,
    });
    if (full && full.coordinates.length >= 2) {
      return full;
    }
  }

  // Fallback chunking if waypoint count > 100 or single query failed
  const chunkSize = 18;
  const allCoords: [number, number][] = [];
  let hasProhibitedRamps = false;
  let hasAirportProximity = false;
  let hasHighSpeedRoad = false;
  let hasUnpavedTrail = false;
  const allCrossings: SafeCrossing[] = [];
  const allRouteNodeIds: number[] = [];
  let lastAudit: RouteTagAuditResult | undefined;

  for (let i = 0; i < cleanWaypoints.length - 1; i += chunkSize - 1) {
    if (options.budget && options.budget.used >= options.budget.maxCalls) break;
    const chunk = cleanWaypoints.slice(i, Math.min(cleanWaypoints.length, i + chunkSize));
    if (chunk.length < 2) break;

    const roadResult = await fetchRealRoadPath(chunk, activity, {
      ...options,
      skipSpurPruning: true,
    });
    if (!roadResult || roadResult.coordinates.length < 2) {
      return null; // Never join broken chunks with straight lines (C-3)
    }

    if (allCoords.length > 0) allCoords.push(...roadResult.coordinates.slice(1));
    else allCoords.push(...roadResult.coordinates);

    hasProhibitedRamps = hasProhibitedRamps || roadResult.hasProhibitedRamps;
    hasAirportProximity = hasAirportProximity || roadResult.hasAirportProximity;
    hasHighSpeedRoad = hasHighSpeedRoad || roadResult.hasHighSpeedRoad;
    hasUnpavedTrail = hasUnpavedTrail || roadResult.hasUnpavedTrail;
    allCrossings.push(...roadResult.safeCrossings);
    if (roadResult.routeNodeIds) allRouteNodeIds.push(...roadResult.routeNodeIds);
    if (roadResult.audit) lastAudit = roadResult.audit;
  }

  if (allCoords.length < 2) return null;

  return {
    coordinates: allCoords,
    distanceKm: calculateTotalDistanceKm(allCoords),
    safeCrossings: allCrossings,
    hasProhibitedRamps,
    hasAirportProximity,
    hasHighSpeedRoad,
    hasUnpavedTrail,
    routeNodeIds: allRouteNodeIds,
    audit: lastAudit,
  };
}

/**
 * Calibrates open paths to target distance by trimming along existing real-road polyline (C-8).
 */
export function enforceDistanceTolerance(
  coordinates: [number, number][],
  targetDistanceKm: number,
  tolerancePercent: number = 0.05
): [number, number][] {
  if (coordinates.length < 4) return coordinates;

  const currentDistKm = calculateTotalDistanceKm(coordinates);
  const minAllowed = targetDistanceKm * (1 - tolerancePercent);
  const maxAllowed = targetDistanceKm * (1 + tolerancePercent);

  const isClosedCircuit =
    calculateDistanceMeters(coordinates[0], coordinates[coordinates.length - 1]) <= 50;

  if (currentDistKm >= minAllowed && currentDistKm <= maxAllowed) {
    return coordinates;
  }

  if (currentDistKm > maxAllowed && !isClosedCircuit) {
    const targetCutM = targetDistanceKm * 1000;
    const trimmed: [number, number][] = [coordinates[0]];
    let accumulatedM = 0;

    for (let i = 0; i < coordinates.length - 1; i++) {
      const stepM = calculateDistanceMeters(coordinates[i], coordinates[i + 1]);
      if (accumulatedM + stepM >= targetCutM) {
        const remainingM = targetCutM - accumulatedM;
        const fraction = stepM > 0 ? remainingM / stepM : 0;
        trimmed.push([
          coordinates[i][0] + (coordinates[i + 1][0] - coordinates[i][0]) * fraction,
          coordinates[i][1] + (coordinates[i + 1][1] - coordinates[i][1]) * fraction,
        ]);
        return trimmed;
      }
      accumulatedM += stepM;
      trimmed.push(coordinates[i + 1]);
    }
    return trimmed;
  }

  return coordinates;
}

/**
 * Generates radial loop guide waypoints anchored on greenways/parks/trails first,
 * never aiming waypoints at crossings (C-7).
 */
const LOOP_QUADRANT_OFFSETS = [0, Math.PI / 2, -Math.PI / 2, Math.PI];

function createLoopWaypoints(
  start: LatLng,
  radiusKm: number,
  numPoints: number = 4,
  corridors: CorridorNode[] = [],
  airportZones: AirportZone[] = [],
  activity: ActivityType = 'run',
  passIndex: number = 1,
  variantIndex: number = 0,
  preferPavedStreetsOnly: boolean = false,
  /** Hike/MTB: direction with the most trail (overrides the corridor-centroid bearing). */
  preferredBearing?: number
): [number, number][] {
  const latRad = (start.lat * Math.PI) / 180;
  const kmPerLat = 111.0;
  const kmPerLng = 111.0 * Math.cos(latRad);

  const activityOffset = getActivityBearingOffsetRad(activity);
  const variantRotation = variantIndex * 1.45; // ~83 deg per repeat click to sweep new sectors
  const passQuadOffset = LOOP_QUADRANT_OFFSETS[(Math.max(1, passIndex) - 1) % LOOP_QUADRANT_OFFSETS.length];

  let centerBearing = (activityOffset + variantRotation + passQuadOffset) % (2 * Math.PI);
  if (corridors.length > 0) {
    let preferredPool: CorridorNode[] = [];
    if (activity === 'mountain_bike') {
      const mtbNodes = corridors.filter((c) => c.type === 'mtb_trail');
      const gravelNodes = corridors.filter((c) => c.type === 'gravel_path');
      preferredPool = mtbNodes.length > 0 ? mtbNodes : gravelNodes;
    } else if (activity === 'road_bike' || activity === 'bike') {
      preferredPool = preferPavedStreetsOnly
        ? corridors.filter((c) => c.type === 'quiet_street' || c.type === 'bike_lane')
        : corridors.filter((c) => c.type === 'bike_lane' || c.type === 'greenway');
      if (preferredPool.length === 0) {
        preferredPool = corridors.filter((c) => c.type === 'quiet_street');
      }
    } else if (activity === 'run') {
      const tier1 = corridors.filter((c) => c.type === 'greenway' || c.type === 'park');
      preferredPool =
        tier1.length > 0 ? tier1 : corridors.filter((c) => c.type === 'quiet_street');
    } else if (activity === 'hike') {
      preferredPool = corridors.filter((c) => c.type === 'trail');
    }

    const hasDistinctPreferred = preferredPool.length > 0;
    const pool = hasDistinctPreferred ? preferredPool : corridors;
    const nearestTop = pool.slice(0, 12);
    const centroidLat = nearestTop.reduce((acc, c) => acc + c.lat, 0) / nearestTop.length;
    const centroidLng = nearestTop.reduce((acc, c) => acc + c.lng, 0) / nearestTop.length;
    const baseCentroidBearing = Math.atan2(
      centroidLat - start.lat,
      (centroidLng - start.lng) * Math.cos(latRad)
    );
    centerBearing =
      baseCentroidBearing +
      (hasDistinctPreferred ? 0 : activityOffset) +
      variantRotation +
      passQuadOffset;
  }

  if (typeof preferredBearing === 'number' && Number.isFinite(preferredBearing)) {
    // Keep the pass sweep small so every pass stays on the trail side of the pin
    centerBearing = preferredBearing + (passQuadOffset === Math.PI ? 0 : passQuadOffset * 0.35);
  }

  // Rotate bearing away from any airport boundary
  for (let rot = 0; rot < 4; rot++) {
    const testLat = start.lat + (radiusKm / kmPerLat) * Math.sin(centerBearing);
    const testLng = start.lng + (radiusKm / kmPerLng) * Math.cos(centerBearing);
    if (!isPointNearAirportZone([testLat, testLng], airportZones)) break;
    centerBearing = (centerBearing + Math.PI / 2) % (2 * Math.PI);
  }

  const centerLat = start.lat + (radiusKm / kmPerLat) * Math.sin(centerBearing);
  const centerLng = start.lng + (radiusKm / kmPerLng) * Math.cos(centerBearing);

  const startAngle = Math.atan2(start.lat - centerLat, (start.lng - centerLng) * Math.cos(latRad));
  const waypoints: [number, number][] = [[start.lat, start.lng]];
  const dir = (passIndex + variantIndex) % 2 === 0 ? 1 : -1;

  for (let i = 1; i < numPoints; i++) {
    const fraction = i / numPoints;
    const targetAngle = startAngle + dir * fraction * 2 * Math.PI;
    const theoreticalLat = centerLat + (radiusKm / kmPerLat) * Math.sin(targetAngle);
    const theoreticalLng = centerLng + (radiusKm / kmPerLng) * Math.cos(targetAngle);

    if (corridors.length > 0) {
      let closestNode: CorridorNode | null = null;
      let closestPt: [number, number] | null = null;
      let minWeightedDist = Infinity;
      const isCore = i !== 1 && i !== numPoints - 1;

      for (const node of corridors) {
        if (
          (activity === 'road_bike' || activity === 'bike') &&
          (node.type === 'trail' ||
            node.type === 'mtb_trail' ||
            node.type === 'gravel_path' ||
            (preferPavedStreetsOnly && node.type === 'greenway'))
        ) {
          continue;
        }
        // Hike/MTB: place the waypoint ON the trail near the planned point. Run/road bike keep
        // their previous (working) behaviour unchanged.
        const near =
          activity === 'hike' || activity === 'mountain_bike'
            ? nearestCorridorPoint(node, [theoreticalLat, theoreticalLng])
            : {
                pt: [node.lat, node.lng] as [number, number],
                distM: calculateDistanceMeters([theoreticalLat, theoreticalLng], [node.lat, node.lng]),
              };
        const d = near.distM;
        if (d >= radiusKm * 1000 * 0.7) continue;

        let weight = 1.0;
        if (activity === 'mountain_bike') {
          weight = isCore
            ? node.type === 'mtb_trail'
              ? 0.15
              : node.type === 'gravel_path'
              ? 0.3
              : node.type === 'trail'
              ? 0.45
              : 2.5
            : node.type === 'quiet_street'
            ? 0.5
            : 0.7;
        } else if (activity === 'road_bike' || activity === 'bike') {
          weight = preferPavedStreetsOnly
            ? node.type === 'bike_lane'
              ? 0.25
              : node.type === 'quiet_street'
              ? 0.35
              : 2.0
            : node.type === 'bike_lane'
            ? 0.25
            : node.type === 'greenway'
            ? 0.3
            : node.type === 'quiet_street'
            ? 0.7
            : 2.0;
        } else if (activity === 'run') {
          weight =
            node.type === 'greenway'
              ? 0.18
              : node.type === 'park'
              ? 0.25
              : node.type === 'quiet_street'
              ? 0.55
              : 2.2;
        } else if (activity === 'hike') {
          weight = node.type === 'trail' ? 0.2 : 2.5;
        }

        const weightedD = d * weight;
        if (weightedD < minWeightedDist) {
          minWeightedDist = weightedD;
          closestNode = node;
          closestPt = near.pt;
        }
      }

      if (closestNode && closestPt) {
        waypoints.push(closestPt);
        continue;
      }
    }

    waypoints.push([theoreticalLat, theoreticalLng]);
  }

  waypoints.push([start.lat, start.lng]);
  return waypoints;
}

/**
 * Builds sequential waypoints directly along a greenway/greenbelt geometry (C-7).
 */
export function buildGreenwayTraversalWaypoints(
  start: LatLng,
  targetDistanceKm: number,
  corridors: CorridorNode[],
  activity: ActivityType,
  isLoop: boolean,
  variantIndex: number = 0
): [number, number][] | null {
  const latRad = (start.lat * Math.PI) / 180;

  let gwNodes: CorridorNode[] = [];
  if (activity === 'run') {
    gwNodes = corridors.filter(
      (c) =>
        c.type === 'greenway' ||
        c.type === 'park' ||
        (c.name && /greenbelt|greenway|riverwalk|river path|esplanade/i.test(c.name))
    );
  } else if (activity === 'road_bike' || activity === 'bike') {
    gwNodes = corridors.filter(
      (c) =>
        c.type === 'greenway' ||
        c.type === 'bike_lane' ||
        (c.name && /greenbelt|greenway|cycleway|bike path/i.test(c.name))
    );
  } else if (activity === 'hike' || activity === 'mountain_bike') {
    // Follow real trails for hikes and MTB (R6)
    const allowed = trailTypesForActivity(activity);
    gwNodes = corridors.filter((c) => allowed.includes(c.type));
    if (activity === 'mountain_bike') {
      const mtbOnly = gwNodes.filter((c) => c.type === 'mtb_trail');
      if (mtbOnly.length >= 2) gwNodes = mtbOnly;
    }
  }

  if (gwNodes.length < 2) return null;

  // One greenbelt = many OSM ways with the same name. Group them, then rank greenways by how much
  // of them there is vs. how far away they are — so a long greenbelt 2.4 km away beats a short
  // park path next to the pin. Repeat clicks take the 2nd / 3rd best greenway.
  const groups = new Map<string, { nodes: CorridorNode[]; lenKm: number; entry: CorridorNode; dKm: number }>();
  for (const c of gwNodes) {
    // "Boise Greenbelt" and "Boise River Greenbelt" are the same greenbelt (it's mapped under
    // several names): any "...greenbelt" name joins one group
    const nm = (c.name || '').trim().toLowerCase();
    const key = !nm ? `way:${c.wayId}` : /greenbelt/.test(nm) ? 'greenbelt' : nm;
    const dKm = calculateDistanceMeters([start.lat, start.lng], [c.lat, c.lng]) / 1000;
    const g = groups.get(key);
    if (!g) groups.set(key, { nodes: [c], lenKm: (c.lengthM ?? 0) / 1000, entry: c, dKm });
    else {
      g.nodes.push(c);
      g.lenKm += (c.lengthM ?? 0) / 1000;
      if (dKm < g.dKm) {
        g.dKm = dKm;
        g.entry = c;
      }
    }
  }
  const reachable = [...groups.values()].filter((g) => g.dKm <= targetDistanceKm * 0.45);
  if (reachable.length === 0) return null;
  const groupScore = (g: { lenKm: number; dKm: number }) =>
    Math.min(g.lenKm, targetDistanceKm) / (1 + g.dKm * 0.7);
  reachable.sort((a, b) => groupScore(b) - groupScore(a));
  const substantial = reachable.filter((g) => g.lenKm >= 0.8);
  const pool0 = substantial.length > 0 ? substantial : reachable;
  // Repeat clicks only rotate to greenways that are nearly as good. A short named path half as good
  // as the greenbelt doesn't get a turn: the next click varies the direction along the greenbelt.
  const pool = pool0.filter((g) => groupScore(g) >= groupScore(pool0[0]) * 0.5);
  const chosen = pool[variantIndex % Math.min(3, pool.length)];
  gwNodes = chosen.nodes;
  const entryNode = chosen.entry;
  const entryDistKm = chosen.dKm;

  const greenwayDistBudgetKm = Math.max(
    0.4,
    isLoop ? targetDistanceKm - entryDistKm * 1.5 : (targetDistanceKm - entryDistKm * 2) / 2
  );

  // Collect points along matching greenway geometries
  const candidatePts: [number, number][] = [];
  for (const n of gwNodes) {
    if (n.geometry && n.geometry.length > 0) {
      candidatePts.push(...n.geometry);
    } else {
      candidatePts.push([n.lat, n.lng]);
    }
  }

  const rankedFarPts = candidatePts
    .map((pt) => {
      const dKm = calculateDistanceMeters([entryNode.lat, entryNode.lng], pt) / 1000;
      return { pt, dKm, diff: Math.abs(dKm - greenwayDistBudgetKm) };
    })
    .filter((c) => c.dKm >= 0.15)
    .sort((a, b) => a.diff - b.diff);
  if (rankedFarPts.length === 0) return null;
  const farPickIdx = Math.min(rankedFarPts.length - 1, (variantIndex * 3) % Math.max(1, rankedFarPts.length));
  const bestFarPt = rankedFarPts[farPickIdx].pt;

  const dLat = bestFarPt[0] - entryNode.lat;
  const dLng = (bestFarPt[1] - entryNode.lng) * Math.cos(latRad);
  const flowAngle = Math.atan2(dLat, dLng);

  const pathCandidates = candidatePts
    .map((pt) => {
      const nodeDLat = pt[0] - entryNode.lat;
      const nodeDLng = (pt[1] - entryNode.lng) * Math.cos(latRad);
      const projM = (nodeDLat * Math.sin(flowAngle) + nodeDLng * Math.cos(flowAngle)) * 111000;
      const crossM =
        Math.abs(-nodeDLat * Math.cos(flowAngle) + nodeDLng * Math.sin(flowAngle)) * 111000;
      const distFromEntryM = calculateDistanceMeters([entryNode.lat, entryNode.lng], pt);
      return { pt, projM, crossM, distFromEntryM };
    })
    .filter(
      (c) =>
        c.projM > 50 &&
        c.crossM < 700 &&
        c.distFromEntryM <= greenwayDistBudgetKm * 1000 * 1.35
    )
    .sort((a, b) => a.projM - b.projM);

  const greenwayWaypoints: [number, number][] = [[entryNode.lat, entryNode.lng]];
  let lastM = 0;
  for (const cand of pathCandidates) {
    if (cand.projM - lastM >= 350) {
      greenwayWaypoints.push(cand.pt);
      lastM = cand.projM;
    }
  }
  if (greenwayWaypoints.length === 1 && pathCandidates.length > 0) {
    greenwayWaypoints.push(pathCandidates[pathCandidates.length - 1].pt);
  }

  if (greenwayWaypoints.length < 2) return null;

  if (!isLoop) {
    return [[start.lat, start.lng], ...greenwayWaypoints];
  }

  const lastGwPt = greenwayWaypoints[greenwayWaypoints.length - 1];
  const returnQuietNodes = corridors.filter(
    (c) => c.type === 'quiet_street' || c.type === 'park' || c.type === 'greenway'
  );

  let returnPoint: [number, number] | null = null;
  let bestReturnScore = Infinity;
  const midLat = (lastGwPt[0] + start.lat) / 2;
  const midLng = (lastGwPt[1] + start.lng) / 2;

  for (const n of returnQuietNodes) {
    const dMid = calculateDistanceMeters([midLat, midLng], [n.lat, n.lng]);
    const dLast = calculateDistanceMeters(lastGwPt, [n.lat, n.lng]);
    const dStart = calculateDistanceMeters([start.lat, start.lng], [n.lat, n.lng]);
    if (dLast > 150 && dStart > 150 && dMid < 1500 && dMid < bestReturnScore) {
      bestReturnScore = dMid;
      returnPoint = [n.lat, n.lng];
    }
  }

  if (returnPoint) {
    return [[start.lat, start.lng], ...greenwayWaypoints, returnPoint, [start.lat, start.lng]];
  }
  return [[start.lat, start.lng], ...greenwayWaypoints, [start.lat, start.lng]];
}

/** One straight piece of real trail geometry, weighted by how "trail-like" its way is. */
export interface TrailSegment {
  a: [number, number];
  b: [number, number];
  lengthM: number;
  weight: number;
  /** Planning only: how strongly turnarounds / loop corners are pulled here (named greenbelts). */
  boost?: number;
}

/**
 * Turns hike/MTB corridors into weighted trail segments. Long unpaved trails count fully;
 * short connectors between houses and paved paths count very little. Without this, the
 * builder treated a 60 m neighbourhood footpath the same as a 3 km foothills trail.
 */
export function buildTrailSegments(
  corridors: CorridorNode[],
  activity: ActivityType
): TrailSegment[] {
  const allowed = trailTypesForActivity(activity);
  const segs: TrailSegment[] = [];
  for (const n of corridors) {
    if (!allowed.includes(n.type)) continue;
    const geom = n.geometry && n.geometry.length >= 2 ? n.geometry : null;
    if (!geom) continue;
    let wayLen = n.lengthM ?? 0;
    if (!wayLen) {
      for (let i = 1; i < geom.length; i++) wayLen += calculateDistanceMeters(geom[i - 1], geom[i]);
    }
    let w = activity === 'mountain_bike' && n.type === 'mtb_trail' ? 1.6 : 1.0;
    if (n.surface && /^(asphalt|concrete|paved|paving_stones|concrete:plates)$/i.test(n.surface)) w *= 0.25;
    if (wayLen < 150) w *= 0.15;
    else if (wayLen < 300) w *= 0.5;
    if (n.name && /trail|ridge|gulch|canyon|creek|loop|summit|peak|hill/i.test(n.name)) w *= 1.25;
    for (let i = 1; i < geom.length; i++) {
      const len = calculateDistanceMeters(geom[i - 1], geom[i]);
      if (len < 1) continue;
      segs.push({ a: geom[i - 1], b: geom[i], lengthM: len, weight: w });
    }
  }
  return segs;
}

/** Closest point on segment a-b to p (local flat-earth projection; fine at trail scale). */
function closestPointOnSegment(
  p: [number, number],
  a: [number, number],
  b: [number, number]
): [number, number] {
  const cos = Math.cos((p[0] * Math.PI) / 180);
  const ax = a[1] * cos;
  const ay = a[0];
  const bx = b[1] * cos;
  const by = b[0];
  const px = p[1] * cos;
  const py = p[0];
  const dx = bx - ax;
  const dy = by - ay;
  const len2 = dx * dx + dy * dy;
  const t = len2 > 0 ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / len2)) : 0;
  return [ay + t * dy, (ax + t * dx) / cos];
}

/** Nearest point ON a real trail (segments with weight >= minWeight) to `target`. */
export function nearestTrailPoint(
  target: [number, number],
  segs: TrailSegment[],
  minWeight: number = 0.3
): { pt: [number, number]; distM: number } | null {
  let best: [number, number] | null = null;
  let bestD = Infinity;
  for (const s of segs) {
    if (s.weight < minWeight) continue;
    const q = closestPointOnSegment(target, s.a, s.b);
    const d = calculateDistanceMeters(target, q);
    if (d < bestD) {
      bestD = d;
      best = q;
    }
  }
  return best ? { pt: best, distM: bestD } : null;
}

/**
 * Scores 12 compass directions (30° sectors) by how much weighted trail lies in each, between
 * minKm and reachKm from `origin`. Returns directions best-first. Repeat clicks use the 2nd/3rd
 * best direction, so MTB/hike variants explore different parts of the network.
 */
export function rankTrailBearings(
  origin: [number, number],
  segs: TrailSegment[],
  reachKm: number,
  minKm: number = 0.05
): { bearing: number; score: number }[] {
  const SECTORS = 12;
  const scores = new Array(SECTORS).fill(0);
  const cos = Math.cos((origin[0] * Math.PI) / 180);
  for (const s of segs) {
    const mid: [number, number] = [(s.a[0] + s.b[0]) / 2, (s.a[1] + s.b[1]) / 2];
    const dKm = calculateDistanceMeters(origin, mid) / 1000;
    if (dKm < minKm || dKm > reachKm) continue;
    const ang = Math.atan2(mid[0] - origin[0], (mid[1] - origin[1]) * cos);
    const norm = (ang + 2 * Math.PI) % (2 * Math.PI);
    const idx = Math.floor((norm / (2 * Math.PI)) * SECTORS) % SECTORS;
    const v = s.lengthM * s.weight;
    scores[idx] += v;
    scores[(idx + 1) % SECTORS] += v * 0.4;
    scores[(idx + SECTORS - 1) % SECTORS] += v * 0.4;
  }
  return scores
    .map((score, i) => ({ bearing: ((i + 0.5) / SECTORS) * 2 * Math.PI, score }))
    .filter((d) => d.score > 0)
    .sort((a, b) => b.score - a.score);
}

/**
 * Estimates the share of a route that runs on real trail by geometry (used when the Overpass
 * tag check is unavailable, so MTB/hike candidates are still ranked by trail use).
 */
export function estimateTrailShareFromSegments(
  coords: [number, number][],
  segs: TrailSegment[],
  maxDistM: number = 20
): number {
  const core = segs.filter((s) => s.weight >= 0.3);
  if (coords.length < 2 || core.length === 0) return 0;
  const padLat = maxDistM / 111000;
  let total = 0;
  let onTrail = 0;
  for (let i = 1; i < coords.length; i++) {
    const len = calculateDistanceMeters(coords[i - 1], coords[i]);
    if (len <= 0) continue;
    total += len;
    const mid: [number, number] = [
      (coords[i - 1][0] + coords[i][0]) / 2,
      (coords[i - 1][1] + coords[i][1]) / 2,
    ];
    const padLng = padLat / Math.max(0.2, Math.cos((mid[0] * Math.PI) / 180));
    for (const s of core) {
      if (
        mid[0] < Math.min(s.a[0], s.b[0]) - padLat ||
        mid[0] > Math.max(s.a[0], s.b[0]) + padLat ||
        mid[1] < Math.min(s.a[1], s.b[1]) - padLng ||
        mid[1] > Math.max(s.a[1], s.b[1]) + padLng
      ) {
        continue;
      }
      if (calculateDistanceMeters(mid, closestPointOnSegment(mid, s.a, s.b)) <= maxDistM) {
        onTrail += len;
        break;
      }
    }
  }
  return total > 0 ? onTrail / total : 0;
}

/**
 * Builds waypoints for Mountain Bike AND Hike loops that stay inside the trail network (R6).
 * Entry = the closest point on a real trail to the pin; the loop then heads in the direction
 * with the MOST trail (not toward the average of every path nearby, which pulled loops into
 * neighbourhood footpaths), and every waypoint is snapped onto real trail geometry.
 */
export function buildTrailLoopWaypoints(
  start: LatLng,
  targetDistanceKm: number,
  corridors: CorridorNode[],
  activity: ActivityType,
  variantIndex: number = 0
): [number, number][] | null {
  const latRad = (start.lat * Math.PI) / 180;
  const kmPerLat = 111.0;
  const kmPerLng = 111.0 * Math.cos(latRad);
  const startPt: [number, number] = [start.lat, start.lng];

  const segs = buildTrailSegments(corridors, activity);
  const core = segs.filter((s) => s.weight >= 0.3);
  if (core.length < 4) return null;

  const entryHit = nearestTrailPoint(startPt, core);
  if (!entryHit) return null;
  const entry = entryHit.pt;
  const entryDistKm = entryHit.distM / 1000;

  const accessKm = entryDistKm * 2 * 1.25;
  const trailBudgetKm = targetDistanceKm - accessKm;
  if (trailBudgetKm < Math.max(0.6, targetDistanceKm * 0.3)) return null;

  const loopRadiusKm = Math.min(4, Math.max(0.25, trailBudgetKm / (2 * Math.PI * 1.25)));
  const ranked = rankTrailBearings(entry, core, loopRadiusKm * 2.2 + 0.3);
  if (ranked.length === 0) return null;
  const loopDir = Math.floor(variantIndex / 3) % 2 === 0 ? 1 : -1;
  const numRing = loopRadiusKm > 1.2 ? 5 : 4;
  const maxSnapM = Math.max(250, loopRadiusKm * 1000 * 0.6);

  // Try the variant's direction first, then the remaining best directions
  const firstPick = variantIndex % Math.min(3, ranked.length);
  const order = [firstPick, ...ranked.map((_, i) => i).filter((i) => i !== firstPick)].slice(0, 4);
  let ring: [number, number][] = [];
  for (const rIdx of order) {
    const dirAngle = ranked[rIdx].bearing;
    // Loop circle passes through the entry point and extends toward the most trail
    const centerLat = entry[0] + (loopRadiusKm / kmPerLat) * Math.sin(dirAngle);
    const centerLng = entry[1] + (loopRadiusKm / kmPerLng) * Math.cos(dirAngle);
    const entryAngle = Math.atan2(entry[0] - centerLat, (entry[1] - centerLng) * Math.cos(latRad));
    const candidateRing: [number, number][] = [];
    for (let i = 1; i <= numRing; i++) {
      const angle = entryAngle + (loopDir * i * 2 * Math.PI) / (numRing + 1);
      const tLat = centerLat + (loopRadiusKm / kmPerLat) * Math.sin(angle);
      const tLng = centerLng + (loopRadiusKm / kmPerLng) * Math.cos(angle);
      const hit = nearestTrailPoint([tLat, tLng], core);
      if (!hit || hit.distM > maxSnapM) continue;
      const dup =
        calculateDistanceMeters(hit.pt, entry) < 120 ||
        candidateRing.some((p) => calculateDistanceMeters(p, hit.pt) < 120);
      if (!dup) candidateRing.push(hit.pt);
    }
    if (candidateRing.length >= 2) {
      ring = candidateRing;
      break;
    }
  }

  if (ring.length < 2) return null;

  if (entryDistKm <= 0.08) {
    return [startPt, ...ring, startPt];
  }
  return [startPt, entry, ...ring, entry, startPt];
}

/**
 * Builds the outbound leg of a Hike/MTB Out & Back along real trails: entry = closest trail
 * point to the pin, then up to 3 trail points heading AWAY from the pin in the direction with
 * the most trail. variantIndex picks the 1st/2nd/3rd best direction so repeats differ.
 */
export function buildTrailOutAndBackWaypoints(
  start: LatLng,
  targetDistanceKm: number,
  corridors: CorridorNode[],
  activity: ActivityType,
  variantIndex: number = 0
): [number, number][] | null {
  const latRad = (start.lat * Math.PI) / 180;
  const kmPerLat = 111.0;
  const kmPerLng = 111.0 * Math.cos(latRad);
  const startPt: [number, number] = [start.lat, start.lng];

  const segs = buildTrailSegments(corridors, activity);
  const core = segs.filter((s) => s.weight >= 0.3);
  if (core.length < 3) return null;

  const entryHit = nearestTrailPoint(startPt, core);
  if (!entryHit) return null;
  const entry = entryHit.pt;
  const entryDistKm = entryHit.distM / 1000;

  const halfKm = targetDistanceKm / 2;
  const trailLegKm = halfKm - entryDistKm * 1.25;
  if (trailLegKm < Math.max(0.4, halfKm * 0.3)) return null;
  const straightKm = trailLegKm / 1.25;

  const ranked = rankTrailBearings(entry, core, straightKm + 0.2, 0.15);
  if (ranked.length === 0) return null;

  const firstPick = variantIndex % Math.min(3, ranked.length);
  const order = [firstPick, ...ranked.map((_, i) => i).filter((i) => i !== firstPick)].slice(0, 4);
  let pts: [number, number][] = [];
  for (const rIdx of order) {
    const bearing = ranked[rIdx].bearing;
    const candidatePts: [number, number][] = [];
    let lastDistFromEntryM = 0;
    for (const frac of [0.35, 0.7, 1.0]) {
      const tLat = entry[0] + ((straightKm * frac) / kmPerLat) * Math.sin(bearing);
      const tLng = entry[1] + ((straightKm * frac) / kmPerLng) * Math.cos(bearing);
      const hit = nearestTrailPoint([tLat, tLng], core);
      if (!hit || hit.distM > Math.max(300, straightKm * 1000 * 0.45)) continue;
      const dFromEntry = calculateDistanceMeters(entry, hit.pt);
      // Each point must lead further out, so the route never zig-zags back toward the pin
      if (dFromEntry < lastDistFromEntryM + 100) continue;
      candidatePts.push(hit.pt);
      lastDistFromEntryM = dFromEntry;
    }
    // Need a turnaround at least ~40% of the planned trail distance out
    if (candidatePts.length > 0 && lastDistFromEntryM >= straightKm * 1000 * 0.4) {
      pts = candidatePts;
      break;
    }
  }
  if (pts.length === 0) return null;

  return entryDistKm > 0.08 ? [startPt, entry, ...pts] : [startPt, ...pts];
}

/** @deprecated kept for backwards compatibility; use buildTrailLoopWaypoints. */
export function buildMountainBikeLoopWaypoints(
  start: LatLng,
  targetDistanceKm: number,
  corridors: CorridorNode[],
  variantIndex: number = 0
): [number, number][] | null {
  return buildTrailLoopWaypoints(start, targetDistanceKm, corridors, 'mountain_bike', variantIndex);
}

/** A routed candidate considered by the Loop and Out & Back generators. */
export interface RouteCandidate {
  coords: [number, number][];
  safeCrossings: SafeCrossing[];
  routeNodeIds: number[];
  diffKm: number;
  audit?: RouteTagAuditResult;
  /** No fast-road travel and (road bike) no known unpaved surface. */
  safe: boolean;
  /** Road bike: unpaved surface detected by OSM tags or step heuristics. */
  knownUnpaved: boolean;
  /** Hike/MTB: share of the route on real trails (0–1). */
  trailShare: number;
  /** Busy-road crossings with no signal / all-way stop (only counted when the tag check worked). */
  unprotectedCrossings: number;
  /** Road bike: possible dirt from speed alone (tag check unavailable). Ranked down, not rejected. */
  suspectUnpaved: boolean;
  /** Run: of the unprotected crossings, how many are the greenway's own trail crossings. */
  greenwayCrossings?: number;
  /** Run: metres through parking lots / drive-throughs. */
  parkingM: number;
  /** Run / road bike: share of the route along busy roads (0–1). */
  busyRoadShare: number;
  /** Run / road bike: share of the route on greenways / paved paths (0–1). */
  greenShare: number;
  /** Road bike: metres on untagged paths that might be unpaved. */
  softUnpavedM: number;
  /** Run: share of the route along trunk / primary or 4+ lane roads (0–1). */
  majorRoadShare: number;
  /** Share of the route through / beside industrial land, quarries, construction sites. */
  industrialShare?: number;
  /** Run: metres along freeways / expressways / their ramps. */
  highwayM: number;
  /** Waypoints this candidate was routed through (used to re-route via protected crossings). */
  waypoints?: [number, number][];
}

function isRoadCyclingActivity(activity: ActivityType): boolean {
  return activity === 'road_bike' || activity === 'bike';
}

function isTrailActivityType(activity: ActivityType): boolean {
  return activity === 'hike' || activity === 'mountain_bike';
}

export function candidateTrailShare(
  activity: ActivityType,
  audit?: RouteTagAuditResult
): number {
  if (!audit || audit.auditFailed || audit.auditedWayCount === 0) return 0;
  if (activity === 'mountain_bike') return audit.trailShare ?? 0;
  if (activity === 'hike') return audit.pathShare ?? 0;
  return 0;
}

export function buildRouteCandidate(
  coords: [number, number][],
  res: RealRoadPathResult,
  activity: ActivityType,
  targetDistanceKm: number,
  extraNodeIds: number[] = [],
  trailSegments?: TrailSegment[],
  waypoints?: [number, number][],
  greenSegments?: TrailSegment[]
): RouteCandidate {
  const dist = calculateTotalDistanceKm(coords);
  const unprotected =
    res.crossingsVerified ?? (res.audit && !res.audit.auditFailed) ? res.safeCrossings.filter(isUnprotectedCrossing) : [];
  // Road bike: the SAME whole-route dirt check the finished route gets (update 23). Planning used
  // to check each leg only near its start, so a route could pass planning and then be refused at
  // the end ("No fully paved route") even though a paved one had been found.
  let knownUnpaved = isRoadCyclingActivity(activity) && res.hasUnpavedTrail;
  if (isRoadCyclingActivity(activity) && !knownUnpaved) {
    const idx = getUnpavedIndexFor(coords);
    if (idx && findUnpavedAlongRoute(idx, coords).found) knownUnpaved = true;
  }
  let trailShare = candidateTrailShare(activity, res.audit);
  // Tag check unavailable? Measure trail use from the trail geometry we already downloaded.
  if (
    isTrailActivityType(activity) &&
    trailSegments &&
    trailSegments.length > 0 &&
    (!res.audit || res.audit.auditFailed || res.audit.auditedWayCount === 0)
  ) {
    trailShare = estimateTrailShareFromSegments(coords, trailSegments);
  }
  return {
    coords,
    safeCrossings: res.safeCrossings,
    routeNodeIds: [...(res.routeNodeIds ?? []), ...extraNodeIds],
    diffKm: Math.abs(dist - targetDistanceKm),
    audit: res.audit,
    safe: !res.hasHighSpeedRoad && !knownUnpaved,
    knownUnpaved,
    trailShare,
    suspectUnpaved: isRoadCyclingActivity(activity) && !!res.suspectUnpaved,
    parkingM: res.parkingM ?? 0,
    busyRoadShare: res.busyRoadShare ?? 0,
    softUnpavedM: res.softUnpavedM ?? 0,
    majorRoadShare: res.majorRoadShare ?? 0,
    industrialShare: res.industrialShare ?? 0,
    highwayM: res.highwayM ?? 0,
    greenShare: greenSegments && greenSegments.length > 0 ? estimateTrailShareFromSegments(coords, greenSegments) : 0,
    unprotectedCrossings: unprotected.length,
    greenwayCrossings:
      activity === 'run' && greenSegments && greenSegments.length > 0
        ? unprotected.filter((x) => isPointOnSegments([x.lat, x.lng], greenSegments, 25)).length
        : 0,
    waypoints,
  };
}

/** True when a point lies within maxDistM of any of the segments. */
function isPointOnSegments(p: [number, number], segs: TrailSegment[], maxDistM: number): boolean {
  const padLat = maxDistM / 111000;
  const padLng = padLat / Math.max(0.2, Math.cos((p[0] * Math.PI) / 180));
  for (const s of segs) {
    if (
      p[0] < Math.min(s.a[0], s.b[0]) - padLat ||
      p[0] > Math.max(s.a[0], s.b[0]) + padLat ||
      p[1] < Math.min(s.a[1], s.b[1]) - padLng ||
      p[1] > Math.max(s.a[1], s.b[1]) + padLng
    ) {
      continue;
    }
    if (calculateDistanceMeters(p, closestPointOnSegment(p, s.a, s.b)) <= maxDistM) return true;
  }
  return false;
}

/** No traffic light / all-way stop: plain uncontrolled crossings AND marked crosswalks. */
export const isUnprotectedCrossing = (c: { type: string }) => c.type === 'uncontrolled' || c.type === 'marked_crossing';

/** A run counts as a greenway route from this share of greenway / greenbelt on. */
const RUN_GREENWAY_PREFERRED_SHARE = 0.2;

/** Each unprotected busy-road crossing on a RUN costs as much as being 30% off the distance. */
const RUN_UNPROTECTED_CROSSING_PENALTY = 0.3;

/** Lower is better. Hike/MTB trade a little distance accuracy for much more trail. */
export function scoreRouteCandidate(
  c: RouteCandidate,
  activity: ActivityType,
  targetDistanceKm: number,
  toleranceMargin: number
): number {
  const diffRatio = c.diffKm / Math.max(0.1, targetDistanceKm);
  if (isTrailActivityType(activity)) {
    // Hike/MTB: trail use matters most; distance still counts so routes stay near the target
    return (
      diffRatio * 1.5 + (diffRatio > toleranceMargin ? 0.25 : 0) + (1 - c.trailShare) * 0.8 + (c.industrialShare ?? 0) * 0.8
    );
  }
  let score = diffRatio + (diffRatio > toleranceMargin ? 0.5 : 0);
  if (isRoadCyclingActivity(activity) && c.audit?.auditFailed) score += 0.05; // prefer verified-paved
  if (c.suspectUnpaved) score += 0.3;
  if (activity === 'run') {
    // The greenway's own designed trail crossings cost less than a street route's random crossings
    const onGreen = Math.min(c.greenwayCrossings ?? 0, c.unprotectedCrossings);
    score += (c.unprotectedCrossings - onGreen) * RUN_UNPROTECTED_CROSSING_PENALTY + onGreen * 0.1;
    if (c.parkingM >= 30) score += 0.25 + c.parkingM / 1000; // parking lots / drive-throughs
    score += c.busyRoadShare * 0.8; // running beside busy roads
    score += c.majorRoadShare * 0.8; // 4+ lane arterials (on top of the busy-road share)
    score += (c.highwayM / 1000) * 4; // freeways / expressways / ramps: effectively never
    score += (1 - c.greenShare) * 0.9; // greenbelts first (stronger than road bike: runners always prefer them)
    score += (c.industrialShare ?? 0) * 1.2; // gravel yards, quarries, construction sites
  } else if (isRoadCyclingActivity(activity)) {
    score += c.busyRoadShare * 0.9; // busy streets with no bike lane
    score += (1 - c.greenShare) * 0.45; // greenbelts, bike paths & bike-lane roads
    score += (c.softUnpavedM / 1000) * 0.5; // untagged paths that might be unpaved
    score += (c.industrialShare ?? 0) * 0.4; // truck traffic, gravel on the road
  }
  return score;
}

/**
 * Picks the winning candidate. Road bike NEVER returns a route with known unpaved surface (R5):
 * it returns null instead so the caller can show a clear message.
 */
export function pickBestRouteCandidate(
  candidates: RouteCandidate[],
  activity: ActivityType,
  targetDistanceKm: number,
  toleranceMargin: number
): RouteCandidate | null {
  let pool = candidates;
  if (isRoadCyclingActivity(activity)) {
    // Road bike PREFERS paved (update 24): a route with an unpaved stretch is used only when no
    // paved one was found, and it is labelled. It is never a reason to fail.
    const paved = pool.filter((c) => !c.knownUnpaved);
    if (paved.length > 0) pool = paved;
  }
  if (pool.length === 0) return null;
  const safe = pool.filter((c) => c.safe);
  let use = safe.length > 0 ? safe : pool;
  // Run: greenbelt adherence (same idea as road bike's focus). A greenway route that is clean
  // (no freeway / ramp, no extra unprotected crossings, little arterial running) and on distance
  // beats any street route; scoring then only ranks the greenway routes against each other.
  if (activity === 'run') {
    const minUnprotected = Math.min(...use.map((c) => c.unprotectedCrossings));
    const offGreen = (c: RouteCandidate) => c.unprotectedCrossings - Math.min(c.greenwayCrossings ?? 0, c.unprotectedCrossings);
    const green = use.filter(
      (c) =>
        c.greenShare >= RUN_GREENWAY_PREFERRED_SHARE &&
        c.highwayM <= 40 &&
        c.majorRoadShare <= 0.25 &&
        (c.industrialShare ?? 0) <= 0.2 &&
        c.parkingM < 30 &&
        offGreen(c) <= minUnprotected &&
        c.diffKm / Math.max(0.1, targetDistanceKm) <= toleranceMargin
    );
    if (green.length > 0) use = green;
  }
  let best = use[0];
  let bestScore = scoreRouteCandidate(best, activity, targetDistanceKm, toleranceMargin);
  for (const c of use.slice(1)) {
    const s = scoreRouteCandidate(c, activity, targetDistanceKm, toleranceMargin);
    if (s < bestScore) {
      best = c;
      bestScore = s;
    }
  }
  return best;
}

/** True when a candidate is good enough to stop spending routing calls. */
export function isCandidateGoodEnough(
  c: RouteCandidate | null,
  activity: ActivityType,
  targetDistanceKm: number,
  toleranceMargin: number
): boolean {
  if (!c || !c.safe) return false;
  if (c.diffKm / Math.max(0.1, targetDistanceKm) > toleranceMargin) return false;
  if (isTrailActivityType(activity) && c.trailShare < 0.5) return false;
  if ((activity === 'run' || isTrailActivityType(activity)) && (c.industrialShare ?? 0) > 0.15) return false;
  if (activity === 'run' && c.unprotectedCrossings > 0) return false;
  if (activity === 'run' && (c.parkingM >= 30 || c.busyRoadShare > 0.3 || c.majorRoadShare > 0.15 || c.highwayM > 40)) return false;
  if (isRoadCyclingActivity(activity) && (c.busyRoadShare > 0.2 || c.softUnpavedM > 300)) return false;
  if (c.suspectUnpaved) return false; // keep looking for a cleaner road-bike loop
  return true;
}

/** Run / road bike: greenway & paved-path geometry, for measuring how much of a route uses them. */
export function buildGreenwaySegments(corridors: CorridorNode[], activity: ActivityType): TrailSegment[] {
  const types: CorridorNode['type'][] =
    activity === 'run' ? ['greenway'] : isRoadCyclingActivity(activity) ? ['greenway', 'bike_lane'] : [];
  const segs: TrailSegment[] = [];
  const first = corridors.find((c) => types.includes(c.type) && c.geometry && c.geometry.length > 1);
  const ctx = first?.geometry ? getAreaContextNear({ lat: first.geometry[0][0], lng: first.geometry[0][1] }) : null;
  for (const c of corridors) {
    if (!types.includes(c.type) || !c.geometry || c.geometry.length < 2) continue;
    // Named greenbelts / river paths count fully; other bike paths a bit less
    const named = !!c.name && /greenbelt|greenway|riverwalk|river|esplanade|canal|creek/i.test(c.name);
    // The greenbelt itself is what runners and road riders aim for: pull plans onto it hard
    const boost = c.name && /greenbelt|riverwalk|river path|river trail/i.test(c.name) ? 4 : named ? 2 : 1;
    for (let i = 1; i < c.geometry.length; i++) {
      const a = c.geometry[i - 1];
      const b = c.geometry[i];
      // Run: a side path right beside a busy road is a sidewalk with a bike symbol, not a greenway
      // (counting it is how runs ended up "on the greenway" along 4-lane roads)
      if (activity === 'run' && !named && ctx && isBesideBusyRoad(ctx, a, b)) continue;
      segs.push({ a, b, lengthM: calculateDistanceMeters(a, b), weight: named ? 1 : 0.7, boost });
    }
  }
  return segs;
}

/** True when segment a–b runs alongside (≤ 25 m, ≤ 25°) a busy road from the area data. */
function isBesideBusyRoad(ctx: NonNullable<ReturnType<typeof getAreaContextNear>>, a: [number, number], b: [number, number]): boolean {
  if (calculateDistanceMeters(a, b) < 5) return false;
  const mid: [number, number] = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
  const h = calculateHeadingDeg(a, b);
  for (const sg of segmentsNear(ctx.busy, a, b)) {
    if (pointToSegmentDistanceMeters(mid, sg.a, sg.b) > 25) continue;
    const d = calculateAngleDelta(h, calculateHeadingDeg(sg.a, sg.b));
    if (Math.min(d, 180 - d) <= 25) return true;
  }
  return false;
}

/**
 * Loop distance fix-up: moves the loop's turn points toward / away from the start so the
 * routed distance lands inside the tolerance window. Start/finish stay put.
 */
export function scaleLoopWaypoints(
  waypoints: [number, number][],
  start: [number, number],
  factor: number
): [number, number][] {
  return waypoints.map((p, i) =>
    i === 0 || i === waypoints.length - 1
      ? p
      : ([start[0] + (p[0] - start[0]) * factor, start[1] + (p[1] - start[1]) * factor] as [number, number])
  );
}

/**
 * Run: for each unprotected busy-road crossing, the nearest signal / all-way stop within
 * `maxDetourM`, with where along the route it belongs (so it can be inserted as a via point).
 */
export function pickProtectedCrossingVias(
  routeCoords: [number, number][],
  crossings: SafeCrossing[],
  safeNodes: SafeCrossingNode[],
  maxDetourM: number = 350
): { point: [number, number]; routeIndex: number }[] {
  const out: { point: [number, number]; routeIndex: number }[] = [];
  for (const c of crossings) {
    if (!isUnprotectedCrossing(c)) continue;
    let best: SafeCrossingNode | null = null;
    // Nearest signal within maxDetourM; if there is none, accept one up to 1 km away
    // (a longer walk to a real light beats crossing a 4-lane road unprotected)
    for (const limit of [maxDetourM, Math.max(maxDetourM, 1000)]) {
      let bestD = limit;
      for (const sn of safeNodes) {
        const d = calculateDistanceMeters([c.lat, c.lng], [sn.lat, sn.lng]);
        if (d < bestD) {
          bestD = d;
          best = sn;
        }
      }
      if (best) break;
    }
    if (!best) continue;
    const pt: [number, number] = [best.lat, best.lng];
    if (out.some((o) => calculateDistanceMeters(o.point, pt) < 40)) continue;
    let routeIndex = 0;
    let idxD = Infinity;
    for (let i = 0; i < routeCoords.length; i++) {
      const d = calculateDistanceMeters(routeCoords[i], [c.lat, c.lng]);
      if (d < idxD) {
        idxD = d;
        routeIndex = i;
      }
    }
    out.push({ point: pt, routeIndex });
  }
  return out.sort((a, b) => a.routeIndex - b.routeIndex);
}

/** Inserts via points into a waypoint list, in the order they occur along the routed line. */
export function insertViasIntoWaypoints(
  waypoints: [number, number][],
  routeCoords: [number, number][],
  vias: { point: [number, number]; routeIndex: number }[]
): [number, number][] {
  if (vias.length === 0 || waypoints.length < 2 || routeCoords.length < 2) return waypoints;
  // Where each waypoint sits along the route (monotonic, so a loop's final start isn't index 0)
  const wpIdx: number[] = [0];
  let from = 0;
  for (let k = 1; k < waypoints.length; k++) {
    let best = from;
    let bestD = Infinity;
    for (let i = from; i < routeCoords.length; i++) {
      const d = calculateDistanceMeters(routeCoords[i], waypoints[k]);
      if (d < bestD) {
        bestD = d;
        best = i;
      }
    }
    wpIdx.push(best);
    from = best;
  }
  wpIdx[wpIdx.length - 1] = Math.max(wpIdx[wpIdx.length - 1], routeCoords.length - 1);
  const out: [number, number][] = [waypoints[0]];
  let v = 0;
  for (let k = 1; k < waypoints.length; k++) {
    while (v < vias.length && vias[v].routeIndex <= wpIdx[k]) {
      out.push(vias[v].point);
      v++;
    }
    out.push(waypoints[k]);
  }
  return out;
}

export const ROAD_BIKE_P2P_UNPAVED_MESSAGE =
  'Every way between these two points uses an unpaved (or unmarked) path, and Road Bike never rides dirt or gravel. Try moving the start or end point a little, onto a paved street.';
export const ROAD_BIKE_UNPAVED_MESSAGE =
  'No fully paved route could be found from this start point. Road Bike never uses dirt or gravel, so try moving the pin, changing the distance, or the other route type.';

function collectTechnicalWarnings(
  coords: [number, number][],
  corridors: CorridorNode[],
  activity: ActivityType
): TechnicalSegmentWarning[] {
  const warnings: TechnicalSegmentWarning[] = [];
  if (activity !== 'mountain_bike') return warnings;

  for (const c of corridors) {
    if (c.mtbScale && c.mtbScale >= 3) {
      const isNear = coords.some(
        ([rLat, rLng]) => calculateDistanceMeters([rLat, rLng], [c.lat, c.lng]) <= 250
      );
      if (isNear) {
        const exists = warnings.some(
          (tw) => calculateDistanceMeters([tw.lat, tw.lng], [c.lat, c.lng]) <= 50
        );
        if (!exists) {
          warnings.push({
            lat: c.lat,
            lng: c.lng,
            mtbScale: c.mtbScale,
            name: c.name || 'Severe Technical Singletrack',
            description: `Singletrail Scale S${c.mtbScale}+ (extreme obstacles, large rock gardens, steep drop-offs >40% grade). Requires advanced bike handling skills.`,
          });
        }
      }
    }
  }
  return warnings;
}

// ---------------------------------------------------------------------------
// Anchor planning (Point to Point style) for Loop and Out & Back: pick a few far points ON the
// preferred network (trails / greenways / bike lanes), then let the router join them with the same
// corridor-following legs Point to Point uses. Few waypoints = natural routes, no petals.
// ---------------------------------------------------------------------------

export interface AnchorPoint {
  p: [number, number];
  dKm: number;
  bearing: number;
  /** Metres (weighted) of preferred network within 400 m: how "on the network" this spot is. */
  density: number;
}

/** Spots on the preferred network between minKm and maxKm (straight line) from the start. */
export function anchorCandidates(
  start: LatLng,
  segs: TrailSegment[],
  minKm: number,
  maxKm: number
): AnchorPoint[] {
  if (!segs || segs.length === 0) return [];
  const s: [number, number] = [start.lat, start.lng];
  const cell = 0.005;
  const key = (p: [number, number]) => `${Math.floor(p[0] / cell)}_${Math.floor(p[1] / cell)}`;
  const grid = new Map<string, { m: [number, number]; w: number }[]>();
  const pieces: { m: [number, number]; w: number }[] = [];
  for (const sg of segs) {
    const n = Math.max(1, Math.ceil(sg.lengthM / 150));
    for (let i = 0; i < n; i++) {
      const t = (i + 0.5) / n;
      const m: [number, number] = [sg.a[0] + (sg.b[0] - sg.a[0]) * t, sg.a[1] + (sg.b[1] - sg.a[1]) * t];
      const piece = { m, w: (sg.lengthM / n) * sg.weight * (sg.boost ?? 1) };
      pieces.push(piece);
      const k = key(m);
      const list = grid.get(k);
      if (list) list.push(piece);
      else grid.set(k, [piece]);
    }
  }
  const out: AnchorPoint[] = [];
  const seen = new Set<string>();
  for (const pc of pieces) {
    const dKm = calculateDistanceMeters(s, pc.m) / 1000;
    if (dKm < minKm || dKm > maxKm) continue;
    // one candidate per ~150 m cell keeps this fast on big networks
    const dedupe = `${Math.round(pc.m[0] / 0.0013)}_${Math.round(pc.m[1] / 0.0018)}`;
    if (seen.has(dedupe)) continue;
    seen.add(dedupe);
    let density = 0;
    const cy = Math.floor(pc.m[0] / cell);
    const cx = Math.floor(pc.m[1] / cell);
    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        for (const q of grid.get(`${cy + dy}_${cx + dx}`) ?? []) {
          if (calculateDistanceMeters(pc.m, q.m) <= 400) density += q.w;
        }
      }
    }
    out.push({ p: pc.m, dKm, bearing: calculateHeadingDeg(s, pc.m), density });
  }
  return out.sort((a, b) => b.density - a.density);
}

/** Best anchor in each of up to `max` directions at least minSepDeg apart. */
export function pickAnchorDirections(cands: AnchorPoint[], max: number = 3, minSepDeg: number = 70): AnchorPoint[] {
  const picks: AnchorPoint[] = [];
  for (const c of cands) {
    if (picks.every((p) => calculateAngleDelta(p.bearing, c.bearing) >= minSepDeg)) picks.push(c);
    if (picks.length >= max) break;
  }
  return picks;
}

/** Point `km` from start on `bearingDeg` (0 = north). */
function pointOnBearing(start: LatLng, bearingDeg: number, km: number): [number, number] {
  const r = (bearingDeg * Math.PI) / 180;
  return [
    start.lat + (Math.cos(r) * km) / 111.32,
    start.lng + (Math.sin(r) * km) / (111.32 * Math.cos((start.lat * Math.PI) / 180)),
  ];
}

/** start → end waypoints following the network between them (Point to Point legs), or just [start, end]. */
function corridorLeg(
  a: [number, number],
  b: [number, number],
  corridors: CorridorNode[],
  activity: ActivityType
): [number, number][] {
  const straightKm = calculateDistanceMeters(a, b) / 1000;
  const wps = buildPointToPointCorridorWaypoints(
    { lat: a[0], lng: a[1] },
    { lat: b[0], lng: b[1] },
    corridors,
    activity,
    straightKm * 1.3,
    0
  );
  return wps ?? [a, b];
}

/** Joins legs [a..b], [b..c] … into one waypoint list without repeating the shared points. */
function joinLegs(legs: [number, number][][]): [number, number][] {
  const out: [number, number][] = [];
  for (const leg of legs) {
    for (const p of leg) {
      const last = out[out.length - 1];
      if (!last || calculateDistanceMeters(last, p) > 30) out.push(p);
    }
  }
  return out;
}

/** Network segments an activity should stick to (trails for hike/MTB, greenways / bike lanes otherwise). */
function anchorSegmentsFor(
  activity: ActivityType,
  trailSegments: TrailSegment[] | undefined,
  greenSegments: TrailSegment[] | undefined
): TrailSegment[] {
  if (isTrailActivityType(activity)) return (trailSegments ?? []).filter((sg) => sg.weight >= 0.3);
  return greenSegments ?? [];
}

/** How much longer than straight lines routes run on this network (switchbacks on trails). */
function anchorRouteFactor(activity: ActivityType): number {
  return isTrailActivityType(activity) ? 1.45 : 1.3;
}

/**
 * Loop anchors: start → A → B → start, an equilateral-ish triangle whose corners sit on the
 * preferred network, joined by corridor-following legs. null when there is no network nearby.
 */
export function buildAnchorLoopWaypoints(
  start: LatLng,
  targetKm: number,
  corridors: CorridorNode[],
  activity: ActivityType,
  segs: TrailSegment[],
  variantIndex: number = 0
): [number, number][] | null {
  const sideKm = targetKm / anchorRouteFactor(activity) / 3;
  if (sideKm < 0.25) return null;
  const s: [number, number] = [start.lat, start.lng];
  const picks = pickAnchorDirections(anchorCandidates(start, segs, sideKm * 0.7, sideKm * 1.3), 3, 70);
  if (picks.length === 0) return null;
  const A = picks[variantIndex % picks.length];
  // B: 60° either side of A at the same distance; take the side with more network there
  const sides = variantIndex % 2 === 0 ? [60, -60] : [-60, 60];
  let best: { p: [number, number]; score: number } | null = null;
  for (const turn of sides) {
    const ideal = pointOnBearing(start, A.bearing + turn, sideKm);
    const near = anchorCandidates(start, segs, sideKm * 0.6, sideKm * 1.4).filter(
      (c) => calculateDistanceMeters(c.p, ideal) <= sideKm * 450 &&
        calculateDistanceMeters(c.p, A.p) >= sideKm * 500
    );
    const pick = near[0];
    const cand = pick ? { p: pick.p, score: pick.density } : { p: ideal, score: 0 };
    if (!best || cand.score > best.score) best = cand;
  }
  const B = best!.p;
  // Each leg skips network the loop already used (otherwise the way home runs back along the
  // same greenway, and the petal fold turns the loop into a short out-and-back)
  const legs: [number, number][][] = [];
  for (const [a, b] of [
    [s, A.p],
    [A.p, B],
    [B, s],
  ] as [[number, number], [number, number]][]) {
    const leg = corridorLeg(a, b, corridors, activity);
    const used = joinLegs(legs);
    const fresh = leg.filter((p, i) => {
      if (i === 0 || i === leg.length - 1 || used.length < 2) return true;
      for (let k = 1; k < used.length; k++) {
        if (pointToSegmentDistanceMeters(p, used[k - 1], used[k]) < 150) return false;
      }
      return true;
    });
    legs.push(fresh);
  }
  return joinLegs(legs);
}

/**
 * Generates real-road Loop route with ±5% accuracy (±10% MTB), C-5 tag validation,
 * C-6 airport boundary enforcement, and real-road fallback if safety rules can't be satisfied.
 */
export async function generateRoadLoopRoute(
  start: LatLng,
  targetDistanceKm: number,
  activity: ActivityType,
  budget: RoutingBudget = createRoutingBudget(20),
  variantIndex: number = 0
): Promise<{
  coordinates: [number, number][];
  safeCrossings: SafeCrossing[];
  safeCrossingNodes: SafeCrossingNode[];
  routeNodeIds: number[];
  technicalWarnings?: TechnicalSegmentWarning[];
  gravelFallbackUsed?: boolean;
  safetyFallbackUsed?: boolean;
  terrainFocus?: string;
  surfaceType?: string;
}> {
  let radiusKm = Math.max(0.2, targetDistanceKm / (2 * Math.PI * 1.35));
  // ±0.1 mi on short routes, widening to ±5% at 10 mi+ (same window for every activity)
  const toleranceMargin = distanceToleranceFraction(targetDistanceKm);

  const airportZones: AirportZone[] = [];

  budget.onStatus?.('Finding greenways & trails…');
  const isTrailActivity = isTrailActivityType(activity);
  // Hike/MTB search wider: the user may need a road connector to reach the trail network (R6)
  const corridorRadiusKm = isTrailActivity
    ? Math.max(radiusKm * 1.4, Math.min(5, targetDistanceKm * 0.35))
    : Math.max(radiusKm * 1.4, Math.min(6, targetDistanceKm * 0.45)); // reach greenways
  const discovered = await discoverCorridorAndCrossingContext(
    start,
    corridorRadiusKm,
    activity,
    airportZones
  );
  const corridors = discovered.corridors;
  // Signals / all-way stops: Overpass when it answered, otherwise the Postpass street context
  const safeCrossingNodes =
    discovered.safeCrossingNodes.length > 0
      ? discovered.safeCrossingNodes
      : getAreaContextNear(start)?.signals ?? [];

  // Run and hike always prefer routed-foot first; road_bike/mtb use routed-bike first (C-2)
  const preferRoadLayout = isBikeActivity(activity);

  const trailSegments = isTrailActivity ? buildTrailSegments(corridors, activity) : undefined;
  const greenSegments =
    activity === 'run' || isRoadCyclingActivity(activity) ? buildGreenwaySegments(corridors, activity) : undefined;
  const candidates: RouteCandidate[] = [];
  const currentBest = () =>
    pickBestRouteCandidate(candidates, activity, targetDistanceKm, toleranceMargin);
  // Run / road bike: once a greenway loop exists, the crossing detour and distance fix-up work on
  // IT first (otherwise they only ever polish the best street loop and the greenway never wins).
  const focusBest = () => {
    // Only greenway loops close enough to fix (a 5 mi greenbelt loop can't become 13 mi)
    const gw = candidates.filter(
      (c) =>
        c.greenShare >= 0.2 &&
        !c.knownUnpaved &&
        c.diffKm / targetDistanceKm <= Math.max(3 * toleranceMargin, 0.15)
    );
    return gw.length > 0 && (activity === 'run' || isRoadCyclingActivity(activity))
      ? pickBestRouteCandidate(gw, activity, targetDistanceKm, toleranceMargin)
      : currentBest();
  };
  // Hike/MTB audit trail share; Run audits busy-road crossings; road bike audits surface
  const skipAudit = !(isRoadCyclingActivity(activity) || isTrailActivity || activity === 'run');

  const isRoadCycling = activity === 'road_bike' || activity === 'bike';
  const avoidUnpavedPoints: [number, number][] = [];
  let sawUnpavedAttempt = false;

  const recordCandidate = (
    res: RealRoadPathResult,
    cleaned: [number, number][],
    waypoints?: [number, number][]
  ) => {
    if (res.hasProhibitedRamps || res.hasAirportProximity) return;
    if (res.hasUnpavedTrail) sawUnpavedAttempt = true;
    if (res.audit?.unpavedPoints && res.audit.unpavedPoints.length > 0) {
      avoidUnpavedPoints.push(...res.audit.unpavedPoints);
    }
    if (res.stepUnpavedPoints && res.stepUnpavedPoints.length > 0) {
      avoidUnpavedPoints.push(...res.stepUnpavedPoints);
    }
    candidates.push(
      buildRouteCandidate(cleaned, res, activity, targetDistanceKm, [], trailSegments, waypoints, greenSegments)
    );
  };

  // 0. Anchor loop (Point to Point style): two corners on the trail / greenway / bike-lane
  //    network, joined by network-following legs. Resized up to twice to land on the distance.
  const loopAnchorSegs = anchorSegmentsFor(activity, trailSegments, greenSegments);
  if (loopAnchorSegs.length > 0) {
    let planKm = targetDistanceKm;
    for (let attempt = 0; attempt < 3; attempt++) {
      if (budget.used >= budget.maxCalls) break;
      const wps = buildAnchorLoopWaypoints(start, planKm, corridors, activity, loopAnchorSegs, variantIndex);
      if (!wps || wps.length < 3) break;
      budget.onStatus?.(attempt === 0 ? 'Routing loop along the network…' : 'Resizing the loop…');
      const res = await fetchRealRoadPath(wps, activity, {
        allowUTurns: true,
        safeCrossingNodes,
        preferRoadLayout: isTrailActivity ? false : preferRoadLayout,
        airportZones,
        budget,
        skipOverpassAudit: skipAudit,
      });
      if (!res || res.coordinates.length < 4) break;
      const cleaned = eliminateSpursAndInAndOuts(res.coordinates, true);
      recordCandidate(res, cleaned, wps);
      const gotKm = calculateTotalDistanceKm(cleaned);
      if (Math.abs(gotKm - targetDistanceKm) / targetDistanceKm <= toleranceMargin) break;
      planKm = Math.max(targetDistanceKm * 0.4, Math.min(targetDistanceKm * 2, planKm * (targetDistanceKm / Math.max(0.2, gotKm))));
    }
  }
  const anchorLoopGood = () => isCandidateGoodEnough(currentBest(), activity, targetDistanceKm, toleranceMargin);

  // 1. Preferred corridor traversal. Hike/MTB ALWAYS try a loop inside the trail network first
  //    (variants change the entry/direction instead of skipping the trail loop).
  if (isTrailActivity && !anchorLoopGood()) {
    let scale = 1;
    for (let attempt = 0; attempt < 3; attempt++) {
      if (budget.used >= budget.maxCalls) break;
      const trailWaypoints = buildTrailLoopWaypoints(
        start,
        targetDistanceKm * scale,
        corridors,
        activity,
        variantIndex + (attempt === 2 ? 1 : 0)
      );
      if (!trailWaypoints || trailWaypoints.length < 4) break;
      budget.onStatus?.(attempt === 0 ? 'Routing trail loop…' : 'Refining trail loop…');
      const res = await fetchRealRoadPath(trailWaypoints, activity, {
        allowUTurns: true,
        safeCrossingNodes,
        preferRoadLayout: false,
        airportZones,
        budget,
        skipOverpassAudit: skipAudit,
      });
      if (res && res.coordinates.length >= 4) {
        const cleaned = eliminateSpursAndInAndOuts(res.coordinates, true);
        recordCandidate(res, cleaned, trailWaypoints);
        const dist = calculateTotalDistanceKm(cleaned);
        if (Math.abs(dist - targetDistanceKm) / targetDistanceKm <= toleranceMargin) break;
        // Too short or too long: resize the trail loop and try again
        scale = Math.max(0.5, Math.min(2.2, scale * Math.pow(targetDistanceKm / Math.max(0.2, dist), 0.9)));
      }
    }
  } else if ((activity === 'run' || activity === 'road_bike') && !anchorLoopGood()) {
    const gwWaypoints = buildGreenwayTraversalWaypoints(
      start,
      targetDistanceKm,
      corridors,
      activity,
      true,
      variantIndex
    );
    // Greenway loops overshoot or undershoot easily (the ride TO the greenway is fixed), so
    // resize the greenway stretch up to twice until the loop lands inside the distance window.
    let gwPlan = gwWaypoints;
    let gwTargetKm = targetDistanceKm;
    for (let attempt = 0; attempt < 3; attempt++) {
      if (!gwPlan || gwPlan.length < 3 || budget.used >= budget.maxCalls) break;
      budget.onStatus?.(attempt === 0 ? 'Routing greenway loop…' : 'Fine-tuning greenway loop…');
      const res = await fetchRealRoadPath(gwPlan, activity, {
        allowUTurns: true,
        safeCrossingNodes,
        preferRoadLayout,
        airportZones,
        budget,
        skipOverpassAudit: skipAudit,
      });
      if (!res || res.coordinates.length < 4) break;
      const cleaned = eliminateSpursAndInAndOuts(res.coordinates, true);
      recordCandidate(res, cleaned, gwPlan);
      const gotKm = calculateTotalDistanceKm(cleaned);
      if (Math.abs(gotKm - targetDistanceKm) / targetDistanceKm <= toleranceMargin) break;
      gwTargetKm = Math.max(targetDistanceKm * 0.4, gwTargetKm - (gotKm - targetDistanceKm));
      gwPlan = buildGreenwayTraversalWaypoints(
        start,
        gwTargetKm,
        corridors,
        activity,
        true,
        variantIndex
      );
    }
  }

  // 2. Calibration & quadrant-sweep passes (up to 4 for road_bike so it escapes dirt paths,
  //    3 for runs so they can find a loop without unprotected busy-road crossings)
  const maxLoopPasses = isRoadCycling ? 4 : activity === 'run' ? 3 : 2;
  const runLoopPass = async (pass: number, forcePaved: boolean): Promise<'stop' | 'next'> => {
      if (budget.used >= budget.maxCalls) return 'stop';
      // Run's 3rd pass is only spent when the best loop still has an unprotected crossing
      if (activity === 'run' && pass === 3 && (currentBest()?.unprotectedCrossings ?? 0) === 0) return 'stop';
      budget.onStatus?.(pass <= maxLoopPasses ? `Routing loop pass ${pass} of ${maxLoopPasses}…` : 'Searching further for the right distance…');

      const passCorridors =
        isRoadCycling && avoidUnpavedPoints.length > 0
          ? corridors.filter(
              (c) =>
                !avoidUnpavedPoints.some(
                  (up) => calculateDistanceMeters([c.lat, c.lng], up) < 600
                )
            )
          : corridors;

      const preferPavedStreetsOnly = isRoadCycling && (forcePaved || (sawUnpavedAttempt && pass >= 2));
      let trailBearing: number | undefined;
      if (trailSegments && trailSegments.length > 0) {
        const ranked = rankTrailBearings(
          [start.lat, start.lng],
          trailSegments.filter((sg) => sg.weight >= 0.3),
          radiusKm * 2.5 + 0.3,
          0.05
        );
        if (ranked.length > 0) trailBearing = ranked[variantIndex % Math.min(3, ranked.length)].bearing;
      }
      const waypoints = createLoopWaypoints(
        start,
        radiusKm,
        4,
        passCorridors,
        airportZones,
        activity,
        pass,
        variantIndex,
        preferPavedStreetsOnly,
        trailBearing
      );

      const res = await fetchRealRoadPath(waypoints, activity, {
        allowUTurns: false,
        safeCrossingNodes,
        preferRoadLayout,
        airportZones,
        budget,
        skipOverpassAudit: skipAudit,
      });

      // A corner-only grid loop (rectangle = 5 points after cleanup) is a VALID loop. Only a
      // missing / degenerate route counts as a failure (it used to shrink the loop 15% each time,
      // which is how a 13.1 mi request could end up ~5 mi).
      if (!res || res.coordinates.length < 4) {
        radiusKm = Math.max(0.15, radiusKm * 0.85);
        return 'next';
      }

      const cleaned = eliminateSpursAndInAndOuts(res.coordinates, true);
      recordCandidate(res, cleaned, waypoints);

      if (isCandidateGoodEnough(currentBest(), activity, targetDistanceKm, toleranceMargin)) {
        return 'stop';
      }

      const dist = calculateTotalDistanceKm(cleaned);
      const ratio = targetDistanceKm / Math.max(0.1, dist);
      radiusKm = Math.max(0.15, radiusKm * Math.pow(ratio, 0.85));
      return 'next';
  };
  if (!isCandidateGoodEnough(currentBest(), activity, targetDistanceKm, toleranceMargin)) {
    for (let pass = 1; pass <= maxLoopPasses; pass++) {
      if ((await runLoopPass(pass, false)) === 'stop') break;
    }
  }

  // 2b. Run: if the best loop still crosses a busy road with no signal / all-way stop, re-route
  //     it through the nearest protected crossing(s) and let scoring pick the better loop.
  if (activity === 'run') {
    for (let attempt = 0; attempt < 2; attempt++) {
      const best = focusBest();
      if (!best || best.unprotectedCrossings === 0 || !best.waypoints) break;
      if (budget.used >= budget.maxCalls) break;
      const vias = pickProtectedCrossingVias(best.coords, best.safeCrossings, safeCrossingNodes);
      if (vias.length === 0) break;
      const viaWaypoints = insertViasIntoWaypoints(best.waypoints, best.coords, vias);
      budget.onStatus?.('Re-routing through signalized crossings…');
      const res = await fetchRealRoadPath(viaWaypoints, activity, {
        allowUTurns: true,
        safeCrossingNodes,
        preferRoadLayout,
        airportZones,
        budget,
        skipOverpassAudit: skipAudit,
      });
      if (!res || res.coordinates.length < 4) break;
      const cleaned = eliminateSpursAndInAndOuts(res.coordinates, true);
      const before = candidates.length;
      recordCandidate(res, cleaned, viaWaypoints);
      const added = candidates[candidates.length - 1];
      if (candidates.length === before) break;
      if (added.unprotectedCrossings >= best.unprotectedCrossings && added.greenShare < 0.2) break;
    }
  }

  // 2c. Distance fix-up: if the best loop is outside the window (±0.1 mi short routes … ±5% at
  //     10 mi+), shrink / grow its turn points around the start and re-route. Detours to bridges,
  //     blocks etc. don't scale with loop size, so after the first try the next size is solved from
  //     the last two results (secant step) instead of assuming distance ∝ size.
  const runDistanceFixUp = async (base: RouteCandidate | null): Promise<void> => {
    const baseWps = base?.waypoints;
    if (base && baseWps && baseWps.length >= 3 && base.diffKm / targetDistanceKm > toleranceMargin) {
      const samples: { f: number; d: number }[] = [{ f: 1, d: calculateTotalDistanceKm(base.coords) }];
      const onGreenway = (p: [number, number]) => {
        const hit = greenSegments && greenSegments.length > 0 ? nearestTrailPoint(p, greenSegments, 0) : null;
        return !!hit && hit.distM < 25;
      };
      const wasOnGreenway = baseWps.map(onGreenway);
      // Via points sitting on a signal / all-way stop stay put: scaling them away is how a fixed-up
      // loop went back to crossing the busy road unprotected
      const isSignalVia = baseWps.map((p) =>
        safeCrossingNodes.some((n) => calculateDistanceMeters(p, [n.lat, n.lng]) < 15)
      );
      for (let fix = 0; fix < 6; fix++) {
        const best = focusBest();
        if (!best || best.diffKm / targetDistanceKm <= toleranceMargin) break;
        if (budget.used >= budget.maxCalls) break;
        // Closest result below and above the target (a bracket) when we have both
        const below = samples.filter((x) => x.d < targetDistanceKm).sort((x, y) => y.d - x.d)[0];
        const above = samples.filter((x) => x.d >= targetDistanceKm).sort((x, y) => x.d - y.d)[0];
        const near = [...samples].sort(
          (x, y) => Math.abs(x.d - targetDistanceKm) - Math.abs(y.d - targetDistanceKm)
        );
        const [s1, s2] = below && above ? [below, above] : near;
        let factor: number;
        if (s2 && Math.abs(s1.d - s2.d) > 0.02) {
          factor = s1.f + ((targetDistanceKm - s1.d) * (s2.f - s1.f)) / (s2.d - s1.d);
          // Stay strictly inside a bracket (guards against wild jumps on irregular street grids)
          if (below && above) {
            const lo = Math.min(below.f, above.f);
            const hi = Math.max(below.f, above.f);
            factor = Math.min(hi - (hi - lo) * 0.1, Math.max(lo + (hi - lo) * 0.1, factor));
          }
        } else {
          factor = s1.f * (targetDistanceKm / Math.max(0.1, s1.d));
        }
        factor = Math.max(0.3, Math.min(2.5, factor));
        if (samples.some((x) => Math.abs(x.f - factor) < 0.01)) break; // no progress possible

        let scaled = scaleLoopWaypoints(baseWps, [start.lat, start.lng], factor).map((p, i) =>
          isSignalVia[i] ? baseWps[i] : p
        );
        if (trailSegments && trailSegments.length > 0) {
          const core = trailSegments.filter((sg) => sg.weight >= 0.3);
          scaled = scaled.map((p, i) => {
            if (i === 0 || i === scaled.length - 1) return p;
            const hit = nearestTrailPoint(p, core);
            return hit && hit.distM < 300 ? hit.pt : p;
          });
        } else if (greenSegments && greenSegments.length > 0) {
          // Turn points that were on the greenway stay on the greenway
          scaled = scaled.map((p, i) => {
            if (i === 0 || i === scaled.length - 1 || !wasOnGreenway[i]) return p;
            const hit = nearestTrailPoint(p, greenSegments, 0);
            return hit && hit.distM < 600 ? hit.pt : p;
          });
        }
        budget.onStatus?.('Fine-tuning loop distance…');
        const res = await fetchRealRoadPath(scaled, activity, {
          allowUTurns: isTrailActivity,
          safeCrossingNodes,
          preferRoadLayout,
          airportZones,
          budget,
          skipOverpassAudit: skipAudit,
        });
        if (!res || res.coordinates.length < 4 || res.hasProhibitedRamps) break;
        const cleaned = eliminateSpursAndInAndOuts(res.coordinates, true);
        samples.push({ f: factor, d: calculateTotalDistanceKm(cleaned) });
        recordCandidate(res, cleaned, scaled);
      }
    }
  };


  const isFarOff = (c: RouteCandidate | null) =>
    !c || c.diffKm / targetDistanceKm > Math.max(2 * toleranceMargin, 0.1);
  await runDistanceFixUp(focusBest());
  // Still outside the window? Fix up the best plain-street loop too (a greenway loop may be capped
  // by how long the greenway is)
  if (currentBest() && currentBest()!.diffKm / targetDistanceKm > toleranceMargin && currentBest() !== focusBest()) {
    await runDistanceFixUp(currentBest());
  }
  // Far off (e.g. 13.1 mi asked, 5 mi found)? Rescue passes in new directions; road bike keeps to
  // paved streets and steers away from every path that read as dirt.
  if (isFarOff(currentBest())) {
    for (let pass = maxLoopPasses + 1; pass <= maxLoopPasses + 3; pass++) {
      if ((await runLoopPass(pass, true)) === 'stop') break;
      if (!isFarOff(currentBest())) break;
    }
    if (currentBest() && currentBest()!.diffKm / targetDistanceKm > toleranceMargin) {
      await runDistanceFixUp(currentBest());
    }
  }

  // 3. Relaxed regular-mapping fallback if no strictly safe route succeeded (still NEVER straight lines)
  if (!currentBest() && budget.used < budget.maxCalls) {
    budget.onStatus?.('Trying regular street fallback…');
    const fbRadius = Math.max(0.35, targetDistanceKm / (2 * Math.PI * 1.3));
    const fbWaypoints = createLoopWaypoints(
      start,
      fbRadius,
      4,
      [],
      airportZones,
      activity,
      2,
      variantIndex,
      isRoadCycling
    );
    const fbRes = await fetchRealRoadPath(fbWaypoints, activity, {
      allowUTurns: true,
      safeCrossingNodes,
      preferRoadLayout,
      airportZones,
      budget,
      skipOverpassAudit: skipAudit,
    });
    if (fbRes && fbRes.coordinates.length > 4) {
      const cleaned = eliminateSpursAndInAndOuts(fbRes.coordinates, true);
      recordCandidate(fbRes, cleaned, fbWaypoints);
    }
  }

  const winner = currentBest();
  if (!winner || winner.coords.length < 2) {
    throw new Error(
      false
        ? ROAD_BIKE_UNPAVED_MESSAGE
        : 'Unable to build a real-road loop at this location. Try moving the start pin onto a nearby street or adjusting the distance.'
    );
  }

  const finalCoords = minimizeMicroTurns(winner.coords, true);
  const technicalWarnings = collectTechnicalWarnings(finalCoords, corridors, activity);
  const gravelFallbackUsed =
    activity === 'mountain_bike' &&
    corridors.some((c) => c.type === 'gravel_path') &&
    !corridors.some((c) => c.type === 'mtb_trail');

  return {
    coordinates: finalCoords,
    safeCrossings: winner.safeCrossings,
    safeCrossingNodes,
    routeNodeIds: winner.routeNodeIds,
    technicalWarnings: technicalWarnings.length > 0 ? technicalWarnings : undefined,
    gravelFallbackUsed: gravelFallbackUsed || undefined,
    safetyFallbackUsed: !winner.safe || undefined,
    terrainFocus: winner.audit?.terrainFocus,
    surfaceType: winner.audit?.surfaceType,
  };
}

/**
 * Road bike: picks up to two paved corridor points (bike lanes / quiet streets / paved greenways)
 * along a bearing, at ~45% and ~95% of the outbound leg, avoiding known unpaved spots.
 */
export function pickPavedViaPoints(
  start: LatLng,
  bearing: number,
  halfTargetKm: number,
  corridors: CorridorNode[],
  avoidPoints: [number, number][],
  kmPerLat: number,
  kmPerLng: number
): [number, number][] {
  const paved = corridors.filter(
    (c) => c.type === 'bike_lane' || c.type === 'quiet_street' || c.type === 'greenway'
  );
  const via: [number, number][] = [];
  for (const frac of [0.45, 0.95]) {
    const tLat = start.lat + ((halfTargetKm * frac) / kmPerLat) * Math.sin(bearing);
    const tLng = start.lng + ((halfTargetKm * frac) / kmPerLng) * Math.cos(bearing);
    let best: [number, number] | null = null;
    let bestD = Infinity;
    for (const c of paved) {
      const w = c.type === 'bike_lane' ? 0.6 : c.type === 'quiet_street' ? 0.8 : 1.0;
      const pts = c.geometry && c.geometry.length > 0 ? c.geometry : [[c.lat, c.lng] as [number, number]];
      for (const pt of pts) {
        // Any point on the paved street works, as long as it is clear of the dirt section
        if (avoidPoints.some((p) => calculateDistanceMeters(pt, p) < 300)) continue;
        const d = calculateDistanceMeters([tLat, tLng], pt) * w;
        if (d < bestD) {
          bestD = d;
          best = pt;
        }
      }
    }
    if (best && bestD < halfTargetKm * 1000 * 0.5) {
      if (!via.some((p) => calculateDistanceMeters(p, best!) < 150)) via.push(best);
    }
  }
  return via;
}

/**
 * Generates real-road Out-and-Back route with ±8% accuracy (±10% MTB),
 * skips dead-end short legs when other bearings exist (C-8),
 * adjusts MTB return leg distance (C-8), and never draws straight lines (C-3).
 */
export async function generateRoadOutAndBackRoute(
  start: LatLng,
  targetDistanceKm: number,
  activity: ActivityType,
  budget: RoutingBudget = createRoutingBudget(20),
  variantIndex: number = 0
): Promise<{
  coordinates: [number, number][];
  safeCrossings: SafeCrossing[];
  safeCrossingNodes: SafeCrossingNode[];
  routeNodeIds: number[];
  technicalWarnings?: TechnicalSegmentWarning[];
  gravelFallbackUsed?: boolean;
  safetyFallbackUsed?: boolean;
  terrainFocus?: string;
  surfaceType?: string;
}> {
  const latRad = (start.lat * Math.PI) / 180;
  const kmPerLat = 111.0;
  const kmPerLng = 111.0 * Math.cos(latRad);
  const halfTargetKm = targetDistanceKm / 2;
  // ±0.1 mi on short routes, widening to ±5% at 10 mi+ (same window for every activity)
  const toleranceMargin = distanceToleranceFraction(targetDistanceKm);

  const airportZones: AirportZone[] = [];

  budget.onStatus?.('Finding greenways & trails…');
  const isTrailActivity = isTrailActivityType(activity);
  const discovered = await discoverCorridorAndCrossingContext(
    start,
    isTrailActivity
      ? Math.max(halfTargetKm * 1.4, Math.min(5, targetDistanceKm * 0.35))
      : Math.max(halfTargetKm * 1.4, Math.min(6, targetDistanceKm * 0.45)),
    activity,
    airportZones
  );
  const corridors = discovered.corridors;
  const safeCrossingNodes =
    discovered.safeCrossingNodes.length > 0
      ? discovered.safeCrossingNodes
      : getAreaContextNear(start)?.signals ?? [];

  // Run and hike use routed-foot first; cycling uses routed-bike first (C-2)
  const preferRoadLayout = isBikeActivity(activity);
  const activityOffset = getActivityBearingOffsetRad(activity);
  const variantOffset = variantIndex * 1.45;

  let baseBearing = activityOffset + variantOffset;
  if (corridors.length > 0) {
    let preferredPool: CorridorNode[] = [];
    if (activity === 'mountain_bike') {
      const mtbNodes = corridors.filter((c) => c.type === 'mtb_trail');
      const gravelNodes = corridors.filter((c) => c.type === 'gravel_path');
      preferredPool = mtbNodes.length > 0 ? mtbNodes : gravelNodes;
    } else if (activity === 'road_bike' || activity === 'bike') {
      preferredPool = corridors.filter((c) => c.type === 'bike_lane' || c.type === 'greenway');
      if (preferredPool.length === 0) {
        preferredPool = corridors.filter((c) => c.type === 'quiet_street');
      }
    } else if (activity === 'run') {
      const tier1 = corridors.filter((c) => c.type === 'greenway' || c.type === 'park');
      preferredPool =
        tier1.length > 0 ? tier1 : corridors.filter((c) => c.type === 'quiet_street');
    } else if (activity === 'hike') {
      preferredPool = corridors.filter((c) => c.type === 'trail');
    }
    if (activity === 'mountain_bike' && preferredPool.length === 0) {
      preferredPool = corridors.filter((c) => c.type === 'trail');
    }

    const hasDistinctPreferred = preferredPool.length > 0;
    const pool = (hasDistinctPreferred ? preferredPool : corridors).slice(0, 12);
    const centroidLat = pool.reduce((acc, c) => acc + c.lat, 0) / pool.length;
    const centroidLng = pool.reduce((acc, c) => acc + c.lng, 0) / pool.length;
    baseBearing =
      Math.atan2(centroidLat - start.lat, (centroidLng - start.lng) * Math.cos(latRad)) +
      (hasDistinctPreferred ? 0 : activityOffset) +
      variantOffset;
  }

  for (let rot = 0; rot < 4; rot++) {
    const testLat = start.lat + (halfTargetKm / kmPerLat) * Math.sin(baseBearing);
    const testLng = start.lng + (halfTargetKm / kmPerLng) * Math.cos(baseBearing);
    if (!isPointNearAirportZone([testLat, testLng], airportZones)) break;
    baseBearing = (baseBearing + Math.PI / 2) % (2 * Math.PI);
  }

  const trailSegments = isTrailActivity ? buildTrailSegments(corridors, activity) : undefined;
  const greenSegments =
    activity === 'run' || isRoadCyclingActivity(activity) ? buildGreenwaySegments(corridors, activity) : undefined;
  const candidates: RouteCandidate[] = [];
  const currentBest = () =>
    pickBestRouteCandidate(candidates, activity, targetDistanceKm, toleranceMargin);
  const skipAudit = !(isRoadCyclingActivity(activity) || isTrailActivity || activity === 'run');

  const sliceOutboundAndMirror = (
    outboundRaw: [number, number][],
    targetLegKm: number
  ): [number, number][] => {
    const cleanOutbound = eliminateSpursAndInAndOuts(outboundRaw, false);
    const targetHalfM = targetLegKm * 1000;
    const leg: [number, number][] = [cleanOutbound[0]];
    let accumulatedM = 0;

    for (let i = 0; i < cleanOutbound.length - 1; i++) {
      const stepM = calculateDistanceMeters(cleanOutbound[i], cleanOutbound[i + 1]);
      if (accumulatedM + stepM >= targetHalfM) {
        const remainingM = targetHalfM - accumulatedM;
        const fraction = stepM > 0 ? remainingM / stepM : 0;
        leg.push([
          cleanOutbound[i][0] + (cleanOutbound[i + 1][0] - cleanOutbound[i][0]) * fraction,
          cleanOutbound[i][1] + (cleanOutbound[i + 1][1] - cleanOutbound[i][1]) * fraction,
        ]);
        break;
      }
      accumulatedM += stepM;
      leg.push(cleanOutbound[i + 1]);
    }
    return leg;
  };

  const isRoadCycling = activity === 'road_bike' || activity === 'bike';
  const avoidUnpavedPoints: [number, number][] = [];

  const recordCandidate = (
    combined: [number, number][],
    res: RealRoadPathResult,
    extraNodeIds: number[] = []
  ) => {
    if (res.hasProhibitedRamps || res.hasAirportProximity) return;
    if (res.audit?.unpavedPoints && res.audit.unpavedPoints.length > 0) {
      avoidUnpavedPoints.push(...res.audit.unpavedPoints);
    }
    if (res.stepUnpavedPoints && res.stepUnpavedPoints.length > 0) {
      avoidUnpavedPoints.push(...res.stepUnpavedPoints);
    }
    candidates.push(
      buildRouteCandidate(combined, res, activity, targetDistanceKm, extraNodeIds, trailSegments, undefined, greenSegments)
    );
  };

  // 0. Anchor out & back (Point to Point style): a turnaround ON the trail / greenway /
  //    bike-lane network about half the distance away, reached by a network-following leg (few
  //    waypoints, so no petals). A long leg is simply cut at the halfway point; a short one moves
  //    the turnaround farther out along the same direction.
  const obAnchorSegs = anchorSegmentsFor(activity, trailSegments, greenSegments);
  const anchorOutLeg = async (wps: [number, number][]) => {
    let res = await fetchRealRoadPath(wps, activity, {
      allowUTurns: true,
      safeCrossingNodes,
      preferRoadLayout: isTrailActivity ? false : preferRoadLayout,
      airportZones,
      budget,
      skipOverpassAudit: skipAudit,
      auditWithinKm: halfTargetKm,
    });
    // Run: move unprotected street crossings (not the greenway's own) to nearby signals
    if (activity === 'run' && res?.crossingsVerified && budget.used < budget.maxCalls) {
      const offGreenway = (xs: SafeCrossing[]) =>
        xs.filter(isUnprotectedCrossing).filter((x) => !greenSegments || !isPointOnSegments([x.lat, x.lng], greenSegments, 25));
      const unprotected = offGreenway(res.safeCrossings);
      const vias = pickProtectedCrossingVias(res.coordinates, unprotected, safeCrossingNodes);
      if (vias.length > 0) {
        const viaRes = await fetchRealRoadPath(insertViasIntoWaypoints(wps, res.coordinates, vias), activity, {
          allowUTurns: true,
          safeCrossingNodes,
          preferRoadLayout,
          airportZones,
          budget,
          skipOverpassAudit: skipAudit,
          auditWithinKm: halfTargetKm,
        });
        if (viaRes && viaRes.coordinates.length >= 2 && !viaRes.hasProhibitedRamps && viaRes.crossingsVerified &&
          offGreenway(viaRes.safeCrossings).length < unprotected.length) {
          res = viaRes;
        }
      }
    }
    return res;
  };
  if (obAnchorSegs.length > 0) {
    const s0: [number, number] = [start.lat, start.lng];
    // Aim a little long: an overshooting leg is just cut at the halfway point (the turnaround
    // then sits mid-trail), while a short one costs another routing call
    const wantKm = halfTargetKm / 1.15;
    const dirs = pickAnchorDirections(anchorCandidates(start, obAnchorSegs, wantKm * 0.7, wantKm * 1.3), 3, 70);
    const ordered = dirs.length > 0 ? [...dirs.slice(variantIndex % dirs.length), ...dirs.slice(0, variantIndex % dirs.length)] : [];
    // Farthest network spot in a direction: an out & back wants to ride the network all the way
    // out (the leg is cut at halfway anyway), not stop at the busiest junction
    const farthestAlong = (bearing: number, minKm: number, maxKm: number, minDensity: number) =>
      anchorCandidates(start, obAnchorSegs, minKm, maxKm)
        .filter((c) => calculateAngleDelta(c.bearing, bearing) <= 30 && c.density >= minDensity)
        .sort((a, b) => b.dKm - a.dKm)[0];
    for (const dir of ordered.slice(0, 2)) {
      let T = farthestAlong(dir.bearing, wantKm * 0.7, wantKm * 1.6, dir.density * 0.4)?.p ?? dir.p;
      for (let iter = 0; iter < 3; iter++) {
        if (budget.used >= budget.maxCalls) break;
        budget.onStatus?.(iter === 0 ? 'Routing out & back along the network…' : 'Moving the turnaround…');
        const wps = corridorLeg(s0, T, corridors, activity);
        const res = await anchorOutLeg(wps);
        if (!res || res.coordinates.length < 2) break;
        const leg = sliceOutboundAndMirror(res.coordinates, halfTargetKm);
        const legKm = calculateTotalDistanceKm(leg);
        if (legKm >= halfTargetKm * 0.5) recordCandidate([...leg, ...[...leg].reverse().slice(1)], res);
        if (legKm >= halfTargetKm * (1 - toleranceMargin)) break;
        // Too short: turnaround farther out in the same direction, on the network when possible
        const dNow = calculateDistanceMeters(s0, T) / 1000;
        const dNext = Math.min(dNow * 2.5, dNow * (halfTargetKm / Math.max(0.1, legKm)) * 1.05);
        T = farthestAlong(dir.bearing, dNow * 1.05, dNext * 1.3, 0)?.p ?? pointOnBearing(start, calculateHeadingDeg(s0, T), dNext);
      }
      if (isCandidateGoodEnough(currentBest(), activity, targetDistanceKm, toleranceMargin)) break;
    }
  }
  const anchorObGood = () => isCandidateGoodEnough(currentBest(), activity, targetDistanceKm, toleranceMargin);

  // 1a. Hike / MTB: head OUT along real trails in the direction with the most trail. Two
  //     directions are tried (variantIndex picks which), so repeat clicks give new routes.
  if (isTrailActivity && !anchorObGood()) {
    for (let attempt = 0; attempt < 2; attempt++) {
      if (budget.used >= budget.maxCalls) break;
      const trailWps = buildTrailOutAndBackWaypoints(
        start,
        targetDistanceKm,
        corridors,
        activity,
        variantIndex + attempt
      );
      if (!trailWps || trailWps.length < 2) break;
      budget.onStatus?.(attempt === 0 ? 'Routing trail out & back…' : 'Trying another trail…');
      const outResult = await fetchRealRoadPath(trailWps, activity, {
        allowUTurns: true,
        safeCrossingNodes,
        preferRoadLayout: false,
        airportZones,
        budget,
        skipOverpassAudit: skipAudit,
        auditWithinKm: halfTargetKm,
      });
      if (!outResult || outResult.coordinates.length < 2) continue;
      const leg = sliceOutboundAndMirror(outResult.coordinates, halfTargetKm);
      if (calculateTotalDistanceKm(leg) < halfTargetKm * 0.5) continue;
      recordCandidate([...leg, ...[...leg].reverse().slice(1)], outResult);
      if (isCandidateGoodEnough(currentBest(), activity, targetDistanceKm, toleranceMargin)) break;
    }
  }

  // 1b. Run / Road Bike: preferred greenway out-and-back (every click; repeat clicks pick the
  //     2nd / 3rd best greenway so routes still vary)
  if ((activity === 'run' || activity === 'road_bike') && budget.used < budget.maxCalls && !anchorObGood()) {
    const gwWaypoints = buildGreenwayTraversalWaypoints(
      start,
      targetDistanceKm,
      corridors,
      activity,
      false,
      variantIndex
    );
    if (gwWaypoints && gwWaypoints.length >= 2) {
      budget.onStatus?.(isTrailActivity ? 'Routing trail out & back…' : 'Routing greenway out & back…');
      let outResult = await fetchRealRoadPath(gwWaypoints, activity, {
        allowUTurns: true,
        safeCrossingNodes,
        preferRoadLayout: isTrailActivity ? false : preferRoadLayout,
        airportZones,
        budget,
        skipOverpassAudit: skipAudit,
        auditWithinKm: halfTargetKm,
      });
      // Run: reach the greenway through signalized crossings when the direct way crosses a busy
      // road unprotected (same detour as the street passes)
      if (activity === 'run' && outResult?.crossingsVerified && budget.used < budget.maxCalls) {
        // The greenway's own trail crossings stay: detouring to a signal would leave the greenway
        const offGreenway = (xs: SafeCrossing[]) =>
          xs.filter(isUnprotectedCrossing).filter((x) => !greenSegments || !isPointOnSegments([x.lat, x.lng], greenSegments, 25));
        const unprotected = offGreenway(outResult.safeCrossings);
        const vias = pickProtectedCrossingVias(outResult.coordinates, unprotected, safeCrossingNodes);
        if (vias.length > 0) {
          budget.onStatus?.('Re-routing through signalized crossings…');
          const viaRes = await fetchRealRoadPath(
            insertViasIntoWaypoints(gwWaypoints, outResult.coordinates, vias),
            activity,
            {
              allowUTurns: true,
              safeCrossingNodes,
              preferRoadLayout,
              airportZones,
              budget,
              skipOverpassAudit: skipAudit,
              auditWithinKm: halfTargetKm,
            }
          );
          if (
            viaRes &&
            viaRes.coordinates.length >= 2 &&
            !viaRes.hasProhibitedRamps &&
            viaRes.crossingsVerified &&
            offGreenway(viaRes.safeCrossings).length < unprotected.length
          ) {
            outResult = viaRes;
          }
        }
      }
      // Greenway ends before the turnaround? Keep going past its end (on streets) by the
      // missing distance instead of throwing the greenway route away.
      if (outResult && outResult.coordinates.length >= 2 && budget.used < budget.maxCalls) {
        const gotKm = calculateTotalDistanceKm(outResult.coordinates);
        if (gotKm < halfTargetKm * 0.85 && gwWaypoints.length >= 2) {
          const last = gwWaypoints[gwWaypoints.length - 1];
          const prev = gwWaypoints[Math.max(0, gwWaypoints.length - 4)];
          const dy = last[0] - prev[0];
          const dx = (last[1] - prev[1]) * Math.cos((last[0] * Math.PI) / 180);
          const len = Math.hypot(dx, dy) || 1;
          const extraKm = (halfTargetKm - gotKm) * 1.1;
          const ext: [number, number] = [
            last[0] + ((dy / len) * extraKm) / kmPerLat,
            last[1] + ((dx / len) * extraKm) / (kmPerLat * Math.cos((last[0] * Math.PI) / 180)),
          ];
          const extRes = await fetchRealRoadPath([...gwWaypoints, ext], activity, {
            allowUTurns: true,
            safeCrossingNodes,
            preferRoadLayout,
            airportZones,
            budget,
            skipOverpassAudit: skipAudit,
            auditWithinKm: halfTargetKm,
          });
          if (
            extRes &&
            extRes.coordinates.length >= 2 &&
            !extRes.hasProhibitedRamps &&
            !(isRoadCycling && extRes.hasUnpavedTrail) &&
            calculateTotalDistanceKm(extRes.coordinates) > gotKm
          ) {
            outResult = extRes;
          }
        }
      }
      if (outResult && outResult.coordinates.length >= 2) {
        const leg = sliceOutboundAndMirror(outResult.coordinates, halfTargetKm);
        const legDistKm = calculateTotalDistanceKm(leg);
        if (legDistKm >= halfTargetKm * 0.85) {
          const combined = [...leg, ...[...leg].reverse().slice(1)];
          recordCandidate(combined, outResult);
        }
      }
    }
  }

  // Hike/MTB with trails AT the pin: the centroid of "nearest-to-start" points sits on the pin,
  // so its bearing was effectively random (often down a street). Aim at the most trail instead.
  if (isTrailActivity && trailSegments && trailSegments.length > 0) {
    const ranked = rankTrailBearings(
      [start.lat, start.lng],
      trailSegments.filter((sg) => sg.weight >= 0.3),
      Math.max(0.5, halfTargetKm),
      0.1
    );
    if (ranked.length > 0) {
      baseBearing = ranked[variantIndex % Math.min(3, ranked.length)].bearing;
    }
  }

  // 2. Multi-bearing out-and-back passes (4 compass directions for road_bike, 3 well-spaced directions otherwise)
  const bearingOffsets = isRoadCycling
    ? [0, Math.PI / 2, -Math.PI / 2, Math.PI]
    : [0, Math.PI / 2, -Math.PI / 2];
  if (!isCandidateGoodEnough(currentBest(), activity, targetDistanceKm, toleranceMargin)) {
    for (let pass = 0; pass < bearingOffsets.length; pass++) {
      if (budget.used >= budget.maxCalls) break;
      budget.onStatus?.(`Routing out & back ${pass + 1} of ${bearingOffsets.length}…`);

      const currentBearing = baseBearing + bearingOffsets[pass];
      const probeStraightKm = halfTargetKm * 1.15;

      let probeLat = start.lat + (probeStraightKm / kmPerLat) * Math.sin(currentBearing);
      let probeLng = start.lng + (probeStraightKm / kmPerLng) * Math.cos(currentBearing);

      if (corridors.length > 0) {
        let closestNode: CorridorNode | null = null;
        let closestPt: [number, number] | null = null;
        let minWeightedD = Infinity;
        for (const n of corridors) {
          if (
            isRoadCycling &&
            (n.type === 'trail' || n.type === 'mtb_trail' || n.type === 'gravel_path')
          ) {
            continue;
          }
          if (
            isRoadCycling &&
            avoidUnpavedPoints.some(
              (up) => calculateDistanceMeters([n.lat, n.lng], up) < 600
            )
          ) {
            continue;
          }
          // Aim at the point ON the corridor near the probe. (Run / road bike used the corridor's
          // point nearest the START, so a 10 mi leg got aimed ~3 mi out and every leg came up short.)
          const near = nearestCorridorPoint(n, [probeLat, probeLng]);
          const d = near.distM;
          if (d >= probeStraightKm * 1000 * 0.65) continue;
          // ...and never snap the turnaround back toward the start
          if (calculateDistanceMeters([start.lat, start.lng], near.pt) < probeStraightKm * 1000 * 0.6) continue;
          const weight =
            activity === 'mountain_bike'
              ? n.type === 'mtb_trail'
                ? 0.15
                : n.type === 'gravel_path'
                ? 0.3
                : n.type === 'trail'
                ? 0.45
                : 2.0
              : activity === 'hike'
              ? n.type === 'trail'
                ? 0.2
                : 2.5
              : isRoadCycling
              ? n.type === 'bike_lane'
                ? 0.25
                : n.type === 'greenway'
                ? 0.3
                : 1.5
              : n.type === 'greenway'
              ? 0.2
              : n.type === 'park'
              ? 0.25
              : 1.2;
          if (d * weight < minWeightedD) {
            minWeightedD = d * weight;
            closestNode = n;
            closestPt = near.pt;
          }
        }
        if (closestNode && closestPt) {
          probeLat = closestPt[0];
          probeLng = closestPt[1];
        }
      }

      if (isPointNearAirportZone([probeLat, probeLng], airportZones)) continue;

      let outResult = await fetchRealRoadPath(
        [
          [start.lat, start.lng],
          [probeLat, probeLng],
        ],
        activity,
        {
          allowUTurns: false,
          safeCrossingNodes,
          preferRoadLayout,
          airportZones,
          budget,
          skipOverpassAudit: skipAudit,
          auditWithinKm: halfTargetKm,
        }
      );

      // Road bike: a 2-point request lets the router cut through dirt paths. If the outbound leg
      // hit unpaved surface, re-route the SAME direction through paved streets / bike lanes (R5).
      if (
        isRoadCycling &&
        outResult &&
        outResult.hasUnpavedTrail &&
        budget.used < budget.maxCalls
      ) {
        if (outResult.stepUnpavedPoints) avoidUnpavedPoints.push(...outResult.stepUnpavedPoints);
        const pavedVia = pickPavedViaPoints(
          start,
          currentBearing,
          halfTargetKm,
          corridors,
          avoidUnpavedPoints,
          kmPerLat,
          kmPerLng
        );
        if (pavedVia.length > 0) {
          budget.onStatus?.('Re-routing on paved streets…');
          const pavedRes = await fetchRealRoadPath(
            [[start.lat, start.lng], ...pavedVia],
            activity,
            {
              allowUTurns: false,
              safeCrossingNodes,
              preferRoadLayout,
              airportZones,
              budget,
              skipOverpassAudit: skipAudit,
              auditWithinKm: halfTargetKm,
            }
          );
          if (pavedRes && pavedRes.coordinates.length >= 2 && !pavedRes.hasUnpavedTrail) {
            outResult = pavedRes;
          }
        }
      }

      // Run: if the used half of the outbound leg crosses a busy road with no signal / all-way
      // stop, re-route the SAME direction through the nearest protected crossing(s).
      if (
        activity === 'run' &&
        outResult &&
        outResult.crossingsVerified &&
        budget.used < budget.maxCalls
      ) {
        const unprotected = outResult.safeCrossings.filter(isUnprotectedCrossing);
        const vias = pickProtectedCrossingVias(outResult.coordinates, unprotected, safeCrossingNodes);
        if (vias.length > 0) {
          budget.onStatus?.('Re-routing through signalized crossings…');
          const viaWps = insertViasIntoWaypoints(
            [
              [start.lat, start.lng],
              [probeLat, probeLng],
            ],
            outResult.coordinates,
            vias
          );
          const viaRes = await fetchRealRoadPath(viaWps, activity, {
            allowUTurns: false,
            safeCrossingNodes,
            preferRoadLayout,
            airportZones,
            budget,
            skipOverpassAudit: skipAudit,
            auditWithinKm: halfTargetKm,
          });
          if (
            viaRes &&
            viaRes.coordinates.length >= 2 &&
            !viaRes.hasProhibitedRamps &&
            viaRes.crossingsVerified &&
            viaRes.safeCrossings.filter(isUnprotectedCrossing).length < unprotected.length
          ) {
            outResult = viaRes;
          }
        }
      }

      if (!outResult || outResult.coordinates.length < 2) continue;

      let outboundLeg = sliceOutboundAndMirror(outResult.coordinates, halfTargetKm);
      let outDistKm = calculateTotalDistanceKm(outboundLeg);

      // Leg came up short (turnaround snapped to a road near the start, dead end, …)? Aim the SAME
      // direction further out once before giving up on it.
      if (outDistKm < halfTargetKm * 0.85 && budget.used < budget.maxCalls) {
        const stretch = Math.min(2.5, Math.max(1.3, halfTargetKm / Math.max(0.2, outDistKm)));
        const farLat = start.lat + ((probeStraightKm * stretch) / kmPerLat) * Math.sin(currentBearing);
        const farLng = start.lng + ((probeStraightKm * stretch) / kmPerLng) * Math.cos(currentBearing);
        budget.onStatus?.('Reaching further out…');
        const farRes = await fetchRealRoadPath(
          [
            [start.lat, start.lng],
            [farLat, farLng],
          ],
          activity,
          {
            allowUTurns: false,
            safeCrossingNodes,
            preferRoadLayout,
            airportZones,
            budget,
            skipOverpassAudit: skipAudit,
            auditWithinKm: halfTargetKm,
          }
        );
        if (farRes && farRes.coordinates.length >= 2 && !farRes.hasProhibitedRamps && !(isRoadCycling && farRes.hasUnpavedTrail)) {
          const farLeg = sliceOutboundAndMirror(farRes.coordinates, halfTargetKm);
          const farKm = calculateTotalDistanceKm(farLeg);
          if (farKm > outDistKm) {
            outResult = farRes;
            outboundLeg = farLeg;
            outDistKm = farKm;
          }
        }
      }

      // C-8: If outbound leg fell short (<85% of halfTargetKm) and more bearings remain, try next direction
      if (outDistKm < halfTargetKm * 0.85 && pass < bearingOffsets.length - 1) {
        // Store only as last-resort fallback if nothing better exists
        const shortCombined = [...outboundLeg, ...[...outboundLeg].reverse().slice(1)];
        recordCandidate(shortCombined, outResult);
        continue;
      }

      let inboundLeg: [number, number][] = [];
      let returnNodeIds: number[] = [];
      if (activity === 'mountain_bike' && budget.used < budget.maxCalls) {
        const turnaround = outboundLeg[outboundLeg.length - 1];
        const returnRes = await fetchRealRoadPath(
          [turnaround, [start.lat, start.lng]],
          activity,
          {
            allowUTurns: false,
            safeCrossingNodes,
            preferRoadLayout: false,
            airportZones,
            budget,
            skipOverpassAudit: true,
          }
        );
        if (
          returnRes &&
          returnRes.coordinates.length >= 2 &&
          !returnRes.hasProhibitedRamps &&
          !returnRes.hasAirportProximity
        ) {
          const cleanRet = eliminateSpursAndInAndOuts(returnRes.coordinates, false);
          const retDistKm = calculateTotalDistanceKm(cleanRet);
          // C-8: Adjust MTB return leg distance so total stays within ±10%
          const remainingBudgetKm = Math.max(0.2, targetDistanceKm - outDistKm);
          if (Math.abs(retDistKm - remainingBudgetKm) / targetDistanceKm <= toleranceMargin) {
            inboundLeg = cleanRet;
            returnNodeIds = returnRes.routeNodeIds ?? [];
          } else if (retDistKm > remainingBudgetKm && outDistKm <= targetDistanceKm * 0.55) {
            // Re-slice outbound shorter to fit asymmetric MTB trail return loop within ±10%
            const adjustedOut = sliceOutboundAndMirror(
              outResult.coordinates,
              Math.max(0.2, targetDistanceKm - retDistKm)
            );
            const adjCombined = [...adjustedOut, ...cleanRet.slice(1)];
            if (
              Math.abs(calculateTotalDistanceKm(adjCombined) - targetDistanceKm) /
                targetDistanceKm <=
              toleranceMargin
            ) {
              recordCandidate(adjCombined, outResult, returnRes.routeNodeIds ?? []);
              if (isCandidateGoodEnough(currentBest(), activity, targetDistanceKm, toleranceMargin)) break;
              continue;
            }
          }
        }
      }

      if (inboundLeg.length === 0) {
        inboundLeg = [...outboundLeg].reverse();
      }

      const combined = [...outboundLeg, ...inboundLeg.slice(1)];
      recordCandidate(combined, outResult, returnNodeIds);

      if (isCandidateGoodEnough(currentBest(), activity, targetDistanceKm, toleranceMargin)) {
        break;
      }
    }
  }

  const winner = currentBest();
  if (!winner || winner.coords.length < 2) {
    throw new Error(
      false
        ? ROAD_BIKE_UNPAVED_MESSAGE
        : 'Unable to build a real-road Out & Back route here. Try another starting point or target distance.'
    );
  }

  const smoothedCoords = minimizeMicroTurns(winner.coords, true);
  const finalCoords = enforceDistanceTolerance(
    smoothedCoords,
    targetDistanceKm,
    toleranceMargin
  );
  const technicalWarnings = collectTechnicalWarnings(finalCoords, corridors, activity);
  const gravelFallbackUsed =
    activity === 'mountain_bike' &&
    corridors.some((c) => c.type === 'gravel_path') &&
    !corridors.some((c) => c.type === 'mtb_trail');

  return {
    coordinates: finalCoords,
    safeCrossings: winner.safeCrossings,
    safeCrossingNodes,
    routeNodeIds: winner.routeNodeIds,
    technicalWarnings: technicalWarnings.length > 0 ? technicalWarnings : undefined,
    gravelFallbackUsed: gravelFallbackUsed || undefined,
    safetyFallbackUsed: !winner.safe || undefined,
    terrainFocus: winner.audit?.terrainFocus,
    surfaceType: winner.audit?.surfaceType,
  };
}

// ---------------------------------------------------------------------------
// Composed routes: Loop and Out & Back built from Point to Point legs.
// Point to Point works well because every request is just two points (the router picks the
// natural way, road bikes get alternatives to dodge dirt) and each leg is chosen on its own merits.
// Loop = start → A → B → start, Out & Back = start → turnaround, mirrored. The app picks A, B and
// the turnaround on the trail / greenway / bike-lane network when it has it, else by direction.
// ---------------------------------------------------------------------------

interface LegShared {
  corridors: CorridorNode[];
  safeCrossingNodes: SafeCrossingNode[];
  trailSegments?: TrailSegment[];
  greenSegments?: TrailSegment[];
  airportZones: AirportZone[];
  skipAudit: boolean;
  preferRoadLayout: boolean;
}

interface LegResult {
  coords: [number, number][];
  res: RealRoadPathResult;
  km: number;
}

/** One Point to Point leg a → b: the direct way and the network way, the best one by the usual scoring. */
async function routeNetworkLeg(
  a: [number, number],
  b: [number, number],
  activity: ActivityType,
  budget: RoutingBudget,
  sh: LegShared,
  variantIndex: number,
  auditWithinKm?: number,
  /** Resize passes: the direct way only (1 request instead of up to 3), so a loop can be
   *  resized more times inside the time limit (update 24). */
  cheap = false
): Promise<LegResult | null> {
  const route = (wps: [number, number][]) =>
    fetchRealRoadPath(wps, activity, {
      allowUTurns: true,
      safeCrossingNodes: sh.safeCrossingNodes,
      preferRoadLayout: sh.preferRoadLayout,
      airportZones: sh.airportZones,
      budget,
      skipOverpassAudit: sh.skipAudit,
      auditWithinKm,
    });
  type Raw = { res: RealRoadPathResult; wps: [number, number][] };
  const raws: Raw[] = [];
  const add = (res: RealRoadPathResult | null, wps: [number, number][]) => {
    if (!res || res.coordinates.length < 2 || res.hasProhibitedRamps || res.hasAirportProximity) return null;
    const r = { res, wps };
    raws.push(r);
    return r;
  };
  add(await route([a, b]), [a, b]);
  const straightKm = calculateDistanceMeters(a, b) / 1000;
  const wps = buildPointToPointCorridorWaypoints(
    { lat: a[0], lng: a[1] },
    { lat: b[0], lng: b[1] },
    sh.corridors,
    activity,
    straightKm * 1.3,
    variantIndex
  );
  if (!cheap && wps && budget.used < budget.maxCalls) add(await route(wps), wps);
  if (raws.length === 0) return null;
  const directKm = Math.min(...raws.map((r) => calculateTotalDistanceKm(r.res.coordinates)));
  const build = (r: Raw) =>
    buildRouteCandidate(r.res.coordinates, r.res, activity, directKm, [], sh.trailSegments, r.wps, sh.greenSegments);
  let cands = raws.map(build);
  // Run: unprotected street crossings (not a greenway's own) → nearby signals
  if (!cheap && activity === 'run' && budget.used < budget.maxCalls) {
    const best = pickBestRouteCandidate(cands, activity, directKm, 0.3);
    const off = best
      ? best.safeCrossings
          .filter(isUnprotectedCrossing)
          .filter((x) => !sh.greenSegments || !isPointOnSegments([x.lat, x.lng], sh.greenSegments, 25))
      : [];
    if (best?.waypoints && off.length > 0) {
      const vias = pickProtectedCrossingVias(best.coords, off, sh.safeCrossingNodes);
      if (vias.length > 0) {
        const vw = insertViasIntoWaypoints(best.waypoints, best.coords, vias);
        const r = add(await route(vw), vw);
        if (r) cands = [...cands, build(r)];
      }
    }
  }
  const win = pickBestRouteCandidate(cands, activity, directKm, 0.3);
  if (!win) return null;
  const raw = raws[cands.indexOf(win)] ?? raws.find((r) => r.res.coordinates === win.coords) ?? raws[0];
  return { coords: win.coords, res: raw.res, km: calculateTotalDistanceKm(win.coords) };
}

/** Joins leg results into one route result (flags OR-ed, shares length-weighted). */
function mergeLegResults(legs: LegResult[], coords: [number, number][]): RealRoadPathResult {
  const total = legs.reduce((s, l) => s + l.km, 0) || 1;
  const wavg = (f: (r: RealRoadPathResult) => number | undefined) =>
    legs.reduce((s, l) => s + (f(l.res) ?? 0) * l.km, 0) / total;
  const sum = (f: (r: RealRoadPathResult) => number | undefined) => legs.reduce((s, l) => s + (f(l.res) ?? 0), 0);
  return {
    coordinates: coords,
    distanceKm: calculateTotalDistanceKm(coords),
    safeCrossings: legs.flatMap((l) => l.res.safeCrossings),
    hasProhibitedRamps: legs.some((l) => l.res.hasProhibitedRamps),
    hasAirportProximity: legs.some((l) => l.res.hasAirportProximity),
    hasHighSpeedRoad: legs.some((l) => l.res.hasHighSpeedRoad),
    hasUnpavedTrail: legs.some((l) => l.res.hasUnpavedTrail),
    suspectUnpaved: legs.some((l) => !!l.res.suspectUnpaved),
    surfaceVerified: legs.every((l) => !!l.res.surfaceVerified),
    crossingsVerified: legs.every((l) => !!l.res.crossingsVerified),
    parkingM: sum((r) => r.parkingM),
    busyRoadShare: wavg((r) => r.busyRoadShare),
    softUnpavedM: sum((r) => r.softUnpavedM),
    majorRoadShare: wavg((r) => r.majorRoadShare),
    industrialShare: wavg((r) => r.industrialShare),
    highwayM: sum((r) => r.highwayM),
    routeNodeIds: legs.flatMap((l) => l.res.routeNodeIds ?? []),
  };
}

/** The first `km` of a path (interpolating the last point). */
function cutPathAtKm(coords: [number, number][], km: number): [number, number][] {
  const out: [number, number][] = [coords[0]];
  let acc = 0;
  for (let i = 1; i < coords.length; i++) {
    const d = calculateDistanceMeters(coords[i - 1], coords[i]) / 1000;
    if (acc + d >= km) {
      const t = d > 0 ? (km - acc) / d : 0;
      out.push([
        coords[i - 1][0] + (coords[i][0] - coords[i - 1][0]) * t,
        coords[i - 1][1] + (coords[i][1] - coords[i - 1][1]) * t,
      ]);
      return out;
    }
    acc += d;
    out.push(coords[i]);
  }
  return out;
}

export async function generateComposedRoute(
  start: LatLng,
  targetDistanceKm: number,
  routeType: 'loop' | 'out_and_back',
  activity: ActivityType,
  budget: RoutingBudget,
  variantIndex: number = 0,
  recent: [number, number][][] = []
): Promise<{
  coordinates: [number, number][];
  safeCrossings: SafeCrossing[];
  safeCrossingNodes: SafeCrossingNode[];
  routeNodeIds: number[];
  technicalWarnings?: TechnicalSegmentWarning[];
  gravelFallbackUsed?: boolean;
  safetyFallbackUsed?: boolean;
  terrainFocus?: string;
  surfaceType?: string;
  /** Passes the same safety / surface / distance bar the classic planner stops at. */
  goodEnough: boolean;
} | null> {
  const isTrail = isTrailActivityType(activity);
  const isRoadCycling = isRoadCyclingActivity(activity);
  const s0: [number, number] = [start.lat, start.lng];
  const tol = distanceToleranceFraction(targetDistanceKm);
  const halfKm = targetDistanceKm / 2;

  budget.onStatus?.('Finding greenways & trails…');
  const discovered = await discoverCorridorAndCrossingContext(
    start,
    Math.min(12, Math.max(2, targetDistanceKm * (routeType === 'loop' ? 0.35 : 0.55))),
    activity,
    []
  );
  const sh: LegShared = {
    corridors: discovered.corridors,
    safeCrossingNodes:
      discovered.safeCrossingNodes.length > 0 ? discovered.safeCrossingNodes : getAreaContextNear(start)?.signals ?? [],
    trailSegments: isTrail ? buildTrailSegments(discovered.corridors, activity) : undefined,
    greenSegments: activity === 'run' || isRoadCycling ? buildGreenwaySegments(discovered.corridors, activity) : undefined,
    airportZones: [],
    skipAudit: !(isRoadCycling || isTrail || activity === 'run'),
    preferRoadLayout: isTrail ? false : isBikeActivity(activity),
  };
  let segs = anchorSegmentsFor(activity, sh.trailSegments, sh.greenSegments);
  if (segs.length === 0) {
    // Only point data (Photon fallback when Postpass / Overpass are down): each greenway / trail
    // hit becomes a short stub so it can still be aimed at
    const types: CorridorNode['type'][] =
      activity === 'run'
        ? ['greenway']
        : isRoadCycling
        ? ['greenway', 'bike_lane']
        : isTrail
        ? trailTypesForActivity(activity)
        : [];
    segs = sh.corridors
      .filter((c) => types.includes(c.type))
      .map((c) => ({ a: [c.lat, c.lng] as [number, number], b: [c.lat, c.lng] as [number, number], lengthM: 200, weight: 1 }));
  }
  const candidates: RouteCandidate[] = [];
  const record = (coords: [number, number][], res: RealRoadPathResult, wps: [number, number][]) => {
    if (coords.length < 3) return null;
    const c = buildRouteCandidate(coords, res, activity, targetDistanceKm, [], sh.trailSegments, wps, sh.greenSegments);
    candidates.push(c);
    return c;
  };
  // Routes shown on the last few clicks only win when nothing new is usable
  // A repeat that fits beats a new route that misses the distance or rides dirt: an error is
  // worse than showing a route again (update 23)
  const usableOff = Math.max(2 * tol, 0.1);
  const best = () => {
    const fresh = candidates.filter(
      (c) =>
        !recent.some((r) => isRepeatRoute(c.coords, r)) &&
        !c.knownUnpaved &&
        c.diffKm / targetDistanceKm <= usableOff
    );
    return pickBestRouteCandidate(fresh.length > 0 ? fresh : candidates, activity, targetDistanceKm, tol);
  };
  const isFresh = (c: RouteCandidate | null) => !!c && !recent.some((r) => isRepeatRoute(c.coords, r));
  // Good enough to stop = good AND not a route shown on the last few clicks
  const good = () => {
    const b = best();
    return isCandidateGoodEnough(b, activity, targetDistanceKm, tol) && isFresh(b);
  };
  const vr = (salt: number) => variantRandom(variantIndex, salt);

  // Directions to try: network directions first (most trail / greenway), then plain compass
  // directions, rotated by variant so Regenerate shows a different route
  const directions = (distKm: number, rotate = true): { bearing: number; p: [number, number] }[] => {
    // Network directions first. Regenerate rotates only among the strong ones (≥ half the best),
    // so a click never swaps the greenbelt for a random compass direction.
    const net = segs.length > 0 ? pickAnchorDirections(anchorCandidates(start, segs, distKm * 0.7, distKm * 1.3), 3, 70) : [];
    const strong = net.filter((d) => d.density >= net[0].density * 0.5);
    const weak = net.filter((d) => !strong.includes(d));
    const k = rotate && strong.length > 0 ? variantIndex % strong.length : 0;
    const out: { bearing: number; p: [number, number] }[] = [...strong.slice(k), ...strong.slice(0, k), ...weak].map((d) => ({
      bearing: d.bearing,
      p: d.p,
    }));
    // Compass directions only as a fallback (per-activity offset so road bike ≠ MTB from one pin)
    const b0 = ((rotate ? variantIndex * 67 : 0) + (getActivityBearingOffsetRad(activity) * 180) / Math.PI + 360) % 360;
    for (const b of [b0, b0 + 120, b0 + 240]) {
      if (out.every((o) => calculateAngleDelta(o.bearing, b) >= 60)) out.push({ bearing: b % 360, p: pointOnBearing(start, b, distKm) });
    }
    return out;
  };
  const farthestAlong = (bearing: number, minKm: number, maxKm: number, r = 0): [number, number] | null => {
    if (segs.length === 0) return null;
    const cs = anchorCandidates(start, segs, minKm, maxKm)
      .filter((x) => calculateAngleDelta(x.bearing, bearing) <= 30)
      .sort((x, y) => y.dKm - x.dKm);
    // r > 0 (Regenerate): any of the far candidates, so the route can take another branch
    const c = cs[Math.min(cs.length - 1, Math.floor(r * Math.min(4, cs.length)))];
    return c ? c.p : null;
  };

  if (routeType === 'out_and_back') {
    const wantKm = halfKm / 1.15; // aim long: the leg is cut at halfway
    // Regenerate: first the strong network directions in turn, then the others
    const allDirs = directions(wantKm, false);
    const startAt = allDirs.length > 0 ? variantIndex % allDirs.length : 0;
    const rotated = [...allDirs.slice(startAt), ...allDirs.slice(0, startAt)];
    for (const [di, dir0] of rotated.slice(0, 3).entries()) {
      // Regenerate: the direction wobbles ±20° and the turnaround may sit on another far branch
      const dir =
        variantIndex === 0 && di === 0
          ? dir0
          : { bearing: (dir0.bearing + (vr(11 + di) - 0.5) * 40 + 360) % 360, p: dir0.p };
      let T =
        farthestAlong(dir.bearing, wantKm * 0.7, wantKm * 1.6, variantIndex === 0 ? 0 : vr(21 + di)) ??
        (dir === dir0 ? dir0.p : pointOnBearing(start, dir.bearing, wantKm));
      for (let iter = 0; iter < 3; iter++) {
        if (budget.used >= budget.maxCalls) break;
        budget.onStatus?.(iter === 0 ? 'Routing out & back…' : 'Moving the turnaround…');
        const leg = await routeNetworkLeg(s0, T, activity, budget, sh, variantIndex, halfKm);
        if (!leg) break;
        const out = leg.km > halfKm ? cutPathAtKm(leg.coords, halfKm) : leg.coords;
        const full = [...out, ...[...out].reverse().slice(1)];
        record(full, mergeLegResults([leg], full), [s0, T]);
        if (leg.km >= halfKm * (1 - tol)) break;
        const dNow = calculateDistanceMeters(s0, T) / 1000;
        const dNext = Math.min(dNow * 2.5, dNow * (halfKm / Math.max(0.1, leg.km)) * 1.08);
        T = farthestAlong(dir.bearing, dNow * 1.05, dNext * 1.3) ?? pointOnBearing(start, calculateHeadingDeg(s0, T), dNext);
      }
      if (good()) break;
    }
  } else {
    // Corner directions are fixed on the first try; later tries only resize the triangle
    // (secant on the routed length), so the distance converges instead of jumping between shapes.
    let sideKm = targetDistanceKm / 1.3 / 3;
    // Loop plans: every direction × both sides (B 60° left or right of A), best first.
    // Regenerate walks through them, so repeat clicks give genuinely different loops.
    const planDirs = directions(sideKm, false);
    const sideScore = (bA: number, t: number) => {
      if (segs.length === 0) return 0;
      const ideal = pointOnBearing(start, bA + t, sideKm);
      return anchorCandidates(start, segs, sideKm * 0.6, sideKm * 1.4)
        .filter((c) => calculateDistanceMeters(c.p, ideal) <= sideKm * 400)
        .reduce((m, c) => Math.max(m, c.density), 0);
    };
    const plans: { bA: number; turn: number }[] = [];
    for (const d of planDirs) {
      const sides = sideScore(d.bearing, -60) > sideScore(d.bearing, 60) * 1.2 ? [-60, 60] : [60, -60];
      for (const t of sides) plans.push({ bA: d.bearing, turn: t });
    }
    if (plans.length > 0) {
      // Regenerate: start at this click's plan, wobble its shape (direction ±20°, corner angle
      // 45–75°, uneven sides), and move on to the next plan when the loop repeats a recent one
      const baseSideKm = sideKm;
      let planIdx = variantIndex % plans.length;
      let switches = 0;
      const shapeOf = (k: number) => {
        const jitter = variantIndex === 0 && k === 0 ? 0 : 1;
        const p = plans[(planIdx + plans.length) % plans.length];
        const turnMag = 60 + jitter * (vr(31 + k) - 0.5) * 30;
        return {
          bA: (p.bA + jitter * (vr(41 + k) - 0.5) * 40 + 360) % 360,
          turn: Math.sign(p.turn) * turnMag,
          skewA: 1 + jitter * (vr(51 + k) - 0.5) * 0.3,
          skewB: 1 + jitter * (vr(61 + k) - 0.5) * 0.3,
        };
      };
      let shape = shapeOf(0);
      // Corner near the ideal spot, on the network when there is some within a quarter side
      const corner = (bearing: number, km: number): [number, number] => {
        const ideal = pointOnBearing(start, bearing, km);
        if (segs.length === 0) return ideal;
        const near = anchorCandidates(start, segs, km * 0.7, km * 1.3).filter(
          (c) => calculateDistanceMeters(c.p, ideal) <= km * 250
        )[0];
        return near ? near.p : ideal;
      };
      let tried: { side: number; got: number }[] = [];
      let learnedRatio = 0;
      for (let attempt = 0; attempt < 7 && !good(); attempt++) {
        if (budget.used >= budget.maxCalls - 2 || budgetSpent(budget)) break;
        const A = corner(shape.bA, sideKm * shape.skewA);
        const B = corner(shape.bA + shape.turn, sideKm * shape.skewB);
        budget.onStatus?.(attempt === 0 ? 'Routing the loop leg by leg…' : switches > 0 && tried.length === 0 ? 'Trying a different loop…' : 'Resizing the loop…');
        const legs: LegResult[] = [];
        for (const [a, b] of [
          [s0, A],
          [A, B],
          [B, s0],
        ] as [[number, number], [number, number]][]) {
          // first pass of each plan in full (greenway corridor, safe crossings); resizes cheap
          const leg = await routeNetworkLeg(a, b, activity, budget, sh, variantIndex, undefined, tried.length > 0 && activity !== 'run');
          if (!leg) break;
          legs.push(leg);
        }
        if (legs.length < 3) {
          sideKm *= 0.85; // a corner may sit somewhere unroutable; pull the loop in a little
          continue;
        }
        const joined: [number, number][] = [];
        for (const l of legs) {
          for (const p of l.coords) {
            const last = joined[joined.length - 1];
            if (!last || calculateDistanceMeters(last, p) > 1) joined.push(p);
          }
        }
        const coords = eliminateSpursAndInAndOuts(joined, true);
        const cand = record(coords, mergeLegResults(legs, coords), [s0, A, B, s0]);
        // Same loop as a recent click: a resize won't change that, so switch to the next plan
        const got = calculateTotalDistanceKm(coords);
        if (got > 0.2) learnedRatio = got / sideKm; // route km per km of side, for this area
        if (cand && !isFresh(cand) && switches < 2) {
          switches++;
          planIdx++;
          shape = shapeOf(switches);
          // start the new plan at the size that fitted here, not from scratch
          sideKm = learnedRatio ? targetDistanceKm / learnedRatio : baseSideKm;
          tried = [];
          continue;
        }
        tried.push({ side: sideKm, got });
        if (Math.abs(got - targetDistanceKm) / targetDistanceKm <= tol) break;
        let next = sideKm * (targetDistanceKm / Math.max(0.2, got));
        if (tried.length >= 2) {
          const p0 = tried[tried.length - 2];
          const p1 = tried[tried.length - 1];
          if (Math.abs(p1.got - p0.got) > 0.05 && Math.abs(p1.side - p0.side) > 1e-3) {
            const secant = p1.side + ((targetDistanceKm - p1.got) * (p1.side - p0.side)) / (p1.got - p0.got);
            if (secant > 0) next = secant;
          }
        }
        sideKm = Math.max(sideKm * 0.5, Math.min(sideKm * 1.8, next));
      }
    }
  }

  const winner = best();
  if (!winner) return null;
  const technicalWarnings = collectTechnicalWarnings(winner.coords, sh.corridors, activity);
  return {
    coordinates: winner.coords,
    safeCrossings: winner.safeCrossings,
    safeCrossingNodes: sh.safeCrossingNodes,
    routeNodeIds: winner.routeNodeIds,
    technicalWarnings: technicalWarnings.length > 0 ? technicalWarnings : undefined,
    gravelFallbackUsed:
      (activity === 'mountain_bike' &&
        sh.corridors.some((c) => c.type === 'gravel_path') &&
        !sh.corridors.some((c) => c.type === 'mtb_trail')) ||
      undefined,
    safetyFallbackUsed: !winner.safe || undefined,
    terrainFocus: winner.audit?.terrainFocus,
    surfaceType: winner.audit?.surfaceType,
    goodEnough: isCandidateGoodEnough(winner, activity, targetDistanceKm, tol),
  };
}

// ---------------------------------------------------------------------------
// Hike / MTB on the trail network itself (update 22)
// ---------------------------------------------------------------------------

/** Pin farther than this from any trail: leave it to the street planners. */
const TRAIL_NET_MAX_ACCESS_M = 1500;
/** Pin closer than this to a trail counts as "on the trail" (no street connection). */
const TRAIL_NET_ON_TRAIL_M = 40;

/** Trail lines (with a cost: proper trails 1, gravel / connectors a bit more) for the graph. */
function trailLinesFor(corridors: CorridorNode[], activity: ActivityType): TrailLine[] {
  const types = trailTypesForActivity(activity);
  const cost = (c: CorridorNode) =>
    activity === 'mountain_bike' ? (c.type === 'mtb_trail' ? 1 : c.type === 'trail' ? 1.1 : 1.2) : 1;
  return corridors
    .filter((c) => types.includes(c.type) && c.geometry && c.geometry.length >= 2)
    .map((c) => ({ coords: c.geometry, cost: cost(c) }));
}

/** The graph plus a node at the point of the network nearest p (split into its edge). */
function trailGraphFrom(
  corridors: CorridorNode[],
  activity: ActivityType,
  p: [number, number]
): { g: TrailGraph; node: number; accessM: number; q: [number, number] } | null {
  const lines = trailLinesFor(corridors, activity);
  if (lines.length === 0) return null;
  const g = buildTrailGraph(lines);
  if (g.edges.length === 0) return null;
  const near = nearestOnNetwork(g, p);
  if (!near || near.d > TRAIL_NET_MAX_ACCESS_M) return null;
  const node = insertNodeOnEdge(g, near.edge, near.seg, near.q);
  return { g, node, accessM: near.d, q: near.q };
}

/**
 * Hike / MTB Loop or Out & Back routed on the trail lines themselves (no street routing once on
 * the network, so the route can't wander onto residential streets). Returns null when there is
 * no usable trail network around the pin; the street-based planners run then.
 */
export async function generateTrailNetworkRoute(
  start: LatLng,
  targetDistanceKm: number,
  routeType: 'loop' | 'out_and_back',
  activity: ActivityType,
  budget: RoutingBudget,
  variantIndex: number = 0,
  recent: [number, number][][] = []
): Promise<{
  coordinates: [number, number][];
  safeCrossings: SafeCrossing[];
  safeCrossingNodes: SafeCrossingNode[];
  routeNodeIds: number[];
  technicalWarnings?: TechnicalSegmentWarning[];
  gravelFallbackUsed?: boolean;
  safetyFallbackUsed?: boolean;
  terrainFocus?: string;
  surfaceType?: string;
  goodEnough: boolean;
} | null> {
  if (!isTrailActivityType(activity)) return null;
  const s0: [number, number] = [start.lat, start.lng];
  budget.onStatus?.('Finding trails…');
  const discovered = await discoverCorridorAndCrossingContext(
    start,
    Math.min(12, Math.max(2, targetDistanceKm * (routeType === 'loop' ? 0.35 : 0.55))),
    activity,
    []
  );
  const tg = trailGraphFrom(discovered.corridors, activity, s0);
  if (!tg) return null;
  const { g, node, accessM, q } = tg;

  // Pin off the trail: walk / ride the street router to the nearest trail point (one request)
  let access: [number, number][] = [];
  if (accessM > TRAIL_NET_ON_TRAIL_M) {
    budget.onStatus?.('Connecting to the trail…');
    const res = await fetchRealRoadPath([s0, q], activity, { allowUTurns: true, budget, skipOverpassAudit: true });
    access = res && res.coordinates.length >= 2 ? res.coordinates : [s0, q];
  }
  const accessKm = access.length >= 2 ? calculateTotalDistanceKm(access) : 0;
  const netKm = targetDistanceKm - 2 * accessKm;
  if (netKm < targetDistanceKm * 0.4) return null; // mostly street: not a trail route
  if (reachableLengthM(g, node) < (routeType === 'loop' ? netKm * 0.5 : netKm * 0.25) * 1000) return null;

  const rand = seededRandom(Math.floor(variantRandom(variantIndex, 97) * 2 ** 31));
  const wrap = (c: [number, number][]) => (access.length >= 2 ? [...access, ...c.slice(1), ...[...access].reverse().slice(1)] : c);
  const repeats = (c: [number, number][]) => recent.some((r) => isRepeatRoute(wrap(c), r));
  budget.onStatus?.(routeType === 'loop' ? 'Building a loop on the trails…' : 'Building an out & back on the trails…');
  const plan =
    routeType === 'loop'
      ? planTrailLoop(g, node, netKm * 1000, rand, repeats) ?? planTrailOutAndBack(g, node, netKm * 1000, rand, repeats)
      : planTrailOutAndBack(g, node, netKm * 1000, rand, repeats);
  if (!plan || plan.coords.length < 2) return null;
  const coords = wrap(plan.coords);

  const tol = distanceToleranceFraction(targetDistanceKm);
  const km = calculateTotalDistanceKm(coords);
  const off = Math.abs(km - targetDistanceKm) / targetDistanceKm;
  const ctx = getAreaContextFor(coords);
  const safeCrossings = ctx ? detectCrossingsGeometric(ctx, coords) : [];
  const technicalWarnings = collectTechnicalWarnings(coords, discovered.corridors, activity);
  const mtbTrails = discovered.corridors.some((c) => c.type === 'mtb_trail');
  return {
    coordinates: coords,
    safeCrossings,
    safeCrossingNodes: discovered.safeCrossingNodes.length > 0 ? discovered.safeCrossingNodes : getAreaContextNear(start)?.signals ?? [],
    routeNodeIds: [],
    technicalWarnings: technicalWarnings.length > 0 ? technicalWarnings : undefined,
    gravelFallbackUsed:
      (activity === 'mountain_bike' && !mtbTrails && discovered.corridors.some((c) => c.type === 'gravel_path')) || undefined,
    terrainFocus: activity === 'mountain_bike' ? (mtbTrails ? 'MTB Trail Network' : 'Gravel & Dirt Paths') : 'Trail Network',
    surfaceType: 'Mapped trails (OSM)',
    goodEnough: off <= tol && !repeats(plan.coords) && (routeType === 'out_and_back' || plan.retraceShare <= 0.5),
  };
}

/**
 * Hike Point to Point on the trail network: the shortest way along trails between the two
 * points, when both are near the network and it isn't much longer than the street way.
 */
function trailNetworkPointToPoint(
  start: [number, number],
  end: [number, number],
  corridors: CorridorNode[],
  activity: ActivityType
): [number, number][] | null {
  const a = trailGraphFrom(corridors, activity, start);
  if (!a || a.accessM > 400) return null;
  const near = nearestOnNetwork(a.g, end);
  if (!near || near.d > 400) return null;
  const endNode = insertNodeOnEdge(a.g, near.edge, near.seg, near.q);
  const path = planTrailPath(a.g, a.node, endNode);
  if (!path) return null;
  const out: [number, number][] = [];
  if (a.accessM > 5) out.push(start);
  out.push(...path);
  if (near.d > 5) out.push(end);
  return out;
}

// ---------------------------------------------------------------------------
// Run / Road Bike on the downloaded street network (update 25)
// ---------------------------------------------------------------------------

/**
 * Run / Road Bike Loop or Out & Back planned on the street network downloaded for the area
 * (see streetNetwork.ts). Road bike: paved streets and paved bike paths only. Run: no ramps or
 * freeways, greenways first, busy streets / industrial land / unsignalized busy crossings avoided.
 * Returns null when the network can't be downloaded or doesn't fit; the older planners run then.
 */
export async function generateStreetNetworkRoute(
  start: LatLng,
  targetDistanceKm: number,
  routeType: 'loop' | 'out_and_back',
  activity: ActivityType,
  budget: RoutingBudget,
  variantIndex: number = 0,
  recent: [number, number][][] = []
): Promise<{
  coordinates: [number, number][];
  safeCrossings: SafeCrossing[];
  safeCrossingNodes: SafeCrossingNode[];
  routeNodeIds: number[];
  technicalWarnings?: TechnicalSegmentWarning[];
  gravelFallbackUsed?: boolean;
  safetyFallbackUsed?: boolean;
  terrainFocus?: string;
  surfaceType?: string;
  goodEnough: boolean;
} | null> {
  const act: NetActivity | null = activity === 'run' ? 'run' : isRoadCyclingActivity(activity) ? 'road_bike' : null;
  if (!act) return null;
  const s0: [number, number] = [start.lat, start.lng];
  budget.onStatus?.(act === 'run' ? 'Loading streets & greenways…' : 'Loading paved roads & bike paths…');
  const ctx = getAreaContextNear(start);
  const signals = (ctx?.signals ?? []).filter((n) => n.type === 'traffic_signals' || n.type === 'stop');
  const net = await loadNetworkGraph(start, targetDistanceKm, act, ctx, signals);
  if (!net) return null;
  const { g } = net;
  const near = nearestOnNetwork(g, s0);
  const maxAccessM = act === 'run' || net.residential ? 400 : 2500;
  if (!near || near.d > maxAccessM) return null;
  const node = insertNodeOnEdge(g, near.edge, near.seg, near.q);

  let access: [number, number][] = [];
  if (near.d > 30) {
    budget.onStatus?.('Connecting to the network…');
    const res = await fetchRealRoadPath([s0, near.q], activity, { allowUTurns: true, budget, skipOverpassAudit: true });
    access = res && res.coordinates.length >= 2 ? res.coordinates : [s0, near.q];
  }
  const accessKm = access.length >= 2 ? calculateTotalDistanceKm(access) : 0;
  const netKm = targetDistanceKm - 2 * accessKm;
  if (netKm < targetDistanceKm * 0.5) return null;

  const rand = seededRandom(Math.floor(variantRandom(variantIndex, 131) * 2 ** 31));
  const wrap = (c: [number, number][]) =>
    access.length >= 2 ? [...access, ...c.slice(1), ...[...access].reverse().slice(1)] : c;
  const repeats = (c: [number, number][]) => recent.some((r) => isRepeatRoute(wrap(c), r));
  budget.onStatus?.(routeType === 'loop' ? 'Planning the loop on the network…' : 'Planning the out & back on the network…');
  const plan =
    routeType === 'loop'
      ? planTrailLoop(g, node, netKm * 1000, rand, repeats, 40)
      : planTrailOutAndBack(g, node, netKm * 1000, rand, repeats);
  if (!plan || plan.coords.length < 2) return null;
  const coords = wrap(plan.coords);
  const tol = distanceToleranceFraction(targetDistanceKm);
  const off = Math.abs(calculateTotalDistanceKm(coords) - targetDistanceKm) / targetDistanceKm;
  const crossCtx = getAreaContextFor(coords);
  console.info('[Wayline] network planner:', act, routeType, calculateTotalDistanceKm(coords).toFixed(2), 'km', {
    off: +off.toFixed(3),
    retrace: +plan.retraceShare.toFixed(2),
    repeat: repeats(plan.coords),
    nodes: g.nodes.length,
  });
  return {
    coordinates: coords,
    safeCrossings: crossCtx ? detectCrossingsGeometric(crossCtx, coords) : [],
    safeCrossingNodes: ctx?.signals ?? [],
    routeNodeIds: [],
    terrainFocus: act === 'run' ? 'Streets & Greenways' : 'Paved Roads & Bike Paths',
    surfaceType: act === 'road_bike' ? 'Paved (mapped)' : undefined,
    goodEnough:
      off <= tol && !repeats(plan.coords) && (routeType === 'out_and_back' || plan.retraceShare <= 0.35),
  };
}

// ---------------------------------------------------------------------------
// Point to Point: start → end
// ---------------------------------------------------------------------------

/** Point to Point: longest straight-line gap between start and end (km). */
export const POINT_TO_POINT_MAX_STRAIGHT_KM = 80;
/** Point to Point with no distance set: how much longer than the direct way a safer / greener route may be. */
const P2P_DIRECT_SLACK = 0.3;

/** Thrown when the requested distance is shorter than the shortest way between the two points. */
export class PointToPointTooShortError extends Error {
  directKm: number;
  constructor(directKm: number) {
    super('Point to Point distance shorter than the direct route');
    this.directKm = directKm;
  }
}

/**
 * Point to Point: waypoints that follow the best greenway / bike path / trail lying roughly
 * between start and end (inside an ellipse whose start→p→end sum is at most maxSumKm).
 */
export function buildPointToPointCorridorWaypoints(
  start: LatLng,
  end: LatLng,
  corridors: CorridorNode[],
  activity: ActivityType,
  maxSumKm: number,
  variantIndex: number = 0
): [number, number][] | null {
  const types: CorridorNode['type'][] =
    activity === 'run'
      ? ['greenway']
      : isRoadCyclingActivity(activity)
      ? ['greenway', 'bike_lane']
      : isTrailActivityType(activity)
      ? trailTypesForActivity(activity)
      : [];
  if (types.length === 0) return null;
  const s: [number, number] = [start.lat, start.lng];
  const e: [number, number] = [end.lat, end.lng];
  const straightKm = calculateDistanceMeters(s, e) / 1000;
  if (straightKm < 0.2) return null;
  const sumKm = (p: [number, number]) => (calculateDistanceMeters(s, p) + calculateDistanceMeters(p, e)) / 1000;

  // Group by greenway (any "...greenbelt" name is one greenbelt); measure the length inside the ellipse
  const groups = new Map<string, { pts: [number, number][]; lenKm: number }>();
  for (const c of corridors) {
    if (!types.includes(c.type) || !c.geometry || c.geometry.length < 2) continue;
    const nm = (c.name || '').trim().toLowerCase();
    const key = !nm ? `way:${c.wayId}` : /greenbelt/.test(nm) ? 'greenbelt' : nm;
    let g = groups.get(key);
    for (let i = 0; i < c.geometry.length; i++) {
      const p = c.geometry[i];
      if (sumKm(p) > maxSumKm) continue;
      if (!g) {
        g = { pts: [], lenKm: 0 };
        groups.set(key, g);
      }
      g.pts.push(p);
      if (i > 0 && sumKm(c.geometry[i - 1]) <= maxSumKm) {
        g.lenKm += calculateDistanceMeters(c.geometry[i - 1], p) / 1000;
      }
    }
  }
  const minLenKm = Math.max(0.4, straightKm * 0.15);
  const ranked = [...groups.values()].filter((g) => g.lenKm >= minLenKm).sort((a, b) => b.lenKm - a.lenKm);
  if (ranked.length === 0) return null;
  // Repeat clicks may take the 2nd greenway, but only one nearly as long
  const strong = ranked.filter((g) => g.lenKm >= ranked[0].lenKm * 0.6).slice(0, 2);
  const chosen = strong[variantIndex % strong.length];

  // Order along start → end and keep one point every ~straight/10 (≥ 600 m)
  const kx = Math.cos((start.lat * Math.PI) / 180);
  const ax = (e[1] - s[1]) * kx;
  const ay = e[0] - s[0];
  const a2 = ax * ax + ay * ay || 1e-12;
  const proj = (p: [number, number]) => (((p[1] - s[1]) * kx) * ax + (p[0] - s[0]) * ay) / a2;
  const ordered = chosen.pts
    .map((p) => ({ p, t: proj(p) }))
    .filter((x) => x.t > 0.02 && x.t < 0.98)
    .sort((a, b) => a.t - b.t);
  if (ordered.length < 2) return null;
  const stepT = Math.max(0.6 / straightKm, 0.1);
  const out: [number, number][] = [ordered[0].p];
  let lastT = ordered[0].t;
  for (const x of ordered.slice(1, -1)) {
    if (x.t - lastT >= stepT && out.length < 9) {
      out.push(x.p);
      lastT = x.t;
    }
  }
  const last = ordered[ordered.length - 1];
  if (calculateDistanceMeters(out[out.length - 1], last.p) > 150) out.push(last.p);
  return [s, ...out, e];
}

/** A point `offsetKm` to the left (side = 1) or right (side = -1) of the start→end midpoint. */
function perpendicularDetourPoint(start: LatLng, end: LatLng, offsetKm: number, side: 1 | -1): [number, number] {
  const kx = 111.32 * Math.cos((((start.lat + end.lat) / 2) * Math.PI) / 180);
  const dx = (end.lng - start.lng) * kx;
  const dy = (end.lat - start.lat) * 111.32;
  const len = Math.hypot(dx, dy) || 1;
  // left normal of (dx, dy) is (-dy, dx)
  const nx = (-dy / len) * side;
  const ny = (dx / len) * side;
  return [(start.lat + end.lat) / 2 + (ny * offsetKm) / 111.32, (start.lng + end.lng) / 2 + (nx * offsetKm) / kx];
}

/**
 * Point to Point route. With no target distance (null) it finds the safest / greenest way
 * between the points (up to 30% longer than the direct way). With a target it stretches the route
 * with a detour to land on that distance.
 */
export async function generatePointToPointRoute(
  start: LatLng,
  end: LatLng,
  targetDistanceKm: number | null,
  activity: ActivityType,
  budget: RoutingBudget = createRoutingBudget(20),
  variantIndex: number = 0,
  previous?: [number, number][],
  recentRoutes: [number, number][][] = []
): Promise<{
  coordinates: [number, number][];
  safeCrossings: SafeCrossing[];
  safeCrossingNodes: SafeCrossingNode[];
  routeNodeIds: number[];
  technicalWarnings?: TechnicalSegmentWarning[];
  gravelFallbackUsed?: boolean;
  safetyFallbackUsed?: boolean;
  terrainFocus?: string;
  surfaceType?: string;
  directKm: number;
  /** Stretch mode: how far (fraction) the best route is from the target. */
  offTarget: number;
}> {
  const s: [number, number] = [start.lat, start.lng];
  const e: [number, number] = [end.lat, end.lng];
  const straightKm = calculateDistanceMeters(s, e) / 1000;
  const mid: LatLng = { lat: (start.lat + end.lat) / 2, lng: (start.lng + end.lng) / 2 };
  const isTrail = isTrailActivityType(activity);
  const isRoadCycling = isRoadCyclingActivity(activity);
  const preferRoadLayout = isBikeActivity(activity);
  const skipAudit = !(isRoadCycling || isTrail || activity === 'run');
  const airportZones: AirportZone[] = [];

  budget.onStatus?.('Finding greenways & trails…');
  const extraKm = targetDistanceKm ? Math.max(0, targetDistanceKm - straightKm) * 0.35 : 0;
  const discovered = await discoverCorridorAndCrossingContext(
    mid,
    Math.min(12, straightKm / 2 + 1.5 + extraKm),
    activity,
    airportZones
  );
  const corridors = discovered.corridors;
  const safeCrossingNodes =
    discovered.safeCrossingNodes.length > 0 ? discovered.safeCrossingNodes : getAreaContextNear(mid)?.signals ?? [];
  const trailSegments = isTrail ? buildTrailSegments(corridors, activity) : undefined;
  const greenSegments = activity === 'run' || isRoadCycling ? buildGreenwaySegments(corridors, activity) : undefined;

  const route = (wps: [number, number][]) =>
    fetchRealRoadPath(wps, activity, {
      allowUTurns: true,
      safeCrossingNodes,
      preferRoadLayout,
      airportZones,
      budget,
      skipOverpassAudit: skipAudit,
    });
  type Raw = { coords: [number, number][]; res: RealRoadPathResult; wps: [number, number][] };
  const raws: Raw[] = [];
  const add = (res: RealRoadPathResult | null, wps: [number, number][]): Raw | null => {
    if (!res || res.coordinates.length < 2 || res.hasProhibitedRamps || res.hasAirportProximity) return null;
    const r = { coords: res.coordinates, res, wps };
    raws.push(r);
    return r;
  };
  const kmOf = (r: Raw) => calculateTotalDistanceKm(r.coords);

  // 1. The direct way
  budget.onStatus?.('Routing start to end…');
  const direct = add(await route([s, e]), [s, e]);
  if (!direct) {
    throw new Error(
      isRoadCycling
        ? 'No paved route could be found between these two points. Try moving the start or end point.'
        : 'No route could be found between these two points. Try moving the start or end point.'
    );
  }
  const directKm = kmOf(direct);
  const stretch = !!targetDistanceKm && targetDistanceKm > directKm;
  // Direct mode = shortest SAFE way: a run may go up to 45% longer to stay on the greenbelt,
  // a road ride 40% to stay on paved, quieter roads
  const directSlack = activity === 'run' ? 0.45 : isRoadCycling ? 0.4 : P2P_DIRECT_SLACK;
  const tol = targetDistanceKm ? distanceToleranceFraction(targetDistanceKm) : directSlack;
  if (targetDistanceKm && targetDistanceKm < directKm * (1 - tol)) {
    throw new PointToPointTooShortError(directKm);
  }
  const goalKm = targetDistanceKm ?? directKm;
  const routeFactor = Math.max(1, directKm / Math.max(0.05, straightKm));

  // 2. Along the best greenway / bike path / trail between the points
  if (isTrail || activity === 'run' || isRoadCycling) {
    const maxSum = stretch ? goalKm / routeFactor : straightKm * (1 + directSlack);
    const wps = buildPointToPointCorridorWaypoints(start, end, corridors, activity, maxSum, variantIndex);
    if (wps && budget.used < budget.maxCalls) {
      budget.onStatus?.(isTrail ? 'Routing along trails…' : 'Routing along greenways…');
      add(await route(wps), wps);
    }
  }

  // 2b. Hike: the way along the trail network itself (no street routing), when there is one
  if (activity === 'hike' && !stretch) {
    const path = trailNetworkPointToPoint(s, e, corridors, activity);
    if (path && calculateTotalDistanceKm(path) <= directKm * 1.6) {
      const ctx = getAreaContextFor(path);
      raws.push({
        coords: path,
        res: {
          coordinates: path,
          distanceKm: calculateTotalDistanceKm(path),
          safeCrossings: ctx ? detectCrossingsGeometric(ctx, path) : [],
          crossingsVerified: !!ctx,
          hasProhibitedRamps: false,
          hasAirportProximity: false,
          hasHighSpeedRoad: false,
          hasUnpavedTrail: false,
          routeNodeIds: [],
        },
        wps: [s, e],
      });
    }
  }

  // 3. Regenerate (direct mode): a slightly different way, alternating sides
  if (!stretch && variantIndex > 0 && budget.used < budget.maxCalls) {
    const side: 1 | -1 = variantIndex % 2 === 1 ? 1 : -1;
    const off = Math.min(0.35, 0.12 * Math.ceil(variantIndex / 2)) * straightKm;
    const d = perpendicularDetourPoint(start, end, off, side);
    add(await route([s, d, e]), [s, d, e]);
  }

  // 4. Stretch to the target: a detour off the start→end line, sized and then fixed up
  if (stretch) {
    const wantSum = goalKm / routeFactor; // straight-line length start→D→end should be about this
    const h0 = Math.sqrt(Math.max(0, (wantSum / 2) ** 2 - (straightKm / 2) ** 2));
    const sides: (1 | -1)[] = variantIndex % 2 === 0 ? [1, -1] : [-1, 1];
    const greenWps = raws.length > 1 ? raws[1].wps : null; // detour off the greenway route when there is one
    for (const side of sides) {
      let h = Math.max(0.2, h0);
      for (let iter = 0; iter < 4; iter++) {
        if (budget.used >= budget.maxCalls) break;
        budget.onStatus?.(iter === 0 ? 'Stretching the route to your distance…' : 'Fine-tuning the distance…');
        const d = perpendicularDetourPoint(start, end, h, side);
        const wps: [number, number][] = greenWps
          ? (() => {
              // insert D among the greenway points by its position along start → end
              const inner = greenWps.slice(1, -1);
              const tOf = (p: [number, number]) =>
                calculateDistanceMeters(s, p) / (calculateDistanceMeters(s, p) + calculateDistanceMeters(p, e));
              const all = [...inner, d].sort((a, b) => tOf(a) - tOf(b));
              return [s, ...all, e];
            })()
          : [s, d, e];
        const r = add(await route(wps), wps);
        if (!r) break;
        const km = kmOf(r);
        if (Math.abs(km - goalKm) / goalKm <= tol) break;
        // routed extra ≈ proportional to the detour offset
        const gotExtra = Math.max(0.05, km - directKm);
        const wantExtra = goalKm - directKm;
        h = Math.max(0.1, Math.min(h * 3, h * (wantExtra / gotExtra)));
      }
      const best = raws.reduce((b, r) => (Math.abs(kmOf(r) - goalKm) < Math.abs(kmOf(b) - goalKm) ? r : b), raws[0]);
      if (Math.abs(kmOf(best) - goalKm) / goalKm <= tol) break;
    }
  }

  // Road bike: every way found so far rides dirt (paths without a paved tag are common on
  // greenbelt connectors) → detour points off the line, both sides, until one is clean
  if (isRoadCycling && raws.length > 0 && raws.every((r) => r.res.hasUnpavedTrail || r.res.suspectUnpaved)) {
    budget.onStatus?.('Avoiding unpaved sections…');
    for (const [f, side] of [
      [0.15, 1],
      [0.15, -1],
      [0.3, 1],
      [0.3, -1],
    ] as [number, 1 | -1][]) {
      if (budget.used >= budget.maxCalls || budgetSpent(budget)) break;
      const d = perpendicularDetourPoint(start, end, Math.max(0.3, f * straightKm), side);
      const r = add(await route([s, d, e]), [s, d, e]);
      if (r && !r.res.hasUnpavedTrail && !r.res.suspectUnpaved) break;
    }
  }

  const build = (r: Raw) =>
    buildRouteCandidate(r.coords, r.res, activity, goalKm, [], trailSegments, r.wps, greenSegments);
  let candidates = raws.map(build);

  // 5. Run: move unprotected street crossings (not the greenway's own) to nearby signals
  if (activity === 'run' && budget.used < budget.maxCalls) {
    const best = pickBestRouteCandidate(candidates, activity, goalKm, tol);
    const offGreen = best
      ? best.safeCrossings
          .filter(isUnprotectedCrossing)
          .filter((x) => !greenSegments || !isPointOnSegments([x.lat, x.lng], greenSegments, 25))
      : [];
    if (best && best.waypoints && offGreen.length > 0) {
      const vias = pickProtectedCrossingVias(best.coords, offGreen, safeCrossingNodes);
      if (vias.length > 0) {
        budget.onStatus?.('Re-routing through signalized crossings…');
        const wps = insertViasIntoWaypoints(best.waypoints, best.coords, vias);
        const r = add(await route(wps), wps);
        if (r) candidates.push(build(r));
      }
    }
  }

  // Regenerate: never hand back the route already on screen when another one works
  const recentP2P = [...(previous && previous.length > 1 ? [previous] : []), ...recentRoutes];
  if (recentP2P.length > 0) {
    const fresh = candidates.filter((c) => !recentP2P.some((r) => isRepeatRoute(c.coords, r)));
    if (fresh.length > 0) candidates = fresh;
  }

  const winner = pickBestRouteCandidate(candidates, activity, goalKm, tol);
  if (!winner) throw new Error('No route could be found between these two points.');

  const technicalWarnings = collectTechnicalWarnings(winner.coords, corridors, activity);
  return {
    coordinates: winner.coords,
    safeCrossings: winner.safeCrossings,
    safeCrossingNodes,
    routeNodeIds: winner.routeNodeIds,
    technicalWarnings: technicalWarnings.length > 0 ? technicalWarnings : undefined,
    gravelFallbackUsed:
      (activity === 'mountain_bike' &&
        corridors.some((c) => c.type === 'gravel_path') &&
        !corridors.some((c) => c.type === 'mtb_trail')) ||
      undefined,
    safetyFallbackUsed: !winner.safe || undefined,
    terrainFocus: winner.audit?.terrainFocus,
    surfaceType: winner.audit?.surfaceType,
    directKm,
    offTarget: stretch ? Math.abs(calculateTotalDistanceKm(winner.coords) - goalKm) / goalKm : 0,
  };
}

/**
 * Calculate workout statistics based on activity and distance
 */
export function calculateWorkoutStats(
  distanceKm: number,
  elevationGainM: number,
  activity: ActivityType,
  /** User's own pace (seconds per km). When set, duration = distance × pace (no hill adjustment). */
  userPaceSecPerKm?: number
): { durationMinutes: number; calories: number } {
  let speedKmh = 10;
  let met = 9.8;

  switch (activity) {
    case 'run':
      speedKmh = 10.2;
      met = 9.8;
      break;
    case 'road_bike':
      speedKmh = 23.5;
      met = 8.0;
      break;
    case 'mountain_bike':
      speedKmh = 14.5;
      met = 8.5;
      break;
    case 'bike':
      speedKmh = 21.5;
      met = 7.5;
      break;
    case 'hike':
      speedKmh = 4.2;
      met = 6.0;
      break;
  }

  const hasUserPace =
    typeof userPaceSecPerKm === 'number' && Number.isFinite(userPaceSecPerKm) && userPaceSecPerKm > 0;
  const baseHours = hasUserPace ? (distanceKm * userPaceSecPerKm!) / 3600 : distanceKm / speedKmh;
  const hillMinutes = hasUserPace ? 0 : elevationGainM / 15;
  const totalMinutes = Math.round(baseHours * 60 + hillMinutes);
  const calories = Math.round(met * 70 * (totalMinutes / 60));

  return {
    durationMinutes: Math.max(5, totalMinutes),
    calories,
  };
}

/**
 * Master Route Generator Function (C-1..C-15)
 */
export async function generateFullRoute(params: {
  startLocation: LatLng;
  startingAddress: string;
  activity: ActivityType;
  routeType: RouteType;
  targetDistanceKm: number;
  gpsArtText?: string;
  routeName?: string;
  unit?: DistanceUnit;
  variantIndex?: number;
  onStatus?: (message: string) => void;
  /** Internal: how many times a road-bike route was regenerated after the final tag check. */
  retryCount?: number;
  /** Time & Pace mode: the user's pace in seconds per km (used for Est. Duration). */
  userPaceSecPerKm?: number;
  /** Point to Point: the finish (targetDistanceKm 0 = direct route, no stretching). */
  endLocation?: LatLng;
  endingAddress?: string;
}): Promise<GeneratedRoute> {
  const {
    startLocation,
    startingAddress,
    activity,
    routeType,
    targetDistanceKm,
    gpsArtText,
    routeName,
    unit = 'km',
    onStatus,
  } = params;

  const isP2P = routeType === 'point_to_point';
  const endLocation = params.endLocation;
  const inMiles = unit !== 'km';
  const fmtDist = (km: number) => `${(inMiles ? km / 1.60934 : km).toFixed(1)} ${inMiles ? 'mi' : 'km'}`;
  let straightKm = 0;
  if (isP2P) {
    if (!endLocation) throw new Error('Pick an end point for your Point to Point route.');
    straightKm = calculateDistanceMeters([startLocation.lat, startLocation.lng], [endLocation.lat, endLocation.lng]) / 1000;
    if (straightKm < 0.15) {
      throw new Error('Start and end are the same spot. Pick an end point farther away, or use Loop / Out & Back.');
    }
    if (straightKm > POINT_TO_POINT_MAX_STRAIGHT_KM) {
      throw new Error(
        `Start and end are ${fmtDist(straightKm)} apart in a straight line. Point to Point works up to ${fmtDist(
          POINT_TO_POINT_MAX_STRAIGHT_KM
        )}; pick closer points.`
      );
    }
  }
  const p2pTargetKm = isP2P && targetDistanceKm > 0 ? targetDistanceKm : null;

  const variantKey = `${activity}_${routeType}_${startLocation.lat.toFixed(4)}_${startLocation.lng.toFixed(4)}_${
    endLocation ? `${endLocation.lat.toFixed(4)}_${endLocation.lng.toFixed(4)}_` : ''
  }${targetDistanceKm.toFixed(2)}_${(gpsArtText || '').trim().toUpperCase()}`;
  const variantIndex =
    typeof params.variantIndex === 'number'
      ? params.variantIndex
      : generationVariantMap.get(variantKey) ?? (IN_TESTS ? 0 : Math.floor(Math.random() * 1000));
  generationVariantMap.set(variantKey, variantIndex + 1);

  const budget = createRoutingBudget(20, onStatus);

  // Road bike: download the unpaved paths around the start once (Postpass), so every candidate
  // and the final route can be checked for dirt even when Overpass is down.
  const isRoadBikeGen = activity === 'road_bike' || activity === 'bike';
  // ≤ 12 km: bigger areas made Postpass queries slow enough to time out (the part of a longer
  // ride outside this area is simply not checked)
  // Point to Point: centred between the two points, covering both
  const contextCenter: LatLng =
    isP2P && endLocation
      ? { lat: (startLocation.lat + endLocation.lat) / 2, lng: (startLocation.lng + endLocation.lng) / 2 }
      : startLocation;
  const contextRadiusKm = isP2P
    ? Math.min(12, straightKm / 2 + 1.5 + (p2pTargetKm ? Math.max(0, p2pTargetKm - straightKm) * 0.35 : 0))
    : Math.min(12, targetDistanceKm * 0.55 + 1);
  // Street context (crossings, busy roads, parking lots) for EVERY activity and route type, plus
  // the unpaved-path index for road bike. Both from Postpass, in parallel; either may fail.
  onStatus?.(isRoadBikeGen ? 'Checking road surfaces & busy streets…' : 'Checking crossings & busy streets…');
  await Promise.all([
    isRoadBikeGen ? ensureUnpavedIndex(contextCenter, contextRadiusKm) : Promise.resolve(null),
    ensureAreaContext(contextCenter, contextRadiusKm),
  ]);

  let rawCoordinates: [number, number][] = [];
  let confidenceScore: number | undefined;
  let safeCrossings: SafeCrossing[] = [];
  let safeCrossingNodes: SafeCrossingNode[] = [];
  let winnerNodeIds: number[] = [];
  let technicalWarnings: TechnicalSegmentWarning[] | undefined;
  let gravelFallbackUsed: boolean | undefined;
  let safetyFallbackUsed: boolean | undefined;
  let computedTerrainFocus: string | undefined;
  let computedSurfaceType: string | undefined;
  let effectiveStartLocation: LatLng = startLocation;

  if (isP2P && endLocation) {
    const previous = lastRouteByKey.get(variantKey);
    let r: Awaited<ReturnType<typeof generatePointToPointRoute>>;
    try {
      r = await generatePointToPointRoute(startLocation, endLocation, p2pTargetKm, activity, budget, variantIndex, previous, recentRoutesByKey.get(variantKey) ?? []);
    } catch (err) {
      if (err instanceof PointToPointTooShortError) {
        throw new Error(
          `The shortest way between these points is ${fmtDist(err.directKm)}, longer than the ${fmtDist(
            targetDistanceKm
          )} you set. Raise the distance or clear it to get the direct route.`
        );
      }
      throw err;
    }
    if (p2pTargetKm && r.offTarget > Math.max(2 * distanceToleranceFraction(p2pTargetKm), 0.1)) {
      throw new Error(
        `Couldn't stretch the route between these points to ${fmtDist(p2pTargetKm)} — the closest was ${fmtDist(
          calculateTotalDistanceKm(r.coordinates)
        )}. Try a different distance, or clear it for the direct route.`
      );
    }
    generationVariantMap.set(variantKey, variantIndex + 1);
    rememberRoute(variantKey, r.coordinates);
    rawCoordinates = r.coordinates;
    safeCrossings = r.safeCrossings;
    safeCrossingNodes = r.safeCrossingNodes;
    winnerNodeIds = r.routeNodeIds;
    technicalWarnings = r.technicalWarnings;
    gravelFallbackUsed = r.gravelFallbackUsed;
    safetyFallbackUsed = r.safetyFallbackUsed;
    computedTerrainFocus = r.terrainFocus;
    computedSurfaceType = r.surfaceType;
  } else if (routeType === 'gps_art') {
    const airportZones: AirportZone[] = [];
    safeCrossingNodes = getAreaContextNear(startLocation)?.signals ?? [];

    const runArt = (v: number, b: RoutingBudget) =>
      runGridGpsArt({
        start: startLocation,
        text: gpsArtText || 'RUN',
        targetDistanceKm,
        activity,
        budget: b,
        variantIndex: v,
        isInAirportBoundary: (pt) => isPointNearAirportZone(pt, airportZones),
        routeWaypointsFn: (waypoints) =>
          snapWaypointsToRealRoads(waypoints, activity, {
            allowUTurns: true,
            preferRoadLayout: isBikeActivity(activity),
            safeCrossingNodes,
            airportZones,
            budget: b,
            skipOverpassAudit: activity !== 'road_bike' && activity !== 'bike',
          }),
      });
    let artResult = await runArt(variantIndex, budget);
    // Same art route as last time? Try the next placement once so "Generate" shows something new
    const previousArt = lastRouteByKey.get(variantKey);
    if (previousArt && isSameRoute(artResult.coordinates, previousArt)) {
      onStatus?.('Finding a different placement…');
      try {
        const alt = await runArt(variantIndex + 1, createRoutingBudget(20, onStatus));
        if (alt.coordinates.length >= 2 && !isSameRoute(alt.coordinates, previousArt)) {
          artResult = alt;
          generationVariantMap.set(variantKey, variantIndex + 2);
        }
      } catch {
        // keep the first result
      }
    }
    rememberRoute(variantKey, artResult.coordinates);

    rawCoordinates = artResult.coordinates;
    confidenceScore = artResult.confidenceScore;
    safeCrossings = artResult.safeCrossings;
    winnerNodeIds = artResult.routeNodeIds ?? [];
    safetyFallbackUsed = artResult.safetyFallbackUsed || undefined;
    computedTerrainFocus = artResult.terrainFocus;
    computedSurfaceType = artResult.surfaceType;
    effectiveStartLocation = artResult.adjustedStart;
  } else {
    // Try this click's variant; if it misses the distance badly (or finds nothing), try up to two
    // more variants before giving up, and keep the closest. (Regenerate used to show "Couldn't
    // build…" when only that one variant came out short.)
    // Point to Point legs first (start → turnaround, or start → A → B → start); the older
    // single-request planner only runs when that misses the distance, and the closer one wins.
    const runClassic = (v: number, b: RoutingBudget) =>
      routeType === 'loop'
        ? generateRoadLoopRoute(startLocation, targetDistanceKm, activity, b, v)
        : generateRoadOutAndBackRoute(startLocation, targetDistanceKm, activity, b, v);
    const offOf = (r: { coordinates: [number, number][] }) =>
      Math.abs(calculateTotalDistanceKm(r.coordinates) - targetDistanceKm) / targetDistanceKm;
    const acceptableOff = Math.max(2 * distanceToleranceFraction(targetDistanceKm), 0.1);
    // Time limits (update 21): the free router allows ~1 request/s, and stacking the leg-by-leg
    // planner, the classic one and retries could take minutes.
    const genStart = Date.now();
    const hardDeadline = genStart + GENERATION_TIME_LIMIT_MS;
    const isTrailGen = activity === 'hike' || activity === 'mountain_bike';
    const runVariant = async (v: number, b: RoutingBudget) => {
      // Hike / MTB: on the trail network itself first; a trail route that lands on the
      // distance beats any street-routed one
      if (isTrailGen) {
        try {
          const t = await generateTrailNetworkRoute(
            startLocation,
            targetDistanceKm,
            routeType as 'loop' | 'out_and_back',
            activity,
            b,
            v,
            recentRoutesByKey.get(variantKey) ?? []
          );
          if (t && (t.goodEnough || offOf(t) <= acceptableOff)) return t;
        } catch (err) {
          console.warn('[Wayline] Trail-network planning failed; using the street planners.', err);
        }
      }
      // Run / Road Bike: planned on the downloaded street network first (update 25)
      if (activity === 'run' || isRoadBikeGen) {
        try {
          const n = await generateStreetNetworkRoute(
            startLocation,
            targetDistanceKm,
            routeType as 'loop' | 'out_and_back',
            activity,
            b,
            v,
            recentRoutesByKey.get(variantKey) ?? []
          );
          if (n && (n.goodEnough || offOf(n) <= acceptableOff)) return n;
        } catch (err) {
          console.warn('[Wayline] Street-network planning failed; using the older planners.', err);
        }
      }
      let composed: Awaited<ReturnType<typeof generateComposedRoute>> = null;
      try {
        composed = await generateComposedRoute(
          startLocation,
          targetDistanceKm,
          routeType as 'loop' | 'out_and_back',
          activity,
          createRoutingBudget(24, onStatus, Math.min(hardDeadline, Date.now() + COMPOSED_TIME_LIMIT_MS)),
          v,
          recentRoutesByKey.get(variantKey) ?? []
        );
      } catch (err) {
        console.warn('[Wayline] Leg-by-leg planning failed; using the classic planner.', err);
      }
      if (composed && composed.goodEnough && composed.coordinates.length >= 2) return composed;
      if (composed && composed.coordinates.length >= 2 && Date.now() > hardDeadline - 8000) return composed; // no time for more
      try {
        b.deadline = hardDeadline;
        const classic = await runClassic(v, b);
        // The classic route wins unless it misses the distance and the leg-by-leg one is closer
        return composed && offOf(classic) > acceptableOff && offOf(composed) < offOf(classic) ? composed : classic;
      } catch (err) {
        if (composed && composed.coordinates.length >= 2) return composed;
        throw err;
      }
    };
    let picked: Awaited<ReturnType<typeof runVariant>> | null = null;
    let pickedOff = Infinity;
    let lastError: unknown = null;
    let attemptsUsed = 0;
    const recent = recentRoutesByKey.get(variantKey) ?? [];
    let pickedRepeats = false;
    let pickedRank = Infinity;
    for (let attempt = 0; attempt < 3; attempt++) {
      // a retry (repeat route / missed distance) only when there's time left for it
      if (attempt > 0 && picked && Date.now() > genStart + RETRY_CUTOFF_MS && pickedRank < 3) break;
      if (attempt > 0 && Date.now() > hardDeadline - 5000) break; // never past the time limit
      attemptsUsed = attempt + 1;
      if (attempt > 0) onStatus?.(pickedRepeats ? 'Finding a different route…' : 'Trying another direction for the right distance…');
      try {
        const r = await runVariant(variantIndex + attempt, attempt === 0 ? budget : createRoutingBudget(20, onStatus));
        const off = Math.abs(calculateTotalDistanceKm(r.coordinates) - targetDistanceKm) / targetDistanceKm;
        // Ranking (update 23): unusable (wrong distance, or dirt on a road bike) < repeat < new.
        // A repeat of a recent route still beats an error.
        const repeats = recent.some((prev) => isRepeatRoute(r.coordinates, prev));
        const idx = isRoadBikeGen ? getUnpavedIndexFor(r.coordinates) : null;
        const dirtM = idx ? findUnpavedAlongRoute(idx, r.coordinates).totalM : 0;
        const dirt = dirtM > 0;
        const tooMuchDirt = dirtM > roadBikeDirtAllowanceM(calculateTotalDistanceKm(r.coordinates));
        const rank = off + (repeats ? 1 : 0) + (off > acceptableOff ? 3 : 0) + (dirt ? 0.6 : 0) + (tooMuchDirt ? 5 : 0);
        console.info('[Wayline] variant', variantIndex + attempt, '→', calculateTotalDistanceKm(r.coordinates).toFixed(2), 'km', { off: +off.toFixed(3), repeats, dirt });
        if (!picked || rank < pickedRank) {
          picked = r;
          pickedOff = off;
          pickedRepeats = repeats;
          pickedRank = rank;
        }
        if (off <= acceptableOff && !repeats && !dirt) break;
      } catch (err) {
        lastError = err;
      }
    }
    if (!picked) throw lastError ?? new Error('No valid real-road route could be generated at this location.');
    // Next click continues after the variants already used, so it still shows a new route
    generationVariantMap.set(variantKey, variantIndex + attemptsUsed);
    rememberRoute(variantKey, picked.coordinates);
    rawCoordinates = picked.coordinates;
    safeCrossings = picked.safeCrossings;
    safeCrossingNodes = picked.safeCrossingNodes;
    winnerNodeIds = picked.routeNodeIds;
    technicalWarnings = picked.technicalWarnings;
    gravelFallbackUsed = picked.gravelFallbackUsed;
    safetyFallbackUsed = picked.safetyFallbackUsed;
    computedTerrainFocus = picked.terrainFocus;
    computedSurfaceType = picked.surfaceType;
  }

  // Guard empty coordinates (C-3)
  if (!rawCoordinates || rawCoordinates.length < 2) {
    throw new Error(
      'No valid real-road route could be generated at this location. Try adjusting your pin or distance.'
    );
  }

  const isClosed =
    calculateDistanceMeters(rawCoordinates[0], rawCoordinates[rawCoordinates.length - 1]) <= 60;
  rawCoordinates = minimizeMicroTurns(rawCoordinates, isClosed);

  const actualDistanceKm = calculateTotalDistanceKm(rawCoordinates);

  // Distance (update 24): within the normal window → fine. Up to 25% off → show the route with a
  // note ("closest we found") instead of an error. Only beyond that (e.g. 13.1 mi asked, 5.2 mi
  // found) explain what happened instead.
  let distanceNote: string | undefined;
  if (routeType !== 'gps_art' && !isP2P) {
    const off = Math.abs(actualDistanceKm - targetDistanceKm) / targetDistanceKm;
    const inMi = unit !== 'km';
    const fmt = (km: number) => (inMi ? km / 1.60934 : km).toFixed(1);
    const u = inMi ? 'mi' : 'km';
    if (off > 0.25) {
      forgetLastRoute(variantKey);
      const kind = routeType === 'loop' ? 'loop' : 'out & back';
      const constraint = activity === 'hike' || activity === 'mountain_bike' ? ' on trails' : '';
      throw new Error(
        `Couldn't build a ${fmt(targetDistanceKm)} ${u} ${kind}${constraint} from this start point — the closest was ${fmt(
          actualDistanceKm
        )} ${u}. Try moving the pin, a different distance, or ${routeType === 'loop' ? 'Out & Back' : 'a Loop'}.`
      );
    }
    if (off > Math.max(distanceToleranceFraction(targetDistanceKm), 0.05)) {
      distanceNote = `Closest we found: ${fmt(actualDistanceKm)} ${u} (you asked for ${fmt(targetDistanceKm)} ${u}).`;
    }
  }

  // Run ONE post-selection road-tag & crossing audit in parallel with Open-Meteo elevation (C-4, C-5)
  onStatus?.('Auditing route & elevation…');
  const [eleData, finalAudit] = await Promise.all([
    fetchRealElevationProfile(rawCoordinates, unit),
    winnerNodeIds.length > 0
      ? auditRouteNodesViaOverpass(winnerNodeIds, activity, safeCrossingNodes, true)
      : Promise.resolve(null),
  ]);

  // Road bike prefers paved (update 24): measure any unpaved / unmarked stretch on the finished
  // route and label it on the map; never refuse the route for it.
  const finalIndex = isRoadBikeGen ? getUnpavedIndexFor(rawCoordinates) : null;
  const finalIndexMatch = finalIndex ? findUnpavedAlongRoute(finalIndex, rawCoordinates) : null;
  let unpavedKm: number | undefined;
  let unpavedNames: string[] | undefined;
  if (isRoadBikeGen && routeType !== 'gps_art' && finalIndexMatch?.found) {
    // more than a short connector of dirt: never shown for a road bike
    if (finalIndexMatch.totalM > roadBikeDirtAllowanceM(actualDistanceKm)) {
      forgetLastRoute(variantKey);
      console.warn('[Wayline] Road bike: refused a route with', Math.round(finalIndexMatch.totalM), 'm unpaved', finalIndexMatch.names);
      throw new Error((isP2P ? ROAD_BIKE_P2P_UNPAVED_MESSAGE : ROAD_BIKE_UNPAVED_MESSAGE));
    }
    unpavedKm = Math.round(finalIndexMatch.totalM / 10) / 100;
    unpavedNames = finalIndexMatch.names.slice(0, 3);
    console.info('[Wayline] Road bike: route includes', unpavedKm, 'km unpaved / unmarked', unpavedNames, finalIndexMatch.points.slice(0, 3));
  }

  // Road bike: say so when road surfaces couldn't be checked (map-data servers down)
  const surfaceUnverified =
    isRoadBikeGen &&
    !(finalIndex && unpavedIndexCoverage(rawCoordinates) >= 0.95) &&
    (!finalAudit || !!finalAudit.auditFailed || finalAudit.auditedWayCount === 0);

  // Overpass check failed: show the crossings found on the Postpass street data instead
  let crossingsChecked = !!finalAudit && !finalAudit.auditFailed && finalAudit.auditedWayCount > 0;
  if (!finalAudit || finalAudit.auditFailed) {
    const ctx = getAreaContextFor(rawCoordinates);
    if (ctx) {
      safeCrossings = detectCrossingsGeometric(ctx, rawCoordinates);
      crossingsChecked = true;
    }
  }

  if (finalAudit && finalAudit.auditedWayCount > 0) {
    safeCrossings = finalAudit.crossings;
    computedTerrainFocus = finalAudit.terrainFocus;
    computedSurfaceType = finalAudit.surfaceType;
    if (
      finalAudit.hasHighSpeedRoad ||
      (activity === 'road_bike' && finalAudit.hasUnpavedTrail)
    ) {
      safetyFallbackUsed = true;
    }
  }

  const workoutStats = calculateWorkoutStats(
    actualDistanceKm,
    eleData.gainM,
    activity,
    params.userPaceSecPerKm
  );

  const protectedCount = safeCrossings.filter((c) => !isUnprotectedCrossing(c)).length;
  const uncontrolledCount = safeCrossings.filter(isUnprotectedCrossing).length;

  const finalStats: RouteStats = {
    distanceKm: Number(actualDistanceKm.toFixed(2)),
    distanceMi: Number((actualDistanceKm * 0.621371).toFixed(2)),
    elevationGainM: eleData.gainM,
    elevationLossM: eleData.lossM,
    estimatedDurationMinutes: workoutStats.durationMinutes,
    estimatedCalories: workoutStats.calories,
    confidenceScore,
    turnCount: countSignificantTurns(rawCoordinates),
    highestPointM: eleData.highestM,
    lowestPointM: eleData.lowestM,
    safeCrossingCount: protectedCount,
    uncontrolledCrossingCount: uncontrolledCount,
  };

  const activityLabel =
    activity === 'road_bike'
      ? 'Road Bike'
      : activity === 'mountain_bike'
      ? 'Mountain Bike'
      : activity === 'run'
      ? 'Run'
      : activity === 'hike'
      ? 'Hike'
      : 'Bike';

  const defaultName =
    routeName?.trim() ||
    (routeType === 'gps_art'
      ? `GPS Art "${(gpsArtText || 'RUN').toUpperCase()}" (${finalStats.distanceKm} km)`
      : `${activityLabel} ${routeType === 'loop' ? 'Loop' : isP2P ? 'Point to Point' : 'Out & Back'} (${
          finalStats.distanceKm
        } km)`);

  return {
    id: `route_${Date.now()}_${Math.random().toString(36).substring(2, 8)}`,
    name: defaultName,
    activity,
    routeType,
    gpsArtText: routeType === 'gps_art' ? gpsArtText : undefined,
    coordinates: rawCoordinates,
    elevationProfile: eleData.profile,
    elevationAvailable: eleData.elevationSource === 'open-meteo',
    surfaceUnverified: surfaceUnverified || undefined,
    unpavedKm,
    unpavedNames: unpavedNames && unpavedNames.length > 0 ? unpavedNames : undefined,
    distanceNote,
    crossingsUnchecked: !crossingsChecked || undefined,
    stats: finalStats,
    safeCrossings,
    technicalWarnings,
    gravelFallbackUsed,
    safetyFallbackUsed,
    terrainFocus: computedTerrainFocus || 'OSM Road Network',
    surfaceType: computedSurfaceType || 'Paved Road Layout',
    createdAt: new Date().toISOString(),
    startingAddress:
      startingAddress ||
      `${effectiveStartLocation.lat.toFixed(4)}, ${effectiveStartLocation.lng.toFixed(4)}`,
    startLocation: effectiveStartLocation,
    endLocation: isP2P ? endLocation : undefined,
    endingAddress: isP2P
      ? params.endingAddress || (endLocation ? `${endLocation.lat.toFixed(4)}, ${endLocation.lng.toFixed(4)}` : undefined)
      : undefined,
  };
}
