import { ActivityType, SafeCrossing } from '../types/route';

export interface OsmWayInfo {
  id: number;
  tags: Record<string, string>;
  nodes: number[];
}

export interface SafeCrossingNode {
  lat: number;
  lng: number;
  type: 'traffic_signals' | 'stop' | 'marked_crossing';
  name?: string;
  roadName?: string;
}

export interface WayPolicyClassification {
  isMotorwayOrTrunk: boolean;
  isFastRoad: boolean;
  isUnpaved: boolean;
  isSidewalk: boolean;
  terrainBucket: 'greenway' | 'trail' | 'bike_lane' | 'quiet_street' | 'main_road' | 'other';
  surfaceLabel: string;
}

export interface RouteTagAuditResult {
  hasProhibitedRamps: boolean;
  hasHighSpeedRoad: boolean;
  hasUnpavedTrail: boolean;
  unpavedPoints?: [number, number][];
  crossings: SafeCrossing[];
  terrainFocus: string;
  surfaceType: string;
  auditedWayCount: number;
  /** Fraction (0–1) of audited length on unpaved paths/tracks/bridleways (MTB trail share). */
  trailShare?: number;
  /** Fraction (0–1) of audited length on non-road paths (path/track/bridleway/footway, not sidewalks). */
  pathShare?: number;
  /** True when the Overpass tag lookup failed, so the route could NOT be verified. */
  auditFailed?: boolean;
}

/** True for non-road ways a hiker or mountain biker would call a trail or path (never sidewalks). */
export function isOffRoadPathWay(tags: Record<string, string> = {}): boolean {
  const hwy = (tags.highway || '').toLowerCase();
  const footway = (tags.footway || '').toLowerCase();
  if (!/^(path|track|bridleway|footway)$/.test(hwy)) return false;
  if (/^(sidewalk|crossing|traffic_island|access_aisle)$/.test(footway)) return false;
  return true;
}

const EARTH_RADIUS_M = 6371000;

function distMeters(a: [number, number], b: [number, number]): number {
  const lat1 = (a[0] * Math.PI) / 180;
  const lat2 = (b[0] * Math.PI) / 180;
  const dLat = ((b[0] - a[0]) * Math.PI) / 180;
  const dLng = ((b[1] - a[1]) * Math.PI) / 180;
  const x =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLng / 2) * Math.sin(dLng / 2);
  return EARTH_RADIUS_M * (2 * Math.atan2(Math.sqrt(x), Math.sqrt(1 - x)));
}

/**
 * Parses OSM maxspeed tag to km/h equivalent and checks if it exceeds 30 mph (48 km/h).
 */
export function isMaxSpeedOver30Mph(maxspeedRaw?: string): boolean | null {
  if (!maxspeedRaw) return null;
  const s = maxspeedRaw.trim().toLowerCase();
  if (!s) return null;
  if (s === 'none' || s === 'signals' || s === 'variable') return true;

  const numMatch = s.match(/^(\d+(?:\.\d+)?)/);
  if (!numMatch) return null;
  const val = parseFloat(numMatch[1]);
  if (!Number.isFinite(val)) return null;

  if (s.includes('mph')) {
    return val > 30;
  }
  // Metric km/h or bare numeric OSM tag (standard OSM convention is km/h)
  return val > 48;
}

/** Posted speed in mph (null when untagged / unknown). Bare numbers are km/h (OSM default). */
export function maxSpeedMph(maxspeedRaw?: string): number | null {
  if (!maxspeedRaw) return null;
  const s = maxspeedRaw.trim().toLowerCase();
  const m = s.match(/^(\d+(?:\.\d+)?)/);
  if (!m) return s === 'none' ? 99 : null;
  const v = parseFloat(m[1]);
  if (!Number.isFinite(v)) return null;
  return s.includes('mph') ? v : v / 1.60934;
}

/**
 * True only for a real, cycling traffic light (stop-and-go for the road being crossed).
 * School-zone / warning flashers, emergency signals (fire stations), ramp meters, lane-control
 * and level-crossing signals do NOT stop traffic for pedestrians, so they are not protection.
 */
export function isTrueTrafficSignal(tags: Record<string, string> | undefined): boolean {
  if (!tags) return false;
  const isSignal =
    tags.highway === 'traffic_signals' || tags.crossing === 'traffic_signals' || tags['crossing:signals'] === 'yes';
  if (!isSignal) return false;
  const kind = String(tags.traffic_signals || '').toLowerCase();
  if (/blinker|flash|emergency|ramp_meter|lane_control|level_crossing|school|beacon|warning|preemption/.test(kind)) {
    return false;
  }
  if (String(tags.flashing_lights || '').toLowerCase() === 'yes' && tags.crossing !== 'traffic_signals') return false;
  if (String(tags['traffic_signals:operation'] || tags.operational_status || '').match(/flash|off|disused/i)) return false;
  return true;
}

