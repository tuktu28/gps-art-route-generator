/**
 * Trail-network planner (update 22) for Hike and Mountain Bike.
 *
 * The street router (OSRM foot / bike profile) always takes the shortest way between two
 * waypoints, and in most towns that is a residential street, not the trail beside it. So hikes
 * and rides that were aimed at trails kept dropping onto streets, and a pin at a trailhead often
 * got "couldn't build a loop on trails".
 *
 * This planner builds a small graph from the trail lines already downloaded for the area
 * (Postpass: OSM paths / tracks / bridleways / MTB trails) and searches it locally:
 *   - every route stays on mapped trail lines (no street routing once on the network),
 *   - it needs no routing requests, so it is instant and costs nothing,
 *   - Regenerate gets real variety (random corner choice from a seed per click).
 * Only the pin → nearest trail connection (if the pin isn't on a trail) uses the street router.
 */

export type Pt = [number, number];

export interface TrailLine {
  coords: Pt[];
  /** Cost multiplier (1 = preferred trail, > 1 = less wanted connector). */
  cost?: number;
  /** One-way (road bike on one-way streets): only in the direction of coords. */
  oneway?: boolean;
  /** Extra cost (metres-equivalent) at each END node of this line's pieces, set per node later. */
}

interface Edge {
  a: number;
  b: number;
  lenM: number;
  cost: number;
  coords: Pt[];
  /** Only a → b may be used. */
  oneway?: boolean;
  /** Extra cost added once when this edge is used (e.g. an unsignalized busy crossing at an end). */
  extra?: number;
}

export interface TrailGraph {
  nodes: Pt[];
  edges: Edge[];
  adj: { to: number; edge: number }[][];
}

const R = 6371000;
export function distM(a: Pt, b: Pt): number {
  const dLat = ((b[0] - a[0]) * Math.PI) / 180;
  const dLng = ((b[1] - a[1]) * Math.PI) / 180;
  const la = (a[0] * Math.PI) / 180;
  const lb = (b[0] * Math.PI) / 180;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(la) * Math.cos(lb) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}
function lineLenM(c: Pt[]): number {
  let s = 0;
  for (let i = 1; i < c.length; i++) s += distM(c[i - 1], c[i]);
  return s;
}
/** Projection of p on segment a–b: [t in 0..1, point, distance m]. */
function projectOnSeg(p: Pt, a: Pt, b: Pt): { t: number; q: Pt; d: number } {
  const kx = Math.cos((p[0] * Math.PI) / 180);
  const ax = a[1] * kx;
  const ay = a[0];
  const bx = b[1] * kx;
  const by = b[0];
  const px = p[1] * kx;
  const py = p[0];
  const dx = bx - ax;
  const dy = by - ay;
  const l2 = dx * dx + dy * dy;
  let t = l2 > 0 ? ((px - ax) * dx + (py - ay) * dy) / l2 : 0;
  t = Math.max(0, Math.min(1, t));
  const q: Pt = [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
  return { t, q, d: distM(p, q) };
}

const keyOf = (p: Pt) => `${p[0].toFixed(6)},${p[1].toFixed(6)}`;

/** Grid of segments (cell ≈ 60 m) for snapping. */
class SegIndex {
  private cells = new Map<string, { line: number; seg: number }[]>();
  constructor(private lines: Pt[][], private cellDeg = 0.0006) {
    lines.forEach((l, li) => {
      for (let i = 1; i < l.length; i++) {
        for (const k of this.cellsFor(l[i - 1], l[i])) {
          let arr = this.cells.get(k);
          if (!arr) this.cells.set(k, (arr = []));
          arr.push({ line: li, seg: i - 1 });
        }
      }
    });
  }
  private cellsFor(a: Pt, b: Pt): string[] {
    const out: string[] = [];
    const y0 = Math.floor(Math.min(a[0], b[0]) / this.cellDeg);
    const y1 = Math.floor(Math.max(a[0], b[0]) / this.cellDeg);
    const x0 = Math.floor(Math.min(a[1], b[1]) / this.cellDeg);
    const x1 = Math.floor(Math.max(a[1], b[1]) / this.cellDeg);
    if ((y1 - y0 + 1) * (x1 - x0 + 1) > 400) return [`${y0}:${x0}`];
    for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) out.push(`${y}:${x}`);
    return out;
  }
  near(p: Pt): { line: number; seg: number }[] {
    const y = Math.floor(p[0] / this.cellDeg);
    const x = Math.floor(p[1] / this.cellDeg);
    const out: { line: number; seg: number }[] = [];
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) out.push(...(this.cells.get(`${y + dy}:${x + dx}`) ?? []));
    return out;
  }
  segPts(h: { line: number; seg: number }): [Pt, Pt] {
    const l = this.lines[h.line];
    return [l[h.seg], l[h.seg + 1]];
  }
}

