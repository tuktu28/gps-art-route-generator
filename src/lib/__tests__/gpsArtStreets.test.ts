import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildArtPenPath, generateRoadGpsArtRoute, GpsArtRouteCandidateResult } from '../gpsArtEngine';
import { createRoutingBudget, resetThrottleForTests } from '../net/throttle';
import { resetPostpassForTests } from '../net/postpass';

// Upper East Side-like grid: avenues every 270 m, streets every 80 m, rotated 29° (as in Manhattan)
const START = { lat: 40.7696, lng: -73.959 };
const ROT = (29 * Math.PI) / 180;
const mLat = 111132;
const mLng = 111320 * Math.cos((START.lat * Math.PI) / 180);
const AVE = 270;
const ST = 80;
// grid frame (u along streets, v along avenues) <-> lat/lng
const toLL = (u: number, v: number): [number, number] => {
  const x = u * Math.cos(ROT) - v * Math.sin(ROT);
  const y = u * Math.sin(ROT) + v * Math.cos(ROT);
  return [START.lat + y / mLat, START.lng + x / mLng];
};
const toUV = (p: [number, number]): [number, number] => {
  const x = (p[1] - START.lng) * mLng;
  const y = (p[0] - START.lat) * mLat;
  return [x * Math.cos(ROT) + y * Math.sin(ROT), -x * Math.sin(ROT) + y * Math.cos(ROT)];
};

function gridLinesAsPostpass() {
  const feats: any[] = [];
  let id = 1;
  for (let k = -40; k <= 40; k++) {
    const v = k * ST; // street (runs along u)
    feats.push({
      type: 'Feature',
      properties: { osm_type: 'W', osm_id: id++, tags: { highway: 'residential', name: `E ${k + 80}th St` } },
      geometry: { type: 'LineString', coordinates: [toLL(-3300, v), toLL(3300, v)].map(([la, ln]) => [ln, la]) },
    });
  }
  for (let k = -12; k <= 12; k++) {
    const u = k * AVE; // avenue (runs along v)
    feats.push({
      type: 'Feature',
      properties: { osm_type: 'W', osm_id: id++, tags: { highway: 'secondary', name: `Ave ${k}` } },
      geometry: { type: 'LineString', coordinates: [toLL(u, -3300), toLL(u, 3300)].map(([la, ln]) => [ln, la]) },
    });
  }
  return { type: 'FeatureCollection', features: feats };
}

/** Router that can only use the grid: snaps each waypoint to its nearest line, L-shaped legs. */
async function gridRouter(waypoints: [number, number][]): Promise<GpsArtRouteCandidateResult> {
  const snap = (p: [number, number]) => {
    const [u, v] = toUV(p);
    const dS = Math.abs(v - Math.round(v / ST) * ST);
    const dA = Math.abs(u - Math.round(u / AVE) * AVE);
    return dS <= dA
      ? { u, v: Math.round(v / ST) * ST, on: 'S' as const }
      : { u: Math.round(u / AVE) * AVE, v, on: 'A' as const };
  };
  const path: [number, number][] = [];
  const push = (u: number, v: number) => {
    const last = path[path.length - 1];
    if (!last || Math.hypot(last[0] - u, last[1] - v) > 0.5) path.push([u, v]);
  };
  const line = (u1: number, v1: number, u2: number, v2: number) => {
    const n = Math.max(1, Math.round(Math.hypot(u2 - u1, v2 - v1) / 20));
    for (let i = 1; i <= n; i++) push(u1 + ((u2 - u1) * i) / n, v1 + ((v2 - v1) * i) / n);
  };
  let a = snap(waypoints[0]);
  push(a.u, a.v);
  for (let i = 1; i < waypoints.length; i++) {
    const b = snap(waypoints[i]);
    if (a.on === 'S' && b.on === 'S') {
      if (a.v === b.v) line(a.u, a.v, b.u, b.v);
      else {
        const uc = Math.round((a.u + b.u) / 2 / AVE) * AVE;
        line(a.u, a.v, uc, a.v);
        line(uc, a.v, uc, b.v);
        line(uc, b.v, b.u, b.v);
      }
    } else if (a.on === 'A' && b.on === 'A') {
      if (a.u === b.u) line(a.u, a.v, b.u, b.v);
      else {
        const vc = Math.round((a.v + b.v) / 2 / ST) * ST;
        line(a.u, a.v, a.u, vc);
        line(a.u, vc, b.u, vc);
        line(b.u, vc, b.u, b.v);
      }
    } else if (a.on === 'S') {
      line(a.u, a.v, b.u, a.v);
      line(b.u, a.v, b.u, b.v);
    } else {
      line(a.u, a.v, a.u, b.v);
      line(a.u, b.v, b.u, b.v);
    }
    a = b;
  }
  const coords = path.map(([u, v]) => toLL(u, v));
  let m = 0;
  for (let i = 1; i < path.length; i++) m += Math.hypot(path[i][0] - path[i - 1][0], path[i][1] - path[i - 1][1]);
  return {
    coordinates: coords,
    distanceKm: m / 1000,
    safeCrossings: [],
    hasProhibitedRamps: false,
    hasHighSpeedRoad: false,
    hasUnpavedTrail: false,
    hasAirportProximity: false,
  };
}

