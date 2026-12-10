import { ActivityType, LatLng, SafeCrossing } from '../types/route';
import { distanceToleranceFraction } from './distanceTolerance';
import { CONTINUOUS_GLYPHS } from './glyphEngine';
import { formatOverpassBbox, queryOverpassJson, RoutingBudget } from './net/throttle';
import { postpassEnvelope, postpassToOverpassElements, queryPostpass } from './net/postpass';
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

// ===========================================================================
// GPS Art planner (update 18)
//
// 1. The word becomes ONE continuous pen path (letters drawn from block glyphs that start and end
//    on the baseline or top line, joined by short connectors; retracing a stroke is allowed).
// 2. Street data (Postpass first, Overpass fallback) gives the grid angle and a spatial index.
// 3. Thousands of placements (offset, size, letter width) are scored locally against the
//    streets: how much of every stroke runs ON a street going the same way. No routing calls.
// 4. The best placements are routed through dense waypoints snapped onto those streets, so the
//    router has to follow the strokes; the routed line is scored against the ideal letters.
// 5. Size is recalibrated until the routed distance lands on the target.
// Everything returned is the router's real path; nothing is drawn on top of the map.
// ===========================================================================

type Lvl = 'b' | 't';
interface ArtGlyphVariant {
  pts: [number, number][];
  s: Lvl;
  e: Lvl;
  /** Extra strokes this variant draws that aren't part of the letter (0 = clean). */
  pen: number;
}
const gv = (pts: [number, number][], pen = 0): ArtGlyphVariant => ({
  pts,
  s: pts[0][1] >= 0.5 ? 't' : 'b',
  e: pts[pts.length - 1][1] >= 0.5 ? 't' : 'b',
  pen,
});