const UNPAVED_SURFACE_RE =
  /^(unpaved|dirt|dirt\/sand|gravel|fine_gravel|crushed_limestone|limestone|compacted|ground|earth|soil|clay|sand|mud|grass|turf|wood|woodchip|woodchips|bark|ash|cinders|pebblestone|cobblestone|rock|rocks)$/;

/**
 * A path / footway that is very likely a PAVED bike path even though nobody tagged its surface:
 * the US multi-use-path pattern (`highway=path` + `bicycle=designated`), or a named greenbelt /
 * greenway / bikeway — with nothing suggesting dirt (no unpaved surface, no MTB / hiking scale,
 * no track grade, no "trail / dirt / gravel" in the name). E.g. the Boise River Greenbelt.
 */
export function isLikelyPavedBikePath(tags: Record<string, string> = {}): boolean {
  const hwy = (tags.highway || '').toLowerCase();
  if (!/^(path|footway|cycleway)$/.test(hwy)) return false;
  const surface = (tags.surface || '').toLowerCase();
  if (surface && UNPAVED_SURFACE_RE.test(surface)) return false;
  if (tags['mtb:scale'] || tags['mtb:scale:uphill'] || tags.sac_scale || tags.tracktype) return false;
  const name = (tags.name || '').toLowerCase();
  if (/\b(trail|singletrack|dirt|gravel|ridge|gulch|canyon)\b/.test(name)) return false;
  if (/^(bad|very_bad|horrible|very_horrible|impassable)$/.test((tags.smoothness || '').toLowerCase())) return false;
  if (hwy === 'cycleway') return true;
  return (
    tags.bicycle === 'designated' ||
    /\b(greenbelt|greenway|bikeway|bike path|multi-use|multiuse|pathway|river walk|riverwalk)\b/.test(name)
  );
}

/**
 * Classifies an OSM way using its real tags (C-5), never guessing from street names.
 */