/**
 * Builds the graph. Lines that share a vertex join there; a line END within `snapM` of another
 * line (the data is simplified, so a T-junction vertex can be missing) is joined onto it.
 */
export function buildTrailGraph(input: TrailLine[], snapM = 8): TrailGraph {
  const lines = input
    .filter((l) => l.coords.length >= 2)
    .map((l) => ({ coords: l.coords.slice(), cost: l.cost ?? 1, oneway: !!l.oneway }));
  // 1. snap dangling ends onto nearby lines (insert a vertex there)
  const idx = new SegIndex(lines.map((l) => l.coords));
  const counts = new Map<string, number>();
  for (const l of lines) for (const p of l.coords) counts.set(keyOf(p), (counts.get(keyOf(p)) ?? 0) + 1);
  const inserts = new Map<number, { seg: number; t: number; q: Pt }[]>();
  lines.forEach((l, li) => {
    for (const endIdx of [0, l.coords.length - 1]) {
      const p = l.coords[endIdx];
      if ((counts.get(keyOf(p)) ?? 0) > 1) continue; // already joined
      let best: { line: number; seg: number; t: number; q: Pt; d: number } | null = null;
      for (const h of idx.near(p)) {
        if (h.line === li) continue;
        const [a, b] = idx.segPts(h);
        const pr = projectOnSeg(p, a, b);
        if (pr.d <= snapM && (!best || pr.d < best.d)) best = { ...h, ...pr };
      }
      if (!best) continue;
      // snap to an existing vertex when the projection is at a segment end
      const [a, b] = idx.segPts(best);
      const q = best.t < 0.02 ? a : best.t > 0.98 ? b : best.q;
      l.coords[endIdx] = q;
      if (q !== a && q !== b) {
        let arr = inserts.get(best.line);
        if (!arr) inserts.set(best.line, (arr = []));
        arr.push({ seg: best.seg, t: best.t, q });
      }
    }
  });
  for (const [li, arr] of inserts) {
    const c = lines[li].coords;
    arr.sort((x, y) => y.seg - x.seg || y.t - x.t); // back to front so indices stay valid
    for (const ins of arr) c.splice(ins.seg + 1, 0, ins.q);
  }
  // 2. graph nodes = line ends + vertices used by more than one line
  const use = new Map<string, number>();
  for (const l of lines) {
    const seen = new Set<string>();
    for (const p of l.coords) {
      const k = keyOf(p);
      if (seen.has(k)) continue;
      seen.add(k);
      use.set(k, (use.get(k) ?? 0) + 1);
    }
  }
  const nodeIdx = new Map<string, number>();
  const nodes: Pt[] = [];
  const nodeFor = (p: Pt) => {
    const k = keyOf(p);
    let i = nodeIdx.get(k);
    if (i === undefined) {
      i = nodes.length;
      nodes.push(p);
      nodeIdx.set(k, i);
    }
    return i;
  };
  const edges: Edge[] = [];
  for (const l of lines) {
    let startI = 0;
    for (let i = 1; i < l.coords.length; i++) {
      const isNode = i === l.coords.length - 1 || (use.get(keyOf(l.coords[i])) ?? 0) > 1;
      if (!isNode) continue;
      const piece = l.coords.slice(startI, i + 1);
      const a = nodeFor(piece[0]);
      const b = nodeFor(piece[piece.length - 1]);
      const lenM = lineLenM(piece);
      if (a !== b && lenM > 0.5) edges.push({ a, b, lenM, cost: l.cost, coords: piece, oneway: l.oneway || undefined });
      startI = i;
    }
  }
  const adj: { to: number; edge: number }[][] = nodes.map(() => []);
  edges.forEach((e, i) => {
    adj[e.a].push({ to: e.b, edge: i });
    if (!e.oneway) adj[e.b].push({ to: e.a, edge: i });
  });
  return { nodes, edges, adj };
}