/** Block glyphs, height 1. Each starts at x = 0 on the baseline (b) or top line (t). */
export const ART_GLYPHS: Record<string, ArtGlyphVariant[]> = {
  A: [gv([[0, 0], [0, 1], [1, 1], [1, 0.5], [0, 0.5], [1, 0.5], [1, 0]])],
  B: [gv([[0, 0], [0, 1], [0.8, 1], [0.8, 0.5], [0, 0.5], [1, 0.5], [1, 0], [0, 0], [1, 0]])],
  C: [gv([[0, 0], [0, 1], [1, 1], [0, 1], [0, 0], [1, 0]]), gv([[0, 1], [0, 0], [1, 0], [0, 0], [0, 1], [1, 1]])],
  D: [gv([[0, 0], [0, 1], [0.7, 1], [1, 0.7], [1, 0.3], [0.7, 0], [0, 0], [0.7, 0]])],
  E: [gv([[0, 0], [0, 1], [1, 1], [0, 1], [0, 0.5], [0.8, 0.5], [0, 0.5], [0, 0], [1, 0]])],
  F: [gv([[0, 1], [0, 0], [0, 0.5], [0.8, 0.5], [0, 0.5], [0, 1], [1, 1]]), gv([[0, 0], [0, 1], [1, 1], [0, 1], [0, 0.5], [0.8, 0.5], [0, 0.5], [0, 0], [1, 0]], 1)],
  G: [gv([[0, 0], [0, 1], [1, 1], [0, 1], [0, 0], [1, 0], [1, 0.5], [0.5, 0.5], [1, 0.5], [1, 0]])],
  H: [gv([[0, 0], [0, 1], [0, 0.5], [1, 0.5], [1, 1], [1, 0]]), gv([[0, 1], [0, 0], [0, 0.5], [1, 0.5], [1, 0], [1, 1]])],
  I: [gv([[0, 0], [0.5, 0], [0.5, 1], [0, 1], [1, 1], [0.5, 1], [0.5, 0], [1, 0]]), gv([[0, 1], [0.5, 1], [0.5, 0], [0, 0], [1, 0], [0.5, 0], [0.5, 1], [1, 1]])],
  J: [gv([[0, 0], [0, 0.3], [0, 0], [1, 0], [1, 1], [1, 0]])],
  K: [gv([[0, 0], [0, 1], [0, 0.5], [1, 1], [0, 0.5], [1, 0]]), gv([[0, 1], [0, 0], [0, 0.5], [1, 0], [0, 0.5], [1, 1]])],
  L: [gv([[0, 0], [0, 1], [0, 0], [1, 0]])],
  M: [gv([[0, 0], [0, 1], [0.5, 0.5], [1, 1], [1, 0]])],
  N: [gv([[0, 0], [0, 1], [1, 0], [1, 1], [1, 0]]), gv([[0, 1], [0, 0], [0, 1], [1, 0], [1, 1]])],
  O: [gv([[0, 0], [0, 1], [1, 1], [1, 0], [0, 0], [1, 0]]), gv([[0, 1], [0, 0], [1, 0], [1, 1], [0, 1], [1, 1]])],
  P: [gv([[0, 1], [0, 0], [0, 0.5], [1, 0.5], [1, 1], [0, 1], [1, 1]]), gv([[0, 0], [0, 1], [1, 1], [1, 0.5], [0, 0.5], [0, 0], [1, 0]], 1)],
  Q: [gv([[0, 0], [0, 1], [1, 1], [1, 0], [0, 0], [1, 0], [0.6, 0.4], [1, 0]])],
  R: [gv([[0, 0], [0, 1], [1, 1], [1, 0.5], [0, 0.5], [1, 0]])],
  S: [gv([[0, 0], [1, 0], [1, 0.5], [0, 0.5], [0, 1], [1, 1]])],
  T: [gv([[0, 1], [0.5, 1], [0.5, 0], [0.5, 1], [1, 1]])],
  U: [gv([[0, 1], [0, 0], [1, 0], [1, 1]]), gv([[0, 0], [0, 1], [0, 0], [1, 0], [1, 1], [1, 0]])],
  V: [gv([[0, 1], [0.5, 0], [1, 1]])],
  W: [gv([[0, 1], [0.25, 0], [0.5, 0.6], [0.75, 0], [1, 1]])],
  X: [gv([[0, 0], [1, 1], [0.5, 0.5], [0, 1], [0.5, 0.5], [1, 0]])],
  Y: [gv([[0, 1], [0.5, 0.5], [0.5, 0], [0.5, 0.5], [1, 1]])],
  Z: [gv([[0, 1], [1, 1], [0, 0], [1, 0]])],
  '0': [gv([[0, 0], [0, 1], [1, 1], [1, 0], [0, 0], [1, 0]])],
  '1': [gv([[0, 0], [0.5, 0], [0.5, 1], [0.2, 0.8], [0.5, 1], [0.5, 0], [1, 0]])],
  '2': [gv([[0, 1], [1, 1], [1, 0.5], [0, 0.5], [0, 0], [1, 0]])],
  '3': [gv([[0, 1], [1, 1], [1, 0.5], [0.3, 0.5], [1, 0.5], [1, 0], [0, 0], [1, 0]])],
  '4': [gv([[0, 1], [0, 0.5], [1, 0.5], [1, 1], [1, 0]])],
  '5': [gv([[0, 1], [1, 1], [0, 1], [0, 0.5], [1, 0.5], [1, 0], [0, 0], [1, 0]])],
  '6': [gv([[0, 0], [0, 1], [1, 1], [0, 1], [0, 0], [1, 0], [1, 0.5], [0, 0.5], [1, 0.5], [1, 0]])],
  '7': [gv([[0, 1], [1, 1], [0.4, 0]])],
  '8': [gv([[0, 0], [0, 1], [1, 1], [1, 0.5], [0, 0.5], [1, 0.5], [1, 0], [0, 0], [1, 0]])],
  '9': [gv([[0, 1], [1, 1], [1, 0.5], [0, 0.5], [0, 1], [1, 1], [1, 0]])],
  ' ': [gv([[0, 0], [0.6, 0]]), gv([[0, 1], [0.6, 1]])],
};

const LETTER_WIDTH = 0.7; // × height
const LETTER_GAP = 0.35; // × height

/**
 * The whole word as one pen path in letter units (height 1, x to the right, y up), with the
 * variant of each glyph chosen so letters join cleanly (baseline-to-baseline or top-to-top).
 */
export function buildArtPenPath(text: string): { pts: [number, number][]; vertexIdx: Set<number>; tokens: string[] } {
  const clean = (text || '').trim().toUpperCase() || 'RUN';
  if (SPECIAL_ART_SHAPES.has(clean)) {
    const shape = CONTINUOUS_GLYPHS[clean] || CONTINUOUS_GLYPHS['HEART'];
    const pts = shape.map(([x, y]) => [x * 1.15, y] as [number, number]);
    return { pts, vertexIdx: new Set(pts.map((_, i) => i)), tokens: [clean] };
  }
  const tokens = clean.replace(/[^A-Z0-9 ]/g, '').split('');
  if (tokens.length === 0) tokens.push('R', 'U', 'N');
  const options = tokens.map((t) => ART_GLYPHS[t] ?? ART_GLYPHS['O']);
  // DP over variants: cost = variant pen + 0.6 for a connector that jumps between lines
  const cost: number[][] = options.map((o) => o.map(() => Infinity));
  const prev: number[][] = options.map((o) => o.map(() => -1));
  options[0].forEach((v, j) => (cost[0][j] = v.pen + (v.s === 't' ? 0.05 : 0)));
  for (let i = 1; i < options.length; i++) {
    options[i].forEach((v, j) => {
      options[i - 1].forEach((u, k) => {
        const c = cost[i - 1][k] + v.pen + (u.e === v.s ? 0 : 0.6);
        if (c < cost[i][j]) {
          cost[i][j] = c;
          prev[i][j] = k;
        }
      });
    });
  }
  const last = options.length - 1;
  let j = cost[last].indexOf(Math.min(...cost[last]));
  const chosen: ArtGlyphVariant[] = [];
  for (let i = last; i >= 0; i--) {
    chosen.unshift(options[i][j]);
    j = prev[i][j];
  }
  const pts: [number, number][] = [];
  const vertexIdx = new Set<number>();
  let cursor = 0;
  chosen.forEach((v) => {
    const w = Math.max(...v.pts.map((p) => p[0]));
    for (const [x, y] of v.pts) {
      vertexIdx.add(pts.length);
      pts.push([cursor + x * LETTER_WIDTH, y]);
    }
    cursor += Math.max(0.3, w) * LETTER_WIDTH + LETTER_GAP;
  });
  return { pts, vertexIdx, tokens };
}