export function classifyOsmWayTags(tags: Record<string, string> = {}): WayPolicyClassification {
  const hwy = (tags.highway || '').toLowerCase();
  const surface = (tags.surface || '').toLowerCase();
  const tracktype = (tags.tracktype || '').toLowerCase();
  const footway = (tags.footway || '').toLowerCase();

  const isMotorwayOrTrunk = /^(motorway|motorway_link|trunk|trunk_link)$/.test(hwy);

  const speedOver30 = isMaxSpeedOver30Mph(tags.maxspeed);
  const isUnpostedMainRoad = /^(primary|primary_link|secondary|secondary_link)$/.test(hwy) && speedOver30 === null;
  const isFastRoad = isMotorwayOrTrunk || speedOver30 === true || isUnpostedMainRoad;

  const explicitPaved = /^(paved|asphalt|concrete|concrete:plates|concrete:lanes|paving_stones|sett|chipseal)$/.test(
    surface
  );
  const explicitUnpaved = /^(unpaved|dirt|dirt\/sand|gravel|fine_gravel|crushed_limestone|limestone|compacted|ground|earth|soil|clay|sand|mud|grass|turf|wood|woodchip|woodchips|bark|ash|cinders|pebblestone|cobblestone|rock)$/.test(
    surface
  );
  const smoothness = (tags.smoothness || '').toLowerCase();
  const isBadSmoothness = /^(bad|very_bad|horrible|very_horrible|impassable)$/.test(smoothness);
  const isOffroadTag =
    Boolean(tags['mtb:scale'] || tags['mtb:scale:uphill']) ||
    tags['4wd_only'] === 'yes' ||
    tags.informal === 'yes';

  const serviceTag = (tags.service || '').toLowerCase();
  const accessTag = (tags.motor_vehicle || tags.access || '').toLowerCase();
  const wayName = (tags.name || '').toLowerCase();
  const isUnpavedServiceRoad =
    hwy === 'service' &&
    !explicitPaved &&
    (/^(emergency_access|alley)$/.test(serviceTag) ||
      /^(private|agricultural|forestry|no)$/.test(accessTag) ||
      /\b(canal|ditch|levee|utility|maintenance|access|fire|trail|path|dirt|gravel|unpaved)\b/i.test(
        wayName
      ));
  const isUnpavedNamedCycleway =
    hwy === 'cycleway' &&
    !explicitPaved &&
    /\b(canal|ditch|levee|towpath|trail|dirt|gravel|unpaved)\b/i.test(wayName);

  const isUnpaved =
    explicitUnpaved ||
    isBadSmoothness ||
    isOffroadTag ||
    isUnpavedServiceRoad ||
    isUnpavedNamedCycleway ||
    (/^(track|bridleway|road|steps)$/.test(hwy) && !explicitPaved) ||
    (hwy === 'path' && !explicitPaved && !isLikelyPavedBikePath(tags)) ||
    (hwy === 'footway' && !explicitPaved && !isLikelyPavedBikePath(tags)) ||
    /^grade[2-5]$/.test(tracktype) ||
    (tracktype === 'grade1' && !explicitPaved);

  const isSidewalk =
    footway === 'sidewalk' ||
    footway === 'crossing' ||
    footway === 'traffic_island' ||
    footway === 'access_aisle';

  let terrainBucket: WayPolicyClassification['terrainBucket'] = 'other';
  if (
    hwy === 'cycleway' ||
    (hwy === 'path' && explicitPaved) ||
    (tags.name && /greenbelt|greenway|riverwalk|esplanade|bike path/i.test(tags.name))
  ) {
    terrainBucket = 'greenway';
  } else if (/^(path|track|bridleway|footway)$/.test(hwy) && !isSidewalk) {
    terrainBucket = isUnpaved ? 'trail' : 'greenway';
  } else if (tags.cycleway && tags.cycleway !== 'no') {
    terrainBucket = 'bike_lane';
  } else if (/^(residential|living_street|unclassified|tertiary|tertiary_link|service)$/.test(hwy)) {
    terrainBucket = 'quiet_street';
  } else if (/^(primary|primary_link|secondary|secondary_link)$/.test(hwy)) {
    terrainBucket = 'main_road';
  }

  let surfaceLabel = 'paved road';
  if (surface) {
    surfaceLabel = surface.replace(/_/g, ' ');
  } else if (isUnpaved) {
    surfaceLabel = 'unpaved trail';
  } else if (hwy === 'cycleway' || terrainBucket === 'greenway') {
    surfaceLabel = 'paved path';
  }

  return {
    isMotorwayOrTrunk,
    isFastRoad,
    isUnpaved,
    isSidewalk,
    terrainBucket,
    surfaceLabel,
  };
}

/**
 * Checks whether an individual OSM way is allowed for the activity as a travel corridor.
 */
export function isWayAllowedForActivity(
  tags: Record<string, string> = {},
  activity: ActivityType
): boolean {
  const cls = classifyOsmWayTags(tags);
  if (cls.isMotorwayOrTrunk || cls.isFastRoad) return false;
  if ((activity === 'road_bike' || activity === 'bike') && cls.isUnpaved) return false;
  // Sidewalks are never a corridor target: they made hikes follow roads (R6) and runs zig-zag (R1).
  if (cls.isSidewalk) return false;
  return true;
}

/**
 * Roads a runner should only cross at a signal or all-way stop: trunk/primary/secondary/tertiary,
 * or any street posted over 30 mph (48 km/h) or with 4+ lanes. Ordinary residential streets are
 * not included (almost none of them have signals or stop signs at every corner).
 */
export function isBusyRoadForCrossing(tags: Record<string, string> = {}): boolean {
  const hwy = (tags.highway || '').toLowerCase();
  // Highway on/off ramps count too: crossing one on foot is never safe without a signal
  if (/^(motorway_link|trunk|trunk_link|primary|primary_link|secondary|secondary_link|tertiary|tertiary_link)$/.test(hwy)) {
    return true;
  }
  if (!/^(residential|unclassified|road)$/.test(hwy)) return false;
  const mph = maxSpeedMph(tags.maxspeed);
  if (mph !== null && mph >= 30) return true; // 30 mph+ streets
  const lanes = parseInt(tags.lanes || '', 10);
  return Number.isFinite(lanes) && lanes >= 3; // 3+ lanes (e.g. 2 + turn lane)
}

/**
 * Roads a runner should not run ALONG at all (even on a sidewalk): highways and their ramps,
 * trunk / primary arterials, and any road with 4+ lanes.
 */