/** Binary-heap Dijkstra. `penalty` multiplies the cost of edges already used by the route. */
function dijkstra(g: TrailGraph, src: number, penalty?: Map<number, number>, maxM = Infinity) {
  const n = g.nodes.length;
  const dist = new Float64Array(n).fill(Infinity); // weighted
  const len = new Float64Array(n).fill(Infinity); // real metres along the chosen path
  const prevEdge = new Int32Array(n).fill(-1);
  const heap: number[] = [];
  const hd: number[] = [];
  const push = (v: number, d: number) => {
    heap.push(v);
    hd.push(d);
    let i = heap.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (hd[p] <= hd[i]) break;
      [heap[p], heap[i]] = [heap[i], heap[p]];
      [hd[p], hd[i]] = [hd[i], hd[p]];
      i = p;
    }
  };
  const pop = (): [number, number] => {
    const v = heap[0];
    const d = hd[0];
    const lv = heap.pop()!;
    const ld = hd.pop()!;
    if (heap.length > 0) {
      heap[0] = lv;
      hd[0] = ld;
      let i = 0;
      for (;;) {
        const l = 2 * i + 1;
        const r = l + 1;
        let m = i;
        if (l < heap.length && hd[l] < hd[m]) m = l;
        if (r < heap.length && hd[r] < hd[m]) m = r;
        if (m === i) break;
        [heap[m], heap[i]] = [heap[i], heap[m]];
        [hd[m], hd[i]] = [hd[i], hd[m]];
        i = m;
      }
    }
    return [v, d];
  };
  dist[src] = 0;
  len[src] = 0;
  push(src, 0);
  while (heap.length > 0) {
    const [v, d] = pop();
    if (d > dist[v] || len[v] > maxM) continue;
    for (const { to, edge } of g.adj[v]) {
      const e = g.edges[edge];
      const w = (e.lenM * e.cost + (e.extra ?? 0)) * (penalty?.get(edge) ?? 1);
      if (d + w < dist[to]) {
        dist[to] = d + w;
        len[to] = len[v] + e.lenM;
        prevEdge[to] = edge;
        push(to, d + w);
      }
    }
  }
  return { dist, len, prevEdge };
}

/** Edge list of the path src → dst from a Dijkstra run (null if unreachable). */
function pathEdges(g: TrailGraph, prevEdge: Int32Array, src: number, dst: number): number[] | null {
  if (src === dst) return [];
  const out: number[] = [];
  let v = dst;
  let guard = 0;
  while (v !== src) {
    const e = prevEdge[v];
    if (e < 0 || guard++ > g.edges.length) return null;
    out.push(e);
    const ed = g.edges[e];
    v = ed.a === v ? ed.b : ed.a;
  }
  return out.reverse();
}

/** Coordinates of walking the edges in order starting at node `from`. */
function edgesToCoords(g: TrailGraph, from: number, edges: number[]): Pt[] {
  const out: Pt[] = [g.nodes[from]];
  let v = from;
  for (const ei of edges) {
    const e = g.edges[ei];
    const fwd = e.a === v;
    const c = fwd ? e.coords : [...e.coords].reverse();
    for (let i = 1; i < c.length; i++) out.push(c[i]);
    v = fwd ? e.b : e.a;
  }
  return out;
}

/** Nearest graph node to p (and its distance, m). */
export function nearestNode(g: TrailGraph, p: Pt): { node: number; d: number } | null {
  let best = -1;
  let bd = Infinity;
  for (let i = 0; i < g.nodes.length; i++) {
    const d = distM(p, g.nodes[i]);
    if (d < bd) {
      bd = d;
      best = i;
    }
  }
  return best < 0 ? null : { node: best, d: bd };
}

/** Nearest point ON a trail line to p: the edge, the split point, and its distance (m). */
export function nearestOnNetwork(g: TrailGraph, p: Pt): { edge: number; seg: number; q: Pt; d: number } | null {
  let best: { edge: number; seg: number; q: Pt; d: number } | null = null;
  g.edges.forEach((e, ei) => {
    for (let i = 1; i < e.coords.length; i++) {
      const pr = projectOnSeg(p, e.coords[i - 1], e.coords[i]);
      if (!best || pr.d < best.d) best = { edge: ei, seg: i - 1, q: pr.q, d: pr.d };
    }
  });
  return best;
}