/** Local metric frame around an origin (metres east, metres north). */
interface Frame {
  lat0: number;
  lng0: number;
  mLat: number;
  mLng: number;
}
const makeFrame = (o: LatLng): Frame => ({
  lat0: o.lat,
  lng0: o.lng,
  mLat: 111132,
  mLng: 111320 * Math.cos((o.lat * Math.PI) / 180),
});
const toXY = (f: Frame, p: [number, number]): [number, number] => [(p[1] - f.lng0) * f.mLng, (p[0] - f.lat0) * f.mLat];
const toLL = (f: Frame, q: [number, number]): [number, number] => [f.lat0 + q[1] / f.mLat, f.lng0 + q[0] / f.mLng];

interface XYSeg {
  ax: number;
  ay: number;
  bx: number;
  by: number;
  ux: number; // unit direction
  uy: number;
  len: number;
}
class SegGrid {
  cell = 40;
  map = new Map<string, XYSeg[]>();
  count = 0;
  constructor(segs: XYSeg[]) {
    for (const s of segs) {
      const n = Math.max(1, Math.ceil(s.len / this.cell));
      const keys = new Set<string>();
      for (let i = 0; i <= n; i++) {
        const t = i / n;
        keys.add(this.key(s.ax + (s.bx - s.ax) * t, s.ay + (s.by - s.ay) * t));
      }
      for (const k of keys) {
        const l = this.map.get(k);
        if (l) l.push(s);
        else this.map.set(k, [s]);
      }
      this.count++;
    }
  }
  key(x: number, y: number) {
    return `${Math.floor(x / this.cell)}_${Math.floor(y / this.cell)}`;
  }
  /** Nearest segment to (x, y) within maxD; with a direction, only roughly parallel ones count. */
  nearest(x: number, y: number, maxD: number, dir?: [number, number], maxAngleDeg = 22) {
    const cx = Math.floor(x / this.cell);
    const cy = Math.floor(y / this.cell);
    const r = Math.ceil(maxD / this.cell);
    const cosMax = Math.cos((maxAngleDeg * Math.PI) / 180);
    let best: { d: number; px: number; py: number; s: XYSeg } | null = null;
    for (let i = -r; i <= r; i++) {
      for (let k = -r; k <= r; k++) {
        const list = this.map.get(`${cx + i}_${cy + k}`);
        if (!list) continue;
        for (const s of list) {
          if (dir && Math.abs(s.ux * dir[0] + s.uy * dir[1]) < cosMax) continue;
          const t = Math.max(0, Math.min(1, ((x - s.ax) * s.ux + (y - s.ay) * s.uy) / Math.max(1e-6, s.len)));
          const px = s.ax + (s.bx - s.ax) * t;
          const py = s.ay + (s.by - s.ay) * t;
          const d = Math.hypot(x - px, y - py);
          if (d <= maxD && (!best || d < best.d)) best = { d, px, py, s };
        }
      }
    }
    return best;
  }
}

/** Samples a polyline every `stepM` metres: points with the local stroke direction. */
function sampleXY(pts: [number, number][], stepM: number): { x: number; y: number; dir: [number, number]; vertex: boolean }[] {
  const out: { x: number; y: number; dir: [number, number]; vertex: boolean }[] = [];
  for (let i = 1; i < pts.length; i++) {
    const [ax, ay] = pts[i - 1];
    const [bx, by] = pts[i];
    const len = Math.hypot(bx - ax, by - ay);
    if (len < 1e-6) continue;
    const dir: [number, number] = [(bx - ax) / len, (by - ay) / len];
    const n = Math.max(1, Math.round(len / stepM));
    for (let k = 0; k < n; k++) {
      const t = k / n;
      out.push({ x: ax + (bx - ax) * t, y: ay + (by - ay) * t, dir, vertex: k === 0 });
    }
  }
  const l = pts[pts.length - 1];
  const p = pts[pts.length - 2] ?? l;
  const len = Math.hypot(l[0] - p[0], l[1] - p[1]) || 1;
  out.push({ x: l[0], y: l[1], dir: [(l[0] - p[0]) / len, (l[1] - p[1]) / len], vertex: true });
  return out;
}