export function isMajorRoadForRunning(tags: Record<string, string> = {}): boolean {
  const hwy = (tags.highway || '').toLowerCase();
  if (/^(motorway|motorway_link|trunk|trunk_link|primary|primary_link)$/.test(hwy)) return true;
  const lanes = parseInt(tags.lanes || '', 10);
  return Number.isFinite(lanes) && lanes >= 4;
}

/** Freeways, expressways and their on/off ramps: never a running route, not even on a shoulder. */
export function isHighwayClassRoad(tags: Record<string, string> = {}): boolean {
  return /^(motorway|motorway_link|trunk|trunk_link)$/.test((tags.highway || '').toLowerCase());
}

/** Signal / all-way-stop type from a node's own OSM tags, or null when it isn't protected. */
export function protectedCrossingTypeFromTags(
  tags: Record<string, string> | undefined
): 'traffic_signals' | 'stop' | null {
  if (!tags) return null;
  if (isTrueTrafficSignal(tags)) {
    return 'traffic_signals';
  }
  if (tags.highway === 'stop' && (tags.stop === 'all' || tags.direction === 'all' || tags.all_way === 'yes')) {
    return 'stop';
  }
  return null;
}

/**
 * Audits a routed path's actual OSM node-to-way mapping (from OSRM `annotations=nodes` + Overpass `way(bn)`).
 * Distinguishes perpendicular crossings of fast roads (allowed, flagged protected vs uncontrolled)
 * from traveling along fast roads, motorways, or unpaved trails.
 */