/** Splits an edge at q (on segment seg) so the network has a node exactly there. Returns it. */
export function insertNodeOnEdge(g: TrailGraph, edge: number, seg: number, q: Pt): number {
  const e = g.edges[edge];
  if (distM(q, g.nodes[e.a]) < 3) return e.a;
  if (distM(q, g.nodes[e.b]) < 3) return e.b;
  const n = g.nodes.length;
  g.nodes.push(q);
  g.adj.push([]);
  const c1 = [...e.coords.slice(0, seg + 1), q];
  const c2 = [q, ...e.coords.slice(seg + 1)];
  // replace e with a–n, add n–b
  const e2: Edge = { a: n, b: e.b, lenM: lineLenM(c2), cost: e.cost, coords: c2, oneway: e.oneway, extra: e.extra };
  g.adj[e.b] = g.adj[e.b].map((x) => (x.edge === edge ? { to: n, edge: g.edges.length } : x));
  g.edges[edge] = { a: e.a, b: n, lenM: lineLenM(c1), cost: e.cost, coords: c1, oneway: e.oneway, extra: e.extra };
  g.adj[e.a] = g.adj[e.a].map((x) => (x.edge === edge ? { to: n, edge } : x));
  if (!e.oneway) g.adj[n].push({ to: e.a, edge });
  g.adj[n].push({ to: e.b, edge: g.edges.length });
  g.edges.push(e2);
  return n;
}

export interface TrailPlan {
  coords: Pt[];
  lengthM: number;
  /** Share of the length walked twice (out & back sections inside a loop). */
  retraceShare: number;
}

function retraceShareOf(g: TrailGraph, edges: number[]): number {
  const seen = new Map<number, number>();
  for (const e of edges) seen.set(e, (seen.get(e) ?? 0) + 1);
  let total = 0;
  let twice = 0;
  for (const [e, k] of seen) {
    total += g.edges[e].lenM * k;
    if (k > 1) twice += g.edges[e].lenM * k;
  }
  return total > 0 ? twice / total : 0;
}

/** Bearing (deg) from a to b. */
function bearing(a: Pt, b: Pt): number {
  const kx = Math.cos((a[0] * Math.PI) / 180);
  return ((Math.atan2((b[1] - a[1]) * kx, b[0] - a[0]) * 180) / Math.PI + 360) % 360;
}

/**
 * Loop on the trail network from node s, about targetM long. Tries corner pairs A, B (picked
 * with `rand`, so each Regenerate differs) and keeps the loop closest to the distance with the
 * least retracing. Out-and-back stretches are allowed (trail networks have dead ends) but
 * cost extra.
 */
export function planTrailLoop(
  g: TrailGraph,
  s: number,
  targetM: number,
  rand: () => number,
  avoid: (coords: Pt[]) => boolean = () => false,
  tries = 28
): TrailPlan | null {
  const base = dijkstra(g, s, undefined, targetM);
  const reach: number[] = [];
  for (let i = 0; i < g.nodes.length; i++) if (base.len[i] >= targetM * 0.15 && base.len[i] <= targetM * 0.45) reach.push(i);
  if (reach.length === 0) return null;
  // spread the corner choices around the compass: bucket by bearing, pick buckets in random order
  const buckets = new Map<number, number[]>();
  for (const i of reach) {
    const b = Math.floor(bearing(g.nodes[s], g.nodes[i]) / 45);
    let arr = buckets.get(b);
    if (!arr) buckets.set(b, (arr = []));
    arr.push(i);
  }
  const bucketKeys = [...buckets.keys()].sort(() => rand() - 0.5);
  let best: (TrailPlan & { score: number }) | null = null;
  for (let t = 0; t < tries; t++) {
    const arr = buckets.get(bucketKeys[t % bucketKeys.length])!;
    const A = arr[Math.floor(rand() * arr.length)];
    const p1 = pathEdges(g, base.prevEdge, s, A);
    if (!p1) continue;
    const pen = new Map<number, number>();
    for (const e of p1) pen.set(e, 4);
    const fromA = dijkstra(g, A, pen, targetM);
    // B: so that s→A + A→B + B→s ≈ target
    const want = targetM - base.len[A];
    const bs: { i: number; err: number }[] = [];
    for (let i = 0; i < g.nodes.length; i++) {
      if (i === s || i === A || !Number.isFinite(fromA.len[i]) || !Number.isFinite(base.len[i])) continue;
      const est = fromA.len[i] + base.len[i];
      bs.push({ i, err: Math.abs(est - want) });
    }
    if (bs.length === 0) continue;
    bs.sort((x, y) => x.err - y.err);
    const B = bs[Math.floor(rand() * Math.min(6, bs.length))].i;
    const p2 = pathEdges(g, fromA.prevEdge, A, B);
    if (!p2) continue;
    for (const e of p2) pen.set(e, (pen.get(e) ?? 1) * 4);
    const fromB = dijkstra(g, B, pen);
    const p3 = pathEdges(g, fromB.prevEdge, B, s);
    if (!p3) continue;
    const all = [...p1, ...p2, ...p3];
    const coords = edgesToCoords(g, s, all);
    const lengthM = all.reduce((m, e) => m + g.edges[e].lenM, 0);
    const retrace = retraceShareOf(g, all);
    const off = Math.abs(lengthM - targetM) / targetM;
    const score = off * 3 + retrace * 1.2 + (avoid(coords) ? 5 : 0);
    if (!best || score < best.score) best = { coords, lengthM, retraceShare: retrace, score };
    if (off < 0.04 && retrace < 0.1 && !avoid(coords)) break;
  }
  return best ? { coords: best.coords, lengthM: best.lengthM, retraceShare: best.retraceShare } : null;
}