const polyLenM = (pts: [number, number][]) => {
  let m = 0;
  for (let i = 1; i < pts.length; i++) m += Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
  return m;
};

interface ArtPlacement {
  /** Pen path in the local metric frame. */
  xy: [number, number][];
  heightM: number;
  widthMul: number;
  angleDeg: number;
  shift: [number, number];
  fit: number;
}

/** Street lines in the text frame (rotated so letters are upright): vertical and horizontal. */
interface TextLines {
  v: { t: number; lo: number; hi: number }[]; // sorted by t (= x of a vertical street)
  h: { t: number; lo: number; hi: number }[]; // sorted by t (= y of a horizontal street)
}
function textLinesFor(segs: XYSeg[], angleDeg: number): TextLines {
  const a = (angleDeg * Math.PI) / 180;
  const c = Math.cos(a);
  const s = Math.sin(a);
  const cosTol = Math.cos((14 * Math.PI) / 180);
  const v: TextLines['v'] = [];
  const h: TextLines['h'] = [];
  for (const g of segs) {
    const ax = g.ax * c + g.ay * s;
    const ay = -g.ax * s + g.ay * c;
    const bx = g.bx * c + g.by * s;
    const by = -g.bx * s + g.by * c;
    const ux = (bx - ax) / g.len;
    const uy = (by - ay) / g.len;
    if (Math.abs(uy) >= cosTol) v.push({ t: (ax + bx) / 2, lo: Math.min(ay, by), hi: Math.max(ay, by) });
    else if (Math.abs(ux) >= cosTol) h.push({ t: (ay + by) / 2, lo: Math.min(ax, bx), hi: Math.max(ax, bx) });
  }
  v.sort((p, q) => p.t - q.t);
  h.sort((p, q) => p.t - q.t);
  return { v, h };
}
function lowerBound(list: { t: number }[], t: number): number {
  let lo = 0;
  let hi = list.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (list[mid].t < t) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}
/** Share of [lo, hi] covered by street pieces lying within ±tol of line position `pos`. */
function lineCoverage(list: { t: number; lo: number; hi: number }[], pos: number, lo: number, hi: number, tol = 12): number {
  const span = hi - lo;
  if (span <= 1) return 1;
  const parts: [number, number][] = [];
  for (let i = lowerBound(list, pos - tol); i < list.length && list[i].t <= pos + tol; i++) {
    const a = Math.max(lo, list[i].lo);
    const b = Math.min(hi, list[i].hi);
    if (b > a) parts.push([a, b]);
  }
  parts.sort((p, q) => p[0] - q[0]);
  let covered = 0;
  let end = lo;
  for (const [a, b] of parts) {
    if (b <= end) continue;
    covered += b - Math.max(a, end);
    end = b;
  }
  return covered / span;
}

/**
 * Moves every straight stroke of the word onto the nearest street running the same way,
 * keeping stroke order (letters never collapse into each other). Strokes with no street
 * nearby stay where they are. Returns the bent path in the text frame.
 */
