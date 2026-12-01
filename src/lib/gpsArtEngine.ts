import { ActivityType, LatLng, SafeCrossing } from '../types/route';
import { distanceToleranceFraction } from './distanceTolerance';
import { CONTINUOUS_GLYPHS } from './glyphEngine';
import { formatOverpassBbox, queryOverpassJson, RoutingBudget } from './net/throttle';
import {
  classifyOsmWayTags,
  isWayAllowedForActivity,
  RouteTagAuditResult,
} from './roadPolicy';

const EARTH_RADIUS_M = 6371000;

function haversineMeters(p1: [number, number], p2: [number, number]): number {
  const lat1 = (p1[0] * Math.PI) / 180;
  const lat2 = (p2[0] * Math.PI) / 180;
  const dLat = ((p2[0] - p1[0]) * Math.PI) / 180;
  const dLng = ((p2[1] - p1[1]) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLng / 2) * Math.sin(dLng / 2);
  return EARTH_RADIUS_M * (2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a)));
}

function polylineLengthKm(pts: [number, number][]): number {
  let m = 0;
  for (let i = 0; i < pts.length - 1; i++) {
    m += haversineMeters(pts[i], pts[i + 1]);
  }
  return m / 1000;
}

function pointToSegmentMeters(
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

/**
 * Blocky street-grid-aligned glyphs (C-9) so letters trace perpendicular blocks cleanly.
 * Normalized in [0, 1] x [0, 1]. Shapes fall back to CONTINUOUS_GLYPHS.
 */
export const GRID_BLOCK_GLYPHS: Record<string, [number, number][]> = {
  '0': [[0, 0], [0, 1], [1, 1], [1, 0], [0, 0]],
  '1': [[0.5, 0], [0.5, 1], [0.25, 0.85], [0.5, 1], [0.5, 0], [0.2, 0], [0.8, 0]],
  '2': [[0, 1], [1, 1], [1, 0.5], [0, 0.5], [0, 0], [1, 0]],
  '3': [[0, 1], [1, 1], [1, 0.5], [0.2, 0.5], [1, 0.5], [1, 0], [0, 0]],
  '4': [[0, 1], [0, 0.5], [1, 0.5], [1, 1], [1, 0]],
  '5': [[1, 1], [0, 1], [0, 0.5], [1, 0.5], [1, 0], [0, 0]],
  '6': [[1, 1], [0, 1], [0, 0], [1, 0], [1, 0.5], [0, 0.5]],
  '7': [[0, 1], [1, 1], [1, 0]],
  '8': [[0, 0], [0, 1], [1, 1], [1, 0.5], [0, 0.5], [1, 0.5], [1, 0], [0, 0]],
  '9': [[0, 0], [1, 0], [1, 1], [0, 1], [0, 0.5], [1, 0.5]],
  A: [[0, 0], [0, 1], [1, 1], [1, 0.5], [0, 0.5], [1, 0.5], [1, 0]],
  B: [[0, 0], [0, 1], [0.85, 1], [0.85, 0.5], [0, 0.5], [1, 0.5], [1, 0], [0, 0]],
  C: [[1, 1], [0, 1], [0, 0], [1, 0]],
  D: [[0, 0], [0, 1], [0.85, 1], [1, 0.75], [1, 0.25], [0.85, 0], [0, 0]],
  E: [[1, 1], [0, 1], [0, 0.5], [0.8, 0.5], [0, 0.5], [0, 0], [1, 0]],
  F: [[0, 0], [0, 0.5], [0.8, 0.5], [0, 0.5], [0, 1], [1, 1]],
  G: [[1, 1], [0, 1], [0, 0], [1, 0], [1, 0.5], [0.5, 0.5]],
  H: [[0, 1], [0, 0], [0, 0.5], [1, 0.5], [1, 1], [1, 0]],
  I: [[0.2, 1], [0.8, 1], [0.5, 1], [0.5, 0], [0.2, 0], [0.8, 0]],
  J: [[0, 0.3], [0, 0], [0.8, 0], [0.8, 1], [0.5, 1], [1, 1]],
  K: [[0, 0], [0, 1], [0, 0.5], [1, 1], [0, 0.5], [1, 0]],
  L: [[0, 1], [0, 0], [1, 0]],
  M: [[0, 0], [0, 1], [0.5, 0.5], [1, 1], [1, 0]],
  N: [[0, 0], [0, 1], [1, 0], [1, 1]],
  O: [[0, 0], [0, 1], [1, 1], [1, 0], [0, 0]],
  P: [[0, 0], [0, 1], [1, 1], [1, 0.5], [0, 0.5]],
  Q: [[0, 0], [0, 1], [1, 1], [1, 0], [0, 0], [0.6, 0.3], [1, 0]],
  R: [[0, 0], [0, 1], [1, 1], [1, 0.5], [0, 0.5], [0.6, 0.5], [1, 0]],
  S: [[1, 1], [0, 1], [0, 0.5], [1, 0.5], [1, 0], [0, 0]],
  T: [[0, 1], [1, 1], [0.5, 1], [0.5, 0]],
  U: [[0, 1], [0, 0], [1, 0], [1, 1]],
  V: [[0, 1], [0.5, 0], [1, 1]],
  W: [[0, 1], [0.25, 0], [0.5, 0.5], [0.75, 0], [1, 1]],
  X: [[0, 1], [1, 0], [0.5, 0.5], [0, 0], [1, 1]],
  Y: [[0, 1], [0.5, 0.5], [0.5, 0], [0.5, 0.5], [1, 1]],
  Z: [[0, 1], [1, 1], [0, 0], [1, 0]],
  ' ': [[0, 0], [0.5, 0]],
};

export const SPECIAL_ART_SHAPES = new Set([
  'HEART',
  'STAR',
  'PACMAN',
  'TREE',
  'DIAMOND',
  'CROWN',
  'LIGHTNING',
  'SMILE',
  'FLOWER',
  'CAT',
  'DOG',
  'HOUSE',
  'ARROW',
]);

export interface RoadSegment {
  a: [number, number];
  b: [number, number];
}

export interface GpsArtRouteCandidateResult {
  coordinates: [number, number][];
  distanceKm: number;
  safeCrossings: SafeCrossing[];
  hasProhibitedRamps: boolean;
  hasHighSpeedRoad: boolean;
  hasUnpavedTrail: boolean;
  hasAirportProximity: boolean;
  routeNodeIds?: number[];
  audit?: RouteTagAuditResult;
}

export interface GpsArtResult {
  coordinates: [number, number][];
  confidenceScore: number;
  safeCrossings: SafeCrossing[];
  adjustedStart: LatLng;
  safetyFallbackUsed: boolean;
  routeNodeIds?: number[];
  terrainFocus?: string;
  surfaceType?: string;
}

/**
 * Measures the dominant street-grid orientation (modulo 90°, mapped to [-45°, +45°))
 * from road segments using a length-weighted histogram (C-9, D3).
 */
export function measureDominantGridBearingDeg(segments: RoadSegment[]): number {
  if (!segments || segments.length === 0) return 0;

  const bins = new Float64Array(90); // 1-degree bins over [0, 90)
  for (const seg of segments) {
    const latRad = (seg.a[0] * Math.PI) / 180;
    const dx = (seg.b[1] - seg.a[1]) * Math.cos(latRad) * 111320;
    const dy = (seg.b[0] - seg.a[0]) * 111132;
    const len = Math.hypot(dx, dy);
    if (len < 8) continue;

    // Bearing relative to East/North axis folded into [0, 90)
    let angleDeg = (Math.atan2(dy, dx) * 180) / Math.PI;
    angleDeg = ((angleDeg % 90) + 90) % 90;
    const bin = Math.min(89, Math.floor(angleDeg));
    bins[bin] += len;
  }

  // Smooth with +/-2 degree kernel to pick stable dominant grid orientation
  let bestBin = 0;
  let bestWeight = -1;
  for (let i = 0; i < 90; i++) {
    let w = 0;
    for (let k = -2; k <= 2; k++) {
      const idx = (i + k + 90) % 90;
      w += bins[idx] * (3 - Math.abs(k));
    }
    if (w > bestWeight) {
      bestWeight = w;
      bestBin = i;
    }
  }

  // Map [0, 90) -> [-45, +45) so upright text rotates cleanly without flipping upside-down
  return bestBin >= 45 ? bestBin - 90 : bestBin;
}

/**
 * Tokenizes GPS Art input and builds rotated, scaled local waypoints in [lat, lng].
 */
export function buildGridAlignedWaypoints(
  text: string,
  anchor: LatLng,
  scaleKm: number,
  rotationDeg: number
): { waypoints: [number, number][]; letterHeightM: number; tokens: string[] } {
  const clean = text.trim().toUpperCase() || 'RUN';
  const isSpecialShape = SPECIAL_ART_SHAPES.has(clean);
  const tokens = isSpecialShape ? [clean] : clean.replace(/[^A-Z0-9 ]/g, '').split('');
  if (tokens.length === 0) tokens.push('R', 'U', 'N');

  const charWidthRatio = isSpecialShape ? 1.15 : 0.78;
  const spacingRatio = 0.28;
  const totalWidthNorm =
    tokens.length * charWidthRatio + Math.max(0, tokens.length - 1) * spacingRatio;

  // Build points in local km centered horizontally at 0 and vertically from -0.5*scaleKm..+0.5*scaleKm
  const localKmPts: [number, number][] = [];
  tokens.forEach((tok, idx) => {
    const glyph = isSpecialShape
      ? CONTINUOUS_GLYPHS[tok] || CONTINUOUS_GLYPHS['HEART']
      : GRID_BLOCK_GLYPHS[tok] || CONTINUOUS_GLYPHS[tok] || GRID_BLOCK_GLYPHS['O'];
    const leftX = -totalWidthNorm / 2 + idx * (charWidthRatio + spacingRatio);
    for (const [gx, gy] of glyph) {
      localKmPts.push([(leftX + gx * charWidthRatio) * scaleKm, (gy - 0.5) * scaleKm]);
    }
  });

  const rad = (rotationDeg * Math.PI) / 180;
  const cosR = Math.cos(rad);
  const sinR = Math.sin(rad);
  const kmPerLat = 111.0;
  const kmPerLng = 111.0 * Math.cos((anchor.lat * Math.PI) / 180);

  // Shift rotated glyph so the first waypoint sits near anchor
  const rotatedKmPts = localKmPts.map(([x, y]): [number, number] => [
    x * cosR - y * sinR,
    x * sinR + y * cosR,
  ]);

  const firstPt = rotatedKmPts[0] || [0, 0];
  const waypoints: [number, number][] = rotatedKmPts.map(([rx, ry]) => [
    anchor.lat + (ry - firstPt[1]) / kmPerLat,
    anchor.lng + (rx - firstPt[0]) / kmPerLng,
  ]);

  return {
    waypoints,
    letterHeightM: scaleKm * 1000,
    tokens,
  };
}

/**
 * Resamples a polyline to `targetCount` evenly spaced points by arc length.
 */
function resamplePolyline(pts: [number, number][], targetCount: number): [number, number][] {
  if (pts.length <= 1 || targetCount <= 1) return pts.slice(0, 1);

  const cumM: number[] = [0];
  for (let i = 1; i < pts.length; i++) {
    cumM.push(cumM[i - 1] + haversineMeters(pts[i - 1], pts[i]));
  }
  const totalM = cumM[cumM.length - 1];
  if (totalM <= 0) return Array(targetCount).fill(pts[0]);

  const out: [number, number][] = [];
  let ptr = 0;
  for (let k = 0; k < targetCount; k++) {
    const targetM = (k / (targetCount - 1)) * totalM;
    while (ptr < cumM.length - 2 && cumM[ptr + 1] < targetM) {
      ptr++;
    }
    const segLen = cumM[ptr + 1] - cumM[ptr];
    const t = segLen > 0 ? Math.max(0, Math.min(1, (targetM - cumM[ptr]) / segLen)) : 0;
    out.push([
      pts[ptr][0] + t * (pts[ptr + 1][0] - pts[ptr][0]),
      pts[ptr][1] + t * (pts[ptr + 1][1] - pts[ptr][1]),
    ]);
  }
  return out;
}

/**
 * Discrete Fréchet distance (in meters) between two polylines (resampled to <= 64 points for O(N^2) speed).
 */
export function frechetDistanceMeters(
  polyA: [number, number][],
  polyB: [number, number][]
): number {
  if (polyA.length === 0 || polyB.length === 0) return Infinity;
  const a = resamplePolyline(polyA, Math.min(56, Math.max(12, polyA.length)));
  const b = resamplePolyline(polyB, Math.min(56, Math.max(12, polyB.length)));

  const n = a.length;
  const m = b.length;
  const dp = Array.from({ length: n }, () => new Float64Array(m));

  for (let i = 0; i < n; i++) {
    for (let j = 0; j < m; j++) {
      const d = haversineMeters(a[i], b[j]);
      if (i === 0 && j === 0) {
        dp[i][j] = d;
      } else if (i === 0) {
        dp[i][j] = Math.max(dp[i][j - 1], d);
      } else if (j === 0) {
        dp[i][j] = Math.max(dp[i - 1][j], d);
      } else {
        dp[i][j] = Math.max(Math.min(dp[i - 1][j], dp[i - 1][j - 1], dp[i][j - 1]), d);
      }
    }
  }

  return dp[n - 1][m - 1];
}

/**
 * Scores a candidate outline locally against street segments (0 routing calls).
 * Higher score = closer stroke alignment to usable street segments.
 */
export function scoreLocalLayoutFit(
  outlineWaypoints: [number, number][],
  segments: RoadSegment[],
  offsetMetersFromPin: number
): number {
  if (outlineWaypoints.length < 2 || segments.length === 0) return 0;

  // Densify outline strokes so long straight segments are tested at ~40m intervals
  const samples: [number, number][] = [];
  for (let i = 0; i < outlineWaypoints.length - 1; i++) {
    const a = outlineWaypoints[i];
    const b = outlineWaypoints[i + 1];
    const dist = haversineMeters(a, b);
    const steps = Math.max(1, Math.min(12, Math.ceil(dist / 45)));
    for (let s = 0; s < steps; s++) {
      const t = s / steps;
      samples.push([a[0] + t * (b[0] - a[0]), a[1] + t * (b[1] - a[1])]);
    }
  }
  samples.push(outlineWaypoints[outlineWaypoints.length - 1]);

  let hitCount = 0;
  let totalDistM = 0;
  for (const pt of samples) {
    let minD = Infinity;
    for (const seg of segments) {
      // Quick bounding box cull (~150m margin)
      const minLat = Math.min(seg.a[0], seg.b[0]) - 0.002;
      const maxLat = Math.max(seg.a[0], seg.b[0]) + 0.002;
      const minLng = Math.min(seg.a[1], seg.b[1]) - 0.0025;
      const maxLng = Math.max(seg.a[1], seg.b[1]) + 0.0025;
      if (pt[0] < minLat || pt[0] > maxLat || pt[1] < minLng || pt[1] > maxLng) continue;

      const d = pointToSegmentMeters(pt, seg.a, seg.b);
      if (d < minD) minD = d;
      if (minD <= 12) break;
    }
    const clampedD = Math.min(200, minD);
    totalDistM += clampedD;
    if (clampedD <= 22) hitCount++;
  }

  const coverage = hitCount / samples.length;
  const meanDistM = totalDistM / samples.length;
  const distScore = Math.max(0, 1 - meanDistM / 75);
  // Slight preference for staying at the user's selected pin unless shifted spot fits noticeably better
  const pinBonus = offsetMetersFromPin === 0 ? 0.06 : -Math.min(0.08, offsetMetersFromPin / 12000);

  return Math.max(0, Math.min(1, coverage * 0.65 + distScore * 0.35 + pinBonus));
}

/**
 * Fetches usable road segments around `center` with ONE Overpass `out geom` query (C-9).
 */
async function fetchUsableStreetSegments(
  center: LatLng,
  radiusMeters: number,
  activity: ActivityType,
  isInAirportBoundary?: (pt: [number, number]) => boolean
): Promise<RoadSegment[]> {
  const bbox = formatOverpassBbox(center, radiusMeters);
  const queryBody = `
    [out:json][timeout:6][bbox:${bbox}];
    way["highway"]["highway"!~"motorway|motorway_link|trunk|trunk_link|construction|proposed"];
    out geom 600;
  `;

  const data = await queryOverpassJson(queryBody, {
    timeoutMs: 4500,
    totalBudgetMs: 6500,
    passes: 1,
    requireElements: true,
  });
  if (!data) return [];

  const segments: RoadSegment[] = [];
  for (const el of data.elements || []) {
    if (el.type !== 'way' || !Array.isArray(el.geometry) || el.geometry.length < 2) continue;
    const tags = el.tags || {};
    if (!isWayAllowedForActivity(tags, activity)) continue;
    const cls = classifyOsmWayTags(tags);
    if (cls.isSidewalk && activity !== 'hike') continue;

    for (let i = 0; i < el.geometry.length - 1; i++) {
      const a: [number, number] = [el.geometry[i].lat, el.geometry[i].lon];
      const b: [number, number] = [el.geometry[i + 1].lat, el.geometry[i + 1].lon];
      if (isInAirportBoundary && (isInAirportBoundary(a) || isInAirportBoundary(b))) {
        continue;
      }
      segments.push({ a, b });
    }
  }

  return segments;
}

/**
 * Generates real-road-snapped GPS Art using local street-grid alignment,
 * local candidate scoring (0 routing calls), and Fréchet-verified routing (C-9, D3).
 */
export async function generateRoadGpsArtRoute(params: {
  start: LatLng;
  text: string;
  targetDistanceKm: number;
  activity: ActivityType;
  budget: RoutingBudget;
  routeWaypointsFn: (
    waypoints: [number, number][]
  ) => Promise<GpsArtRouteCandidateResult | null>;
  isInAirportBoundary?: (pt: [number, number]) => boolean;
  preloadedSegments?: RoadSegment[];
  variantIndex?: number;
}): Promise<GpsArtResult> {
  const {
    start,
    text,
    targetDistanceKm,
    activity,
    budget,
    routeWaypointsFn,
    isInAirportBoundary,
    preloadedSegments,
    variantIndex = 0,
  } = params;

  const clean = text.trim().toUpperCase() || 'RUN';
  const isSpecialShape = SPECIAL_ART_SHAPES.has(clean);
  const tokens = isSpecialShape ? [clean] : clean.replace(/[^A-Z0-9 ]/g, '').split('');
  if (tokens.length === 0) tokens.push('R', 'U', 'N');

  budget.onStatus?.('Scanning local street grid for GPS Art…');

  // ±0.1 mi on short routes, widening to ±5% at 10 mi+
  const distTolerance = distanceToleranceFraction(targetDistanceKm);
  const queryRadiusM = Math.min(5500, Math.max(1400, Math.round(targetDistanceKm * 500)));
  const segments =
    preloadedSegments ??
    (await fetchUsableStreetSegments(start, queryRadiusM, activity, isInAirportBoundary));

  // Measure base geometric length at scale = 1.0 km
  const unitBuild = buildGridAlignedWaypoints(clean, start, 1.0, 0);
  const baseGeometricKm = Math.max(0.4, polylineLengthKm(unitBuild.waypoints));
  const initialScaleKm = Math.max(0.08, (targetDistanceKm / baseGeometricKm) * 0.78);

  // Dominant grid direction; D3 allows ±15° rotation around grid direction
  const gridAngleDeg = measureDominantGridBearingDeg(segments);
  const baseAngles = [gridAngleDeg, gridAngleDeg - 12, gridAngleDeg + 12];
  const angleShift = variantIndex % baseAngles.length;
  const angleCandidates = [
    ...baseAngles.slice(angleShift),
    ...baseAngles.slice(0, angleShift),
  ];
  const scaleMultipliers = [0.8, 1.0, 1.22];

  // Try start pin first, plus nearby shifts up to ~750m (~0.5 mi) if street grid fits better
  const latRad = (start.lat * Math.PI) / 180;
  const mPerDegLat = 111132;
  const mPerDegLng = 111320 * Math.cos(latRad);
  const baseOffsetsM: [number, number][] = [
    [0, 0],
    [350, 0],
    [-350, 0],
    [0, 350],
    [0, -350],
    [650, 350],
    [-650, -350],
  ];
  const activityOffsetShift =
    activity === 'road_bike' || activity === 'bike'
      ? 1
      : activity === 'mountain_bike'
      ? 2
      : activity === 'hike'
      ? 3
      : 0;
  const offsetShift = (variantIndex + activityOffsetShift) % baseOffsetsM.length;
  const offsetsM = [
    ...baseOffsetsM.slice(offsetShift),
    ...baseOffsetsM.slice(0, offsetShift),
  ];

  interface LocalPlacement {
    anchor: LatLng;
    scaleKm: number;
    angleDeg: number;
    waypoints: [number, number][];
    letterHeightM: number;
    localScore: number;
    offsetM: number;
  }

  const placements: LocalPlacement[] = [];

  for (let oIdx = 0; oIdx < offsetsM.length; oIdx++) {
    const [oxM, oyM] = offsetsM[oIdx];
    const anchor: LatLng = {
      lat: start.lat + oyM / mPerDegLat,
      lng: start.lng + oxM / mPerDegLng,
    };
    if (isInAirportBoundary && isInAirportBoundary([anchor.lat, anchor.lng])) continue;
    const offsetM = Math.hypot(oxM, oyM);

    for (let mIdx = 0; mIdx < scaleMultipliers.length; mIdx++) {
      const mult = scaleMultipliers[mIdx];
      const scaleKm = Math.max(0.07, initialScaleKm * mult);
      for (let aIdx = 0; aIdx < angleCandidates.length; aIdx++) {
        const angleDeg = angleCandidates[aIdx];
        const built = buildGridAlignedWaypoints(clean, anchor, scaleKm, angleDeg);
        const rawScore =
          segments.length > 0
            ? scoreLocalLayoutFit(built.waypoints, segments, offsetM)
            : offsetM === 0
            ? 0.5
            : 0.35;
        // Encourage fresh placement/angle on regenerations and distinct activity starts
        const varietyBonus =
          variantIndex > 0 || activityOffsetShift > 0
            ? (oIdx === 0 ? 0.14 : 0) + (aIdx === 0 ? 0.04 : 0)
            : 0;

        placements.push({
          anchor,
          scaleKm,
          angleDeg,
          waypoints: built.waypoints,
          letterHeightM: built.letterHeightM,
          localScore: rawScore + varietyBonus,
          offsetM,
        });
      }
    }
  }

  // Keep diverse top 3 candidates for routing
  placements.sort((a, b) => b.localScore - a.localScore);
  const topCandidates: LocalPlacement[] = [];
  for (const p of placements) {
    const isDuplicate = topCandidates.some(
      (chosen) =>
        Math.abs(chosen.scaleKm - p.scaleKm) < 0.04 &&
        Math.abs(chosen.angleDeg - p.angleDeg) < 6 &&
        haversineMeters([chosen.anchor.lat, chosen.anchor.lng], [p.anchor.lat, p.anchor.lng]) < 150
    );
    if (!isDuplicate) {
      topCandidates.push(p);
      if (topCandidates.length >= 3) break;
    }
  }

  if (topCandidates.length === 0) {
    const fallbackBuilt = buildGridAlignedWaypoints(clean, start, initialScaleKm, gridAngleDeg);
    topCandidates.push({
      anchor: start,
      scaleKm: initialScaleKm,
      angleDeg: gridAngleDeg,
      waypoints: fallbackBuilt.waypoints,
      letterHeightM: fallbackBuilt.letterHeightM,
      localScore: 0.5,
      offsetM: 0,
    });
  }

  interface EvaluatedArtCandidate {
    placement: LocalPlacement;
    routed: GpsArtRouteCandidateResult;
    frechetM: number;
    fitScore: number;
    distErrorRatio: number;
    passesSafety: boolean;
  }

  const evaluated: EvaluatedArtCandidate[] = [];

  for (let i = 0; i < topCandidates.length; i++) {
    if (budget.used >= budget.maxCalls) break;
    const cand = topCandidates[i];
    budget.onStatus?.(`Routing GPS Art ${i + 1} of ${topCandidates.length}…`);

    const routed = await routeWaypointsFn(cand.waypoints);
    if (!routed || routed.coordinates.length < 4) continue;
    if (routed.hasProhibitedRamps || routed.hasAirportProximity) continue;

    const frechetM = frechetDistanceMeters(cand.waypoints, routed.coordinates);
    // Normalize Fréchet error relative to letter height for a genuine 0-100% shape score
    const denom = Math.max(120, cand.letterHeightM * 0.52);
    const fitScore = Math.max(5, Math.min(99, Math.round(100 * Math.exp(-frechetM / denom))));
    const distErrorRatio = Math.abs(routed.distanceKm - targetDistanceKm) / Math.max(0.2, targetDistanceKm);
    const passesSafety =
      !routed.hasHighSpeedRoad &&
      !(activity === 'road_bike' && routed.hasUnpavedTrail);

    evaluated.push({
      placement: cand,
      routed,
      frechetM,
      fitScore,
      distErrorRatio,
      passesSafety,
    });

    if (passesSafety && fitScore >= 82 && distErrorRatio <= distTolerance) {
      break;
    }
  }

  // Pick best safe candidate (or best routed candidate if safety fallback is necessary)
  const safePool = evaluated.filter((e) => e.passesSafety);
  const pool = safePool.length > 0 ? safePool : evaluated;

  if (pool.length === 0) {
    throw new Error(
      'No valid street-snapped GPS Art route could be found here. Try another distance or move the start pin onto a connected street grid.'
    );
  }

  pool.sort((a, b) => {
    const scoreA = a.fitScore - a.distErrorRatio * 60;
    const scoreB = b.fitScore - b.distErrorRatio * 60;
    return scoreB - scoreA;
  });

  let winner = pool[0];

  // C-8 / C-9: up to 3 scale calibration passes until the distance lands inside the window
  for (let tune = 0; tune < 3; tune++) {
    if (winner.distErrorRatio <= distTolerance || budget.used >= budget.maxCalls) break;
    const ratio = targetDistanceKm / Math.max(0.1, winner.routed.distanceKm);
    const nextScaleKm = Math.max(0.06, winner.placement.scaleKm * Math.pow(ratio, 0.9));
    const rebuilt = buildGridAlignedWaypoints(
      clean,
      winner.placement.anchor,
      nextScaleKm,
      winner.placement.angleDeg
    );

    budget.onStatus?.('Calibrating GPS Art distance…');
    const tunedRouted = await routeWaypointsFn(rebuilt.waypoints);
    if (!tunedRouted || tunedRouted.coordinates.length < 4) break;
    if (tunedRouted.hasProhibitedRamps || tunedRouted.hasAirportProximity) break;

    const passesSafety =
      !tunedRouted.hasHighSpeedRoad &&
      !(activity === 'road_bike' && tunedRouted.hasUnpavedTrail);
    if (safePool.length > 0 && !passesSafety) break;

    const frechetM = frechetDistanceMeters(rebuilt.waypoints, tunedRouted.coordinates);
    const denom = Math.max(120, rebuilt.letterHeightM * 0.52);
    const fitScore = Math.max(5, Math.min(99, Math.round(100 * Math.exp(-frechetM / denom))));
    const distErrorRatio =
      Math.abs(tunedRouted.distanceKm - targetDistanceKm) / Math.max(0.2, targetDistanceKm);

    if (distErrorRatio < winner.distErrorRatio) {
      winner = {
        placement: {
          ...winner.placement,
          scaleKm: nextScaleKm,
          waypoints: rebuilt.waypoints,
          letterHeightM: rebuilt.letterHeightM,
        },
        routed: tunedRouted,
        frechetM,
        fitScore,
        distErrorRatio,
        passesSafety,
      };
    } else {
      break;
    }
  }

  const startCoord = winner.routed.coordinates[0];
  const adjustedStart: LatLng = startCoord
    ? { lat: startCoord[0], lng: startCoord[1] }
    : winner.placement.anchor;

  return {
    coordinates: winner.routed.coordinates,
    confidenceScore: winner.fitScore,
    safeCrossings: winner.routed.safeCrossings,
    adjustedStart,
    safetyFallbackUsed: !winner.passesSafety,
    routeNodeIds: winner.routed.routeNodeIds,
    terrainFocus: winner.routed.audit?.terrainFocus,
    surfaceType: winner.routed.audit?.surfaceType,
  };
}