/**
 * Out & Back on the trail network: out along the trails to halfway, back the same way. Picks a
 * random far branch per Regenerate (biggest-gap first only on the first click).
 */
export function planTrailOutAndBack(
  g: TrailGraph,
  s: number,
  targetM: number,
  rand: () => number,
  avoid: (coords: Pt[]) => boolean = () => false
): TrailPlan | null {
  const half = targetM / 2;
  const base = dijkstra(g, s, undefined, half * 1.6);
  // turnaround candidates: nodes past halfway (the path is cut exactly at halfway)
  const far: number[] = [];
  let farthest = -1;
  for (let i = 0; i < g.nodes.length; i++) {
    if (!Number.isFinite(base.len[i])) continue;
    if (farthest < 0 || base.len[i] > base.len[farthest]) farthest = i;
    if (base.len[i] >= half) far.push(i);
  }
  const pool = far.length > 0 ? far : farthest >= 0 ? [farthest] : [];
  if (pool.length === 0) return null;
  // group by the branch leaving the start (bearing of the point 300 m out), one pick per branch
  const branchOf = (i: number) => {
    const e = pathEdges(g, base.prevEdge, s, i);
    if (!e) return -1;
    const c = edgesToCoords(g, s, e);
    let acc = 0;
    for (let k = 1; k < c.length; k++) {
      acc += distM(c[k - 1], c[k]);
      if (acc >= Math.min(400, half * 0.3)) return Math.floor(bearing(c[0], c[k]) / 40);
    }
    return Math.floor(bearing(c[0], c[c.length - 1]) / 40);
  };
  const sample = pool.sort(() => rand() - 0.5).slice(0, 40);
  const byBranch = new Map<number, number>();
  for (const i of sample) {
    const b = branchOf(i);
    if (!byBranch.has(b)) byBranch.set(b, i);
  }
  const choices = [...byBranch.values()].sort(() => rand() - 0.5);
  for (const T of choices) {
    const e = pathEdges(g, base.prevEdge, s, T);
    if (!e) continue;
    const outC = edgesToCoords(g, s, e);
    // cut at halfway
    const cut: Pt[] = [outC[0]];
    let acc = 0;
    for (let k = 1; k < outC.length; k++) {
      const d = distM(outC[k - 1], outC[k]);
      if (acc + d >= half) {
        const f = (half - acc) / Math.max(1e-6, d);
        cut.push([outC[k - 1][0] + (outC[k][0] - outC[k - 1][0]) * f, outC[k - 1][1] + (outC[k][1] - outC[k - 1][1]) * f]);
        acc = half;
        break;
      }
      acc += d;
      cut.push(outC[k]);
    }
    const coords = [...cut, ...[...cut].reverse().slice(1)];
    if (avoid(coords) && choices.length > 1 && T !== choices[choices.length - 1]) continue;
    return { coords, lengthM: acc * 2, retraceShare: 1 };
  }
  return null;
}

/** Seeded random generator (mulberry32). */
export function seededRandom(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Total trail length in the graph reachable from node s (m). */
export function reachableLengthM(g: TrailGraph, s: number): number {
  const seen = new Uint8Array(g.nodes.length);
  const stack = [s];
  seen[s] = 1;
  let total = 0;
  const counted = new Set<number>();
  while (stack.length > 0) {
    const v = stack.pop()!;
    for (const { to, edge } of g.adj[v]) {
      if (!counted.has(edge)) {
        counted.add(edge);
        total += g.edges[edge].lenM;
      }
      if (!seen[to]) {
        seen[to] = 1;
        stack.push(to);
      }
    }
  }
  return total;
}

/** Shortest trail path between two nodes (coordinates), or null. */
export function planTrailPath(g: TrailGraph, from: number, to: number): Pt[] | null {
  const r = dijkstra(g, from);
  const e = pathEdges(g, r.prevEdge, from, to);
  return e ? edgesToCoords(g, from, e) : null;
}