function bendOntoStreets(pathT: [number, number][], lines: TextLines, letterW: number, letterH: number): { pts: [number, number][]; moved: number } {
  // Positions used by vertical strokes (x) and horizontal strokes (y), with the span each needs
  const need = (axis: 0 | 1) => {
    const m = new Map<number, { lo: number; hi: number }>();
    for (let i = 1; i < pathT.length; i++) {
      const p = pathT[i - 1];
      const q = pathT[i];
      const other = 1 - axis;
      if (Math.abs(p[axis] - q[axis]) < 0.5 && Math.abs(p[other] - q[other]) > 1) {
        const key = Math.round(p[axis] * 10) / 10;
        const r = m.get(key) ?? { lo: Infinity, hi: -Infinity };
        r.lo = Math.min(r.lo, p[other], q[other]);
        r.hi = Math.max(r.hi, p[other], q[other]);
        m.set(key, r);
      }
    }
    return [...m.entries()].sort((a, b) => a[0] - b[0]).map(([pos, r]) => ({ pos, ...r }));
  };
  const assign = (needs: { pos: number; lo: number; hi: number }[], list: TextLines['v'], window: number, scale: number) => {
    // candidates per needed line: nearby street positions (clustered) + "stay put"
    const cands = needs.map((n) => {
      const out: { pos: number; cost: number }[] = [{ pos: n.pos, cost: 0.9 }];
      const seen: number[] = [];
      for (let i = lowerBound(list, n.pos - window); i < list.length && list[i].t <= n.pos + window; i++) {
        const t = list[i].t;
        if (seen.some((x) => Math.abs(x - t) < 8)) continue;
        seen.push(t);
        const cov = lineCoverage(list, t, n.lo, n.hi);
        if (cov < 0.4) continue;
        out.push({ pos: t, cost: Math.abs(t - n.pos) / scale + (1 - cov) * 0.8 });
      }
      return out.sort((a, b) => a.cost - b.cost).slice(0, 7);
    });
    // ordered DP: positions must keep their order with a minimum gap
    const n = needs.length;
    const best: number[][] = cands.map((c) => c.map(() => Infinity));
    const from: number[][] = cands.map((c) => c.map(() => -1));
    cands[0]?.forEach((c, j) => (best[0][j] = c.cost));
    for (let i = 1; i < n; i++) {
      const minGap = Math.max(20, (needs[i].pos - needs[i - 1].pos) * 0.35);
      cands[i].forEach((c, j) => {
        cands[i - 1].forEach((p, k) => {
          if (c.pos - p.pos < minGap) return;
          const v = best[i - 1][k] + c.cost;
          if (v < best[i][j]) {
            best[i][j] = v;
            from[i][j] = k;
          }
        });
      });
    }
    const map: [number, number][] = needs.map((nd) => [nd.pos, nd.pos]);
    if (n === 0) return map;
    let j = best[n - 1].indexOf(Math.min(...best[n - 1]));
    if (!Number.isFinite(best[n - 1][j])) return map;
    for (let i = n - 1; i >= 0; i--) {
      map[i] = [needs[i].pos, cands[i][j].pos];
      j = from[i][j];
    }
    return map;
  };
  const remap = (map: [number, number][], v: number) => {
    if (map.length === 0) return v;
    if (v <= map[0][0]) return v + (map[0][1] - map[0][0]);
    if (v >= map[map.length - 1][0]) return v + (map[map.length - 1][1] - map[map.length - 1][0]);
    for (let i = 1; i < map.length; i++) {
      if (v <= map[i][0]) {
        const [x0, y0] = map[i - 1];
        const [x1, y1] = map[i];
        return y0 + ((v - x0) / (x1 - x0 || 1)) * (y1 - y0);
      }
    }
    return v;
  };
  const xMap = assign(need(0), lines.v, Math.max(60, letterW * 0.6), Math.max(60, letterW));
  const yMap = assign(need(1), lines.h, Math.max(50, letterH * 0.3), Math.max(60, letterH));
  let moved = 0;
  const pts = pathT.map(([x, y]) => {
    const nx = remap(xMap, x);
    const ny = remap(yMap, y);
    moved += Math.hypot(nx - x, ny - y);
    return [nx, ny] as [number, number];
  });
  return { pts, moved: moved / Math.max(1, pathT.length) };
}

/** Places the unit pen path: start point at `origin + shift`, rotated to the grid. */
function placePath(unit: [number, number][], heightM: number, widthMul: number, angleDeg: number, shift: [number, number]): [number, number][] {
  const a = (angleDeg * Math.PI) / 180;
  const c = Math.cos(a);
  const s = Math.sin(a);
  const x0 = unit[0][0];
  const y0 = unit[0][1];
  return unit.map(([x, y]) => {
    const lx = (x - x0) * heightM * widthMul;
    const ly = (y - y0) * heightM;
    return [lx * c - ly * s + shift[0], lx * s + ly * c + shift[1]];
  });
}

/** Share (0–1) of the stroke length lying on a street that runs the same way. */
function strokeFit(grid: SegGrid, xy: [number, number][], tolM = 22): number {
  // ≤ ~220 samples per placement keeps thousands of placements fast on long routes
  const samples = sampleXY(xy, Math.max(25, polyLenM(xy) / 220));
  let hit = 0;
  for (const p of samples) {
    if (grid.nearest(p.x, p.y, tolM, p.dir)) hit += 1;
    else if (grid.nearest(p.x, p.y, tolM * 0.6)) hit += 0.35; // crossing a street at a corner
  }
  return samples.length > 0 ? hit / samples.length : 0;
}

/** Symmetric match (0–100) between the routed line and the ideal pen path. */
export function artShapeFidelity(idealXY: [number, number][], routedXY: [number, number][], heightM: number): number {
  const tol = Math.max(35, heightM * 0.12);
  const segsOf = (pts: [number, number][]): XYSeg[] => {
    const out: XYSeg[] = [];
    for (let i = 1; i < pts.length; i++) {
      const [ax, ay] = pts[i - 1];
      const [bx, by] = pts[i];
      const len = Math.hypot(bx - ax, by - ay);
      if (len < 1e-6) continue;
      out.push({ ax, ay, bx, by, ux: (bx - ax) / len, uy: (by - ay) / len, len });
    }
    return out;
  };
  const gIdeal = new SegGrid(segsOf(idealXY));
  const gRoute = new SegGrid(segsOf(routedXY));
  const frac = (from: [number, number][], grid: SegGrid) => {
    const s = sampleXY(from, 20);
    return s.filter((p) => grid.nearest(p.x, p.y, tol)).length / Math.max(1, s.length);
  };
  const coverage = frac(idealXY, gRoute); // every stroke drawn
  const precision = frac(routedXY, gIdeal); // no wandering off the letters
  return Math.round(100 * (0.55 * coverage + 0.45 * precision));
}