/**
 * Independent legibility check: fit the ideal word to the route's bounding box (in the grid's
 * own frame) and measure how much of each lies on the other. 1 = perfect.
 */
function legibility(word: string, coords: [number, number][]): number {
  const uv = coords.map(toUV);
  const us = uv.map((p) => p[0]);
  const vs = uv.map((p) => p[1]);
  const [u0, u1, v0, v1] = [Math.min(...us), Math.max(...us), Math.min(...vs), Math.max(...vs)];
  const H = v1 - v0;
  const pen = buildArtPenPath(word).pts;
  const px = pen.map((p) => p[0]);
  const pw = Math.max(...px) - Math.min(...px);
  const ideal = pen.map(([x, y]) => [u0 + ((x - Math.min(...px)) / pw) * (u1 - u0), v0 + y * H] as [number, number]);
  const sample = (pts: [number, number][]) => {
    const out: [number, number][] = [];
    for (let i = 1; i < pts.length; i++) {
      const n = Math.max(1, Math.round(Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]) / 15));
      for (let k = 0; k < n; k++) out.push([pts[i - 1][0] + ((pts[i][0] - pts[i - 1][0]) * k) / n, pts[i - 1][1] + ((pts[i][1] - pts[i - 1][1]) * k) / n]);
    }
    return out;
  };
  const a = sample(ideal);
  const b = sample(uv);
  const tol = Math.max(30, H * 0.08);
  const near = (p: [number, number], set: [number, number][]) => set.some((q) => Math.hypot(p[0] - q[0], p[1] - q[1]) <= tol);
  const cov = a.filter((p) => near(p, b)).length / a.length;
  const prec = b.filter((p) => near(p, a)).length / b.length;
  return (cov + prec) / 2;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  resetThrottleForTests();
  resetPostpassForTests();
});

describe('GPS Art on a real street grid (Manhattan-like, rotated 29°), Overpass down', () => {
  for (const [word, km] of [
    ['RUN', 8.05],
    ['HI', 5],
    ['GO', 6],
  ] as [string, number][]) {
    it(`"${word}" at ${km} km is a legible, street-following route on distance`, async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      vi.stubGlobal(
        'fetch',
        vi.fn(async (input: string | URL) => {
          const url = String(input);
          if (url.includes('postpass')) {
            return new Response(JSON.stringify(gridLinesAsPostpass()), { status: 200, headers: { 'Content-Type': 'application/json' } });
          }
          return new Response('down', { status: 503 });
        })
      );
      const budget = createRoutingBudget(12);
      const res = await generateRoadGpsArtRoute({
        start: START,
        text: word,
        targetDistanceKm: km,
        activity: 'run',
        budget,
        routeWaypointsFn: async (w) => {
          budget.used++;
          return gridRouter(w);
        },
      });
      let m = 0;
      for (let i = 1; i < res.coordinates.length; i++) {
        const a = toUV(res.coordinates[i - 1]);
        const b = toUV(res.coordinates[i]);
        m += Math.hypot(a[0] - b[0], a[1] - b[1]);
      }
      expect(Math.abs(m / 1000 - km) / km).toBeLessThanOrEqual(0.1);
      const leg = legibility(word, res.coordinates);
      expect(leg).toBeGreaterThan(0.75);
    }, 120000);
  }
});

describe('Pen path', () => {
  it('RUN is one continuous path joined on the baseline', () => {
    const { pts } = buildArtPenPath('RUN');
    expect(pts[0]).toEqual([0, 0]);
    for (let i = 1; i < pts.length; i++) {
      // no long diagonal jumps between letters (connectors are short and level)
      const dx = Math.abs(pts[i][0] - pts[i - 1][0]);
      const dy = Math.abs(pts[i][1] - pts[i - 1][1]);
      expect(dx > 0.4 && dy > 0.4 && dx > 0.8).toBe(false);
    }
  });
  it('every letter and digit has a glyph', () => {
    for (const c of 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789') {
      expect(buildArtPenPath(c).pts.length).toBeGreaterThan(1);
    }
  });
});