export function evaluateRouteWayTags(
  routeNodeIds: number[],
  waysById: Map<number, OsmWayInfo>,
  waysByNodeId: Map<number, OsmWayInfo[]>,
  nodeCoordsById: Map<number, [number, number]>,
  activity: ActivityType,
  safeCrossingNodes: SafeCrossingNode[],
  /** Tags of route nodes (signals / stop signs sit on the intersection or crossing node). */
  nodeTagsById?: Map<number, Record<string, string>>
): RouteTagAuditResult {
  if (routeNodeIds.length < 2 || waysByNodeId.size === 0) {
    return {
      hasProhibitedRamps: false,
      hasHighSpeedRoad: false,
      hasUnpavedTrail: false,
      crossings: [],
      terrainFocus: 'OSM Road Network',
      surfaceType: 'Tag audit pending',
      auditedWayCount: 0,
    };
  }

  let hasProhibitedRamps = false;
  let hasHighSpeedRoad = false;
  let hasUnpavedTrail = false;
  const unpavedPoints: [number, number][] = [];
  const crossings: SafeCrossing[] = [];

  const terrainMeters = new Map<string, number>();
  const surfaceMeters = new Map<string, number>();
  const seenWays = new Set<number>();
  let classifiedLengthM = 0;
  let trailLengthM = 0;
  let pathLengthM = 0;

  interface SegmentInfo {
    fromId: number;
    toId: number;
    lengthM: number;
    midCoord: [number, number] | null;
    sharedWay: OsmWayInfo | null;
    classification: WayPolicyClassification | null;
  }

  const segments: SegmentInfo[] = [];

  for (let i = 0; i < routeNodeIds.length - 1; i++) {
    const a = routeNodeIds[i];
    const b = routeNodeIds[i + 1];
    if (a === b) continue;

    const coordA = nodeCoordsById.get(a);
    const coordB = nodeCoordsById.get(b);
    const lengthM = coordA && coordB ? distMeters(coordA, coordB) : 15;
    const midCoord: [number, number] | null =
      coordA && coordB ? [(coordA[0] + coordB[0]) / 2, (coordA[1] + coordB[1]) / 2] : coordA || coordB || null;

    const waysA = waysByNodeId.get(a) || [];
    const waysB = waysByNodeId.get(b) || [];
    const waysBSet = new Set(waysB.map((w) => w.id));
    const shared = waysA.filter((w) => waysBSet.has(w.id));

    // Prefer the most permissive/specific non-motorway shared way if multiple exist,
    // otherwise check the first shared way.
    let chosen: OsmWayInfo | null = null;
    if (shared.length > 0) {
      chosen =
        shared.find((w) => !classifyOsmWayTags(w.tags).isFastRoad) || shared[0];
    } else {
      const combined = [...waysA, ...waysB];
      chosen =
        combined.find((w) => !classifyOsmWayTags(w.tags).isFastRoad) ||
        combined[0] ||
        null;
    }

    const cls = chosen ? classifyOsmWayTags(chosen.tags) : null;
    if (chosen) seenWays.add(chosen.id);

    segments.push({
      fromId: a,
      toId: b,
      lengthM,
      midCoord,
      sharedWay: chosen,
      classification: cls,
    });
  }

  // Group contiguous fast-road segments to separate perpendicular crossings (<= 40m) from riding along fast roads
  let idx = 0;
  while (idx < segments.length) {
    const seg = segments[idx];
    const cls = seg.classification;

    if (cls?.isMotorwayOrTrunk) {
      hasProhibitedRamps = true;
    }

    if ((activity === 'road_bike' || activity === 'bike') && cls?.isUnpaved) {
      hasUnpavedTrail = true;
      if (
        seg.midCoord &&
        !unpavedPoints.some((p) => distMeters(p, seg.midCoord!) < 120)
      ) {
        unpavedPoints.push(seg.midCoord);
      }
    }

    if (cls) {
      const bucketLabel =
        cls.terrainBucket === 'greenway'
          ? 'greenways'
          : cls.terrainBucket === 'trail'
          ? 'trails'
          : cls.terrainBucket === 'bike_lane'
          ? 'bike lanes'
          : cls.terrainBucket === 'quiet_street'
          ? 'quiet streets'
          : cls.terrainBucket === 'main_road'
          ? 'main roads'
          : 'other';

      terrainMeters.set(bucketLabel, (terrainMeters.get(bucketLabel) || 0) + seg.lengthM);
      surfaceMeters.set(cls.surfaceLabel, (surfaceMeters.get(cls.surfaceLabel) || 0) + seg.lengthM);

      classifiedLengthM += seg.lengthM;
      const offRoad = seg.sharedWay ? isOffRoadPathWay(seg.sharedWay.tags) : false;
      if (offRoad) pathLengthM += seg.lengthM;
      if (offRoad && cls.isUnpaved) trailLengthM += seg.lengthM;
    }

    if (cls?.isFastRoad && !cls.isMotorwayOrTrunk) {
      let runEnd = idx;
      let runDistM = seg.lengthM;
      while (
        runEnd + 1 < segments.length &&
        segments[runEnd + 1].classification?.isFastRoad &&
        !segments[runEnd + 1].classification?.isMotorwayOrTrunk
      ) {
        runEnd++;
        runDistM += segments[runEnd].lengthM;
      }

      if (runDistM > 40 || runEnd - idx + 1 >= 3) {
        hasHighSpeedRoad = true;
      }
      // Short stretches across a fast road are crossings: classified below by the shared-node
      // check (which also knows whether the route actually reached the other side).

      idx = runEnd + 1;
    } else {
      idx++;
    }
  }

  // Also include protected crossings passed along safe streets when adjacent to any main/secondary way
  for (const seg of segments) {
    if (!seg.midCoord) continue;
    const nodeWays = [
      ...(waysByNodeId.get(seg.fromId) || []),
      ...(waysByNodeId.get(seg.toId) || []),
    ];
    const touchesMainRoad = nodeWays.some((w) => classifyOsmWayTags(w.tags).isFastRoad);
    if (!touchesMainRoad) continue;

    for (const sc of safeCrossingNodes) {
      if (distMeters(seg.midCoord, [sc.lat, sc.lng]) <= 35) {
        const exists = crossings.some((c) => distMeters([c.lat, c.lng], [sc.lat, sc.lng]) <= 35);
        if (!exists) {
          const mainWay = nodeWays.find((w) => classifyOsmWayTags(w.tags).isFastRoad);
          const roadName = mainWay?.tags?.name || mainWay?.tags?.ref || sc.roadName || 'Main Road';
          crossings.push({
            lat: sc.lat,
            lng: sc.lng,
            type: sc.type,
            name: sc.name || `${roadName} Protected Crossing`,
            roadName,
          });
        }
      }
    }
  }

  // At-grade crossings of busy roads. A route crosses a road at the ONE node it shares with it
  // (the intersection or crosswalk node), so the segment-based check above never saw ordinary
  // street-to-street crossings. Also catches short offset "jogs" (<= 60 m) across the road.
  const n = routeNodeIds.length;
  for (let i = 1; i < n - 1; i++) {
    const entryId = routeNodeIds[i];
    const prevId = routeNodeIds[i - 1];
    for (const w of waysByNodeId.get(entryId) || []) {
      if (!isBusyRoadForCrossing(w.tags)) continue;
      const wNodes = new Set(w.nodes);
      if (wNodes.has(prevId)) continue; // already on this road: not an entry point

      let j = i;
      let runM = 0;
      while (j + 1 < n && wNodes.has(routeNodeIds[j + 1])) {
        const a = nodeCoordsById.get(routeNodeIds[j]);
        const b = nodeCoordsById.get(routeNodeIds[j + 1]);
        runM += a && b ? distMeters(a, b) : 15;
        j++;
      }
      if (j >= n - 1 || runM > 60) continue; // route ends on, or travels along, the road

      const before = nodeCoordsById.get(prevId);
      const after = nodeCoordsById.get(routeNodeIds[j + 1]);
      const entry = nodeCoordsById.get(entryId);
      const exit = nodeCoordsById.get(routeNodeIds[j]);
      if (!entry) continue;
      let crossed = true;
      if (j > i) {
        // Entered and left the road at different nodes: crossed only if we ended on the other side
        if (!before || !after || !exit) continue;
        // Signed distance (m) of a point from the entry→exit line (local flat projection)
        const kx = 111320 * Math.cos((entry[0] * Math.PI) / 180);
        const ky = 111320;
        const ex = (exit[1] - entry[1]) * kx;
        const ey = (exit[0] - entry[0]) * ky;
        const len = Math.hypot(ex, ey) || 1;
        const side = (p: [number, number]) =>
          (ex * ((p[0] - entry[0]) * ky) - ey * ((p[1] - entry[1]) * kx)) / len;
        const sBefore = side(before);
        const sAfter = side(after);
        // Straight through (either end within 3 m of the line) counts as a crossing: safe default
        crossed = Math.abs(sBefore) < 3 || Math.abs(sAfter) < 3 || sBefore * sAfter < 0;
      }
      if (!crossed) continue;

      // Protected if a signal / all-way stop is on the crossing node(s) or within 30 m
      let protType: 'traffic_signals' | 'stop' | null = null;
      let protName: string | undefined;
      let protPt: [number, number] = entry;
      for (let k = i; k <= j && !protType; k++) {
        protType = protectedCrossingTypeFromTags(nodeTagsById?.get(routeNodeIds[k]));
        if (protType) protPt = nodeCoordsById.get(routeNodeIds[k]) || entry;
      }
      if (!protType) {
        let bestD = 30;
        for (const sc of safeCrossingNodes) {
          const d = Math.min(distMeters(entry, [sc.lat, sc.lng]), exit ? distMeters(exit, [sc.lat, sc.lng]) : Infinity);
          if (d <= bestD) {
            bestD = d;
            protType = sc.type === 'stop' ? 'stop' : 'traffic_signals';
            protName = sc.name;
            protPt = [sc.lat, sc.lng];
          }
        }
      }

      const roadName = w.tags?.name || w.tags?.ref || 'Main Road';
      const crossing: SafeCrossing = protType
        ? { lat: protPt[0], lng: protPt[1], type: protType, name: protName || `${roadName} Protected Crossing`, roadName }
        : { lat: entry[0], lng: entry[1], type: 'uncontrolled', name: `${roadName} Uncontrolled Crossing`, roadName };

      const existingIdx = crossings.findIndex((c) => distMeters([c.lat, c.lng], entry) <= 35);
      if (existingIdx === -1) crossings.push(crossing);
      else if (crossings[existingIdx].type === 'uncontrolled' && crossing.type !== 'uncontrolled') {
        crossings[existingIdx] = crossing;
      }
    }
  }

  const formatBreakdown = (map: Map<string, number>, fallback: string): string => {
    const total = Array.from(map.values()).reduce((a, b) => a + b, 0);
    if (total <= 0) return fallback;
    const parts = Array.from(map.entries())
      .sort((a, b) => b[1] - a[1])
      .map(([label, m]) => ({ label, pct: Math.round((m / total) * 100) }))
      .filter((p) => p.pct >= 3)
      .slice(0, 3)
      .map((p) => `${p.pct}% ${p.label}`);
    return parts.length > 0 ? parts.join(' · ') : fallback;
  };

  void waysById;

  return {
    hasProhibitedRamps,
    hasHighSpeedRoad,
    hasUnpavedTrail,
    unpavedPoints: unpavedPoints.length > 0 ? unpavedPoints : undefined,
    crossings,
    terrainFocus: formatBreakdown(terrainMeters, 'OSM Road Network'),
    surfaceType: formatBreakdown(surfaceMeters, 'Paved Road Layout'),
    auditedWayCount: seenWays.size,
    trailShare: classifiedLengthM > 0 ? trailLengthM / classifiedLengthM : 0,
    pathShare: classifiedLengthM > 0 ? pathLengthM / classifiedLengthM : 0,
  };
}