/** Street segments for GPS Art: Postpass first (Overpass is often down), Overpass second. */
async function fetchArtStreetSegments(
  center: LatLng,
  radiusMeters: number,
  activity: ActivityType,
  isInAirportBoundary?: (pt: [number, number]) => boolean
): Promise<RoadSegment[]> {
  const toSegs = (elements: any[]): RoadSegment[] => {
    const segments: RoadSegment[] = [];
    for (const el of elements || []) {
      if (el.type !== 'way' || !Array.isArray(el.geometry) || el.geometry.length < 2) continue;
      const tags = el.tags || {};
      if (/motorway|trunk|construction|proposed/.test(tags.highway || '')) continue;
      if (/parking_aisle|driveway|drive-through/.test(tags.service || '')) continue;
      // Art follows every street the router will use: avenues (primary / secondary) included,
      // since runs use their sidewalks. Only freeways, and dirt for road bikes, are out.
      const cls = classifyOsmWayTags(tags);
      if (cls.isMotorwayOrTrunk) continue;
      if ((activity === 'road_bike' || activity === 'bike') && cls.isUnpaved) continue;
      if (cls.isSidewalk && activity !== 'hike') continue;
      for (let i = 0; i < el.geometry.length - 1; i++) {
        const a: [number, number] = [el.geometry[i].lat, el.geometry[i].lon];
        const b: [number, number] = [el.geometry[i + 1].lat, el.geometry[i + 1].lon];
        if (isInAirportBoundary && (isInAirportBoundary(a) || isInAirportBoundary(b))) continue;
        segments.push({ a, b });
      }
    }
    return segments;
  };
  const env = postpassEnvelope(center, radiusMeters / 1000);
  const sql = `SELECT osm_type, osm_id, jsonb_build_object('highway', tags->>'highway', 'service', tags->>'service',
    'footway', tags->>'footway', 'foot', tags->>'foot', 'bicycle', tags->>'bicycle', 'access', tags->>'access',
    'surface', tags->>'surface', 'sidewalk', tags->>'sidewalk', 'name', tags->>'name') AS tags,
  ST_SimplifyPreserveTopology(geom, 0.00001) AS geom
FROM postpass_line
WHERE geom && ${env} AND tags->>'highway' IN ('primary','primary_link','secondary','secondary_link','tertiary',
  'tertiary_link','unclassified','residential','living_street','pedestrian','service','footway','path','cycleway','track')
LIMIT 15000`;
  const fc = await queryPostpass(sql, { timeoutMs: 12000 });
  const fromPostpass = fc ? toSegs(postpassToOverpassElements(fc)) : [];
  // No Overpass fallback while planning (update 20): the public servers are at capacity, and
  // waiting out their timeouts only delays the art. Without street data the art is still routed.
  return fromPostpass;
}

/**
 * Generates GPS Art that is a real, rideable / runnable route along streets.
 */
export async function generateRoadGpsArtRoute(params: {
  start: LatLng;
  text: string;
  targetDistanceKm: number;
  activity: ActivityType;
  budget: RoutingBudget;
  routeWaypointsFn: (waypoints: [number, number][]) => Promise<GpsArtRouteCandidateResult | null>;
  isInAirportBoundary?: (pt: [number, number]) => boolean;
  preloadedSegments?: RoadSegment[];
  variantIndex?: number;
}): Promise<GpsArtResult> {
  const { start, text, targetDistanceKm, activity, budget, routeWaypointsFn, isInAirportBoundary, preloadedSegments } = params;
  const variantIndex = params.variantIndex ?? 0;
  const distTolerance = distanceToleranceFraction(targetDistanceKm);
  const pen = buildArtPenPath(text);
  const unitLen = polyLenM(pen.pts); // in letter heights
  const unitWidth = Math.max(...pen.pts.map((p) => p[0])) - Math.min(...pen.pts.map((p) => p[0]));
  // Routed GPS art runs ~12% longer than the pen path (corners, snapping)
  let heightM = (targetDistanceKm * 1000) / (unitLen * 1.12);

  budget.onStatus?.('Reading the street grid for GPS Art…');
  const radiusM = Math.min(6000, Math.max(900, heightM * Math.max(unitWidth, 1) + 600));
  const segments = preloadedSegments ?? (await fetchArtStreetSegments(start, radiusM, activity, isInAirportBoundary));
  const frame = makeFrame(start);
  const xySegs: XYSeg[] = [];
  for (const s of segments) {
    const [ax, ay] = toXY(frame, s.a);
    const [bx, by] = toXY(frame, s.b);
    const len = Math.hypot(bx - ax, by - ay);
    if (len < 3) continue;
    xySegs.push({ ax, ay, bx, by, ux: (bx - ax) / len, uy: (by - ay) / len, len });
  }
  const grid = new SegGrid(xySegs);
  const hasStreets = grid.count > 20;
  const gridAngle = hasStreets ? measureDominantGridBearingDeg(segments) : 0;

  // Street lines per text angle (cached)
  const linesCache = new Map<number, TextLines>();
  const linesFor = (angleDeg: number) => {
    let l = linesCache.get(angleDeg);
    if (!l) {
      l = textLinesFor(xySegs, angleDeg);
      linesCache.set(angleDeg, l);
    }
    return l;
  };
  /** Pen path laid out at height h, bent onto the streets, in the local metric frame. */
  const layout = (h: number, widthMul: number, angleDeg: number, shift: [number, number]) => {
    const a = (angleDeg * Math.PI) / 180;
    const c = Math.cos(a);
    const sn = Math.sin(a);
    const sT: [number, number] = [shift[0] * c + shift[1] * sn, -shift[0] * sn + shift[1] * c];
    const x0 = pen.pts[0][0];
    const y0 = pen.pts[0][1];
    const pathT = pen.pts.map(([x, y]) => [(x - x0) * h * widthMul + sT[0], (y - y0) * h + sT[1]] as [number, number]);
    const bent = hasStreets ? bendOntoStreets(pathT, linesFor(angleDeg), h * widthMul * LETTER_WIDTH, h) : { pts: pathT, moved: 0 };
    const xy = bent.pts.map(([tx, ty]) => [tx * c - ty * sn, tx * sn + ty * c] as [number, number]);
    return { xy, moved: bent.moved };
  };

  /**
   * Local search (no routing): offsets, sizes and letter widths, each bent onto the streets and
   * scored on how much of it runs along streets, how close its length is to `wantPenM`, and how
   * near the pin it starts.
   */
  const searchPlacements = (wantPenM: number, around: [number, number], angles: number[], span: number, hBase: number): ArtPlacement[] => {
    const found: ArtPlacement[] = [];
    const step = Math.max(25, Math.min(60, hBase / 7));
    for (const angleDeg of angles) {
      const a = (angleDeg * Math.PI) / 180;
      const ex: [number, number] = [Math.cos(a), Math.sin(a)];
      const ey: [number, number] = [-Math.sin(a), Math.cos(a)];
      for (const hMul of [0.75, 0.85, 0.95, 1.05, 1.15, 1.3]) {
        for (const widthMul of [0.8, 1, 1.25]) {
          const h = (hBase * hMul) / Math.sqrt(widthMul * 0.5 + 0.5);
          for (let i = -span; i <= span; i++) {
            for (let k = -span; k <= span; k++) {
              const shift: [number, number] = [
                around[0] + (i * ex[0] + k * ey[0]) * step,
                around[1] + (i * ex[1] + k * ey[1]) * step,
              ];
              const { xy, moved } = layout(h, widthMul, angleDeg, shift);
              const fit = hasStreets ? strokeFit(grid, xy) : 0.5;
              const lenErr = Math.abs(polyLenM(xy) - wantPenM) / wantPenM;
              const score =
                fit -
                Math.max(0, lenErr - distTolerance * 0.5) * 2.5 -
                Math.hypot(shift[0], shift[1]) / 2500 -
                Math.min(0.2, moved / (h * 4));
              found.push({ xy, heightM: h, widthMul, angleDeg, shift, fit: score });
            }
          }
        }
      }
    }
    return found.sort((x, y) => y.fit - x.fit);
  };

  // Diverse top placements; Regenerate picks the next one
  const pickDiverse = (list: ArtPlacement[], n: number) => {
    const out: ArtPlacement[] = [];
    for (const p of list) {
      if (out.every((q) => Math.hypot(q.shift[0] - p.shift[0], q.shift[1] - p.shift[1]) > 120 || Math.abs(q.widthMul - p.widthMul) > 0.1)) {
        out.push(p);
      }
      if (out.length >= n) break;
    }
    return out;
  };

  budget.onStatus?.('Fitting the letters onto the streets…');
  const angles = hasStreets ? [gridAngle] : [0];
  // Routed art runs a few % longer than the pen path (corners, street snapping)
  let routeFactor = 1.06;
  const top = pickDiverse(searchPlacements((targetDistanceKm * 1000) / routeFactor, [0, 0], angles, 4, heightM), 4);
  const rotateBy = top.length > 0 ? variantIndex % top.length : 0;
  const ordered = [...top.slice(rotateBy), ...top.slice(0, rotateBy)];

  /** Waypoints that pin the router to the strokes: dense samples snapped onto parallel streets. */
  const waypointsFor = (pl: ArtPlacement): [number, number][] => {
    const L = polyLenM(pl.xy);
    let step = Math.max(45, L / 90);
    let wps: [number, number][] = [];
    for (let tries = 0; tries < 4; tries++) {
      wps = [];
      for (const p of sampleXY(pl.xy, step)) {
        const snap = hasStreets
          ? grid.nearest(p.x, p.y, 30, p.dir) ?? (p.vertex ? grid.nearest(p.x, p.y, 40) : null)
          : null;
        if (!snap && hasStreets && !p.vertex) continue; // nothing along this stroke here: let the router bridge it
        const q: [number, number] = snap ? [snap.px, snap.py] : [p.x, p.y];
        const last = wps[wps.length - 1];
        if (last) {
          const lq = toXY(frame, last);
          if (Math.hypot(lq[0] - q[0], lq[1] - q[1]) < 12) continue;
        }
        wps.push(toLL(frame, q));
      }
      if (wps.length <= 98) break;
      step *= 1.3;
    }
    return wps;
  };

  interface Evaluated {
    pl: ArtPlacement;
    routed: GpsArtRouteCandidateResult;
    fidelity: number;
    distErr: number;
    safe: boolean;
  }
  const evaluated: Evaluated[] = [];
  const evaluate = async (pl: ArtPlacement): Promise<Evaluated | null> => {
    if (budget.used >= budget.maxCalls) return null;
    const wps = waypointsFor(pl);
    if (wps.length < 2) return null;
    const routed = await routeWaypointsFn(wps);
    if (!routed || routed.coordinates.length < 4 || routed.hasProhibitedRamps || routed.hasAirportProximity) return null;
    const fidelity = artShapeFidelity(pl.xy, routed.coordinates.map((c) => toXY(frame, c)), pl.heightM);
    const ev: Evaluated = {
      pl,
      routed,
      fidelity,
      distErr: Math.abs(routed.distanceKm - targetDistanceKm) / Math.max(0.2, targetDistanceKm),
      safe: !routed.hasHighSpeedRoad && !(activity === 'road_bike' && routed.hasUnpavedTrail),
    };
    evaluated.push(ev);
    return ev;
  };
  const rank = (e: Evaluated) => e.fidelity - Math.max(0, e.distErr - distTolerance) * 150 - (e.safe ? 0 : 40);

  for (let i = 0; i < Math.min(2, ordered.length); i++) {
    budget.onStatus?.(`Routing GPS Art ${i + 1} of ${Math.min(2, ordered.length)}…`);
    await evaluate(ordered[i]);
  }
  if (evaluated.length === 0) {
    throw new Error(
      'No street-following GPS Art route could be built here. Try another distance, or move the pin onto a connected street grid.'
    );
  }
  let winner = [...evaluated].sort((a, b) => rank(b) - rank(a))[0];

  // Recalibrate until the routed distance lands on the target: learn this area's routed/pen
  // ratio, then re-fit near the winner for the corrected pen length
  for (let tune = 0; tune < 3 && winner.distErr > distTolerance && budget.used < budget.maxCalls; tune++) {
    budget.onStatus?.('Calibrating GPS Art distance…');
    routeFactor = Math.max(0.9, Math.min(1.6, (winner.routed.distanceKm * 1000) / Math.max(1, polyLenM(winner.pl.xy))));
    const wantPenM = (targetDistanceKm * 1000) / routeFactor;
    const refit = searchPlacements(wantPenM, winner.pl.shift, [winner.pl.angleDeg], 2, winner.pl.heightM * (wantPenM / Math.max(1, polyLenM(winner.pl.xy))));
    const next = refit.find((p) => Math.abs(polyLenM(p.xy) - wantPenM) / wantPenM <= distTolerance * 0.7) ?? refit[0];
    if (!next) break;
    const ev = await evaluate(next);
    if (!ev) break;
    if (rank(ev) > rank(winner) || (ev.distErr < winner.distErr && ev.fidelity >= winner.fidelity - 8)) winner = ev;
  }

  const startCoord = winner.routed.coordinates[0];
  return {
    coordinates: winner.routed.coordinates,
    confidenceScore: Math.max(5, Math.min(99, winner.fidelity)),
    safeCrossings: winner.routed.safeCrossings,
    adjustedStart: startCoord ? { lat: startCoord[0], lng: startCoord[1] } : start,
    safetyFallbackUsed: !winner.safe,
    routeNodeIds: winner.routed.routeNodeIds,
    terrainFocus: winner.routed.audit?.terrainFocus,
    surfaceType: winner.routed.audit?.surfaceType,
  };
}
