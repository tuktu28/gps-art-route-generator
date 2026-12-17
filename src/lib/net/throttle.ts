/**
 * Per-host request throttle and exponential backoff helper (C-15).
 * Ensures FOSSGIS OSRM (max 1 req/s), Overpass, and Photon public APIs are respected.
 */

const nextSlot = new Map<string, number>();

// Used only for the one exact-tag check on a finished route (update 20). overpass.kumi.systems
// was renamed private.coffee (same servers), so it is listed once. maps.mail.ru stays last:
// Firefox (Enhanced Tracking Protection) and some networks block it.
export const OVERPASS_MIRRORS = [
  'https://overpass.private.coffee/api/interpreter',
  'https://overpass-api.de/api/interpreter',
  'https://lz4.overpass-api.de/api/interpreter',
  'https://maps.mail.ru/osm/tools/overpass/api/interpreter',
];

// The server that answered last is tried first, also after a page reload (kept in this browser)
const LAST_MIRROR_KEY = 'wayline.lastOverpassMirror';
function loadLastMirror(): string | null {
  try {
    const v = typeof localStorage !== 'undefined' ? localStorage.getItem(LAST_MIRROR_KEY) : null;
    return v && OVERPASS_MIRRORS.includes(v) ? v : null;
  } catch {
    return null;
  }
}
function saveLastMirror(endpoint: string): void {
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(LAST_MIRROR_KEY, endpoint);
  } catch {
    /* private mode / storage blocked: in-memory only */
  }
}

export function formatOverpassBbox(
  center: { lat: number; lng: number },
  radiusMeters: number
): string {
  const latRad = (center.lat * Math.PI) / 180;
  const dLat = radiusMeters / 111132;
  const cosLat = Math.max(0.15, Math.cos(latRad));
  const dLng = radiusMeters / (111320 * cosLat);
  const south = Math.max(-89.9, center.lat - dLat).toFixed(5);
  const north = Math.min(89.9, center.lat + dLat).toFixed(5);
  const west = Math.max(-179.9, center.lng - dLng).toFixed(5);
  const east = Math.min(179.9, center.lng + dLng).toFixed(5);
  return `${south},${west},${north},${east}`;
}

// A mirror that times out is usually just busy; a 5-minute lockout used to bench ALL mirrors
// after a few slow queries, so every trail lookup and tag check then failed instantly.
const MIRROR_COOLDOWN_MS = 90 * 1000; // HTTP errors / bad responses
const MIRROR_TIMEOUT_COOLDOWN_MS = 20 * 1000; // client-side timeouts
let lastWorkingOverpassMirror: string | null = loadLastMirror();
const mirrorCooldownUntil = new Map<string, number>();

export function resetThrottleForTests(): void {
  nextSlot.clear();
  mirrorCooldownUntil.clear();
  lastWorkingOverpassMirror = null;
  overpassBusy = false;
  overpassWaiters.length = 0;
  lastMirrorWarnAt.clear();
  overpassOutageUntil = 0;
}

export function getOrderedOverpassMirrors(): string[] {
  const now = Date.now();
  let healthy = OVERPASS_MIRRORS.filter(
    (mirror) => (mirrorCooldownUntil.get(mirror) ?? 0) <= now
  );
  // Never give up just because every mirror is cooling down: try the one that recovers soonest.
  if (healthy.length === 0) {
    healthy = [...OVERPASS_MIRRORS].sort(
      (a, b) => (mirrorCooldownUntil.get(a) ?? 0) - (mirrorCooldownUntil.get(b) ?? 0)
    );
  }
  if (!lastWorkingOverpassMirror || !healthy.includes(lastWorkingOverpassMirror)) {
    return healthy;
  }
  return [
    lastWorkingOverpassMirror,
    ...healthy.filter((mirror) => mirror !== lastWorkingOverpassMirror),
  ];
}

// ---------------------------------------------------------------------------
// One Overpass request at a time. overpass-api.de allows 2 concurrent requests per visitor;
// hotspots + trail search + route checks used to overlap, got "429 Too Many Requests", and
// every mirror ended up benched.
// ---------------------------------------------------------------------------
let overpassBusy = false;
const overpassWaiters: Array<() => void> = [];

function releaseOverpassSlot(): void {
  const next = overpassWaiters.shift();
  if (next) next();
  else overpassBusy = false;
}

function acquireOverpassSlot(maxWaitMs: number, signal?: AbortSignal): Promise<boolean> {
  if (!overpassBusy) {
    overpassBusy = true;
    return Promise.resolve(true);
  }
  return new Promise((resolve) => {
    let settled = false;
    const grant = () => {
      if (settled) {
        releaseOverpassSlot();
        return;
      }
      settled = true;
      clearTimeout(timer);
      resolve(true);
    };
    const giveUp = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const i = overpassWaiters.indexOf(grant);
      if (i >= 0) overpassWaiters.splice(i, 1);
      resolve(false);
    };
    const timer = setTimeout(giveUp, Math.max(0, maxWaitMs));
    signal?.addEventListener('abort', giveUp, { once: true });
    overpassWaiters.push(grant);
  });
}

const lastMirrorWarnAt = new Map<string, number>();

// When EVERY mirror just failed, the public servers are down/overloaded (common in 2025-26).
// Skip Overpass for a minute instead of making each step of route generation wait ~10 s.
const OVERPASS_OUTAGE_MS = 60 * 1000;
let overpassOutageUntil = 0;
export function isOverpassInOutage(): boolean {
  return Date.now() < overpassOutageUntil;
}
function warnMirror(endpoint: string, reason: string): void {
  const now = Date.now();
  if (now - (lastMirrorWarnAt.get(endpoint) ?? 0) < 20000) return;
  lastMirrorWarnAt.set(endpoint, now);
  console.warn(`[Wayline] Overpass ${new URL(endpoint).host}: ${reason}`);
}

export async function queryOverpassJson(
  queryBody: string,
  options: {
    timeoutMs?: number;
    passes?: number;
    requireElements?: boolean;
    totalBudgetMs?: number;
    /** Abort (e.g. hotspots when a route starts generating): returns null, no mirror penalty. */
    signal?: AbortSignal;
    /** Try even during a detected outage (user pressed Retry). */
    force?: boolean;
  } = {}
): Promise<any | null> {
  if (!options.force && isOverpassInOutage()) return null;
  let attempted = 0;
  let succeeded = false;
  try {
    return await queryOverpassJsonInner(queryBody, options, () => attempted++, () => (succeeded = true));
  } finally {
    // Each failed mirror usually burns most of the time budget, so 2+ failures with no answer = outage
    if (!succeeded && attempted >= 2 && !options.signal?.aborted) {
      overpassOutageUntil = Date.now() + OVERPASS_OUTAGE_MS;
      console.warn('[Wayline] All Overpass servers failed; skipping map-data checks for 60 s.');
    } else if (succeeded) {
      overpassOutageUntil = 0;
    }
  }
}

async function queryOverpassJsonInner(
  queryBody: string,
  options: {
    timeoutMs?: number;
    passes?: number;
    requireElements?: boolean;
    totalBudgetMs?: number;
    signal?: AbortSignal;
  },
  onAttempt: () => void,
  onSuccess: () => void
): Promise<any | null> {
  const timeoutMs = options.timeoutMs ?? 4500;
  const passes = options.passes ?? 1;
  const totalBudgetMs = options.totalBudgetMs ?? 7000;
  const deadline = Date.now() + totalBudgetMs;
  const external = options.signal;

  for (let pass = 0; pass < passes; pass++) {
    if (external?.aborted) return null;
    if (Date.now() >= deadline - 750) break;
    if (pass > 0) {
      const pauseMs = Math.min(800, Math.max(0, deadline - Date.now() - 750));
      if (pauseMs <= 0) break;
      await new Promise((resolve) => setTimeout(resolve, pauseMs));
    }

    const mirrors = getOrderedOverpassMirrors();
    if (mirrors.length === 0) return null;

    for (const endpoint of mirrors) {
      if (external?.aborted) return null;
      const gotSlot = await acquireOverpassSlot(deadline - Date.now() - 750, external);
      if (!gotSlot) return null; // waited out the budget behind another lookup (or aborted)

      const remainingMs = deadline - Date.now();
      if (remainingMs < 750) {
        releaseOverpassSlot();
        return null;
      }

      onAttempt();
      const controller = new AbortController();
      let timedOut = false;
      const timeoutId = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, Math.min(timeoutMs, remainingMs));
      const onExternalAbort = () => controller.abort();
      external?.addEventListener('abort', onExternalAbort, { once: true });
      try {
        const res = await throttledFetch(
          endpoint,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/x-www-form-urlencoded',
              Accept: '*/*',
            },
            body: `data=${encodeURIComponent(queryBody)}`,
            signal: controller.signal,
          },
          1050,
          0
        );
        clearTimeout(timeoutId);

        if (!res.ok) {
          // 429 = busy (rate limit): short bench. Other errors: normal bench.
          const benchMs = res.status === 429 ? 30 * 1000 : MIRROR_COOLDOWN_MS;
          mirrorCooldownUntil.set(endpoint, Date.now() + benchMs);
          if (endpoint === lastWorkingOverpassMirror) lastWorkingOverpassMirror = null;
          warnMirror(endpoint, `HTTP ${res.status}${res.status === 429 ? ' (too many requests)' : ''}`);
          continue;
        }

        const data = await res.json();
        if (!Array.isArray(data?.elements)) {
          mirrorCooldownUntil.set(endpoint, Date.now() + MIRROR_COOLDOWN_MS);
          if (endpoint === lastWorkingOverpassMirror) lastWorkingOverpassMirror = null;
          warnMirror(endpoint, 'unexpected response');
          continue;
        }

        onSuccess(); // the server answered: not an outage, even if the result is empty
        if (options.requireElements && data.elements.length === 0) {
          continue;
        }

        mirrorCooldownUntil.delete(endpoint);
        lastWorkingOverpassMirror = endpoint;
        saveLastMirror(endpoint);
        return data;
      } catch {
        clearTimeout(timeoutId);
        if (external?.aborted) return null;
        if (endpoint === lastWorkingOverpassMirror) lastWorkingOverpassMirror = null;
        if (timedOut) {
          mirrorCooldownUntil.set(endpoint, Date.now() + MIRROR_TIMEOUT_COOLDOWN_MS);
          warnMirror(endpoint, 'timed out');
        } else {
          // Network / CORS / blocked by the browser: won't fix itself in seconds
          mirrorCooldownUntil.set(endpoint, Date.now() + 3 * 60 * 1000);
          warnMirror(endpoint, 'no answer — server down or overloaded, or blocked by this browser / network');
        }
      } finally {
        external?.removeEventListener('abort', onExternalAbort);
        releaseOverpassSlot();
      }
    }
  }

  return null;
}

export interface RoutingBudget {
  used: number;
  maxCalls: number;
  onStatus?: (message: string) => void;
  /** Wall-clock limit (ms since epoch): past it, no more routing requests are made. */
  deadline?: number;
}

export function createRoutingBudget(
  maxCalls: number = 20,
  onStatus?: (message: string) => void,
  deadline?: number
): RoutingBudget {
  return { used: 0, maxCalls, onStatus, deadline };
}

/** True when the budget has no calls (or no time) left; marks it used up once time runs out. */
export function budgetSpent(budget?: RoutingBudget | null): boolean {
  if (!budget) return false;
  if (budget.deadline && Date.now() > budget.deadline) budget.used = Math.max(budget.used, budget.maxCalls);
  return budget.used >= budget.maxCalls;
}

export async function throttledFetch(
  url: string,
  init: RequestInit = {},
  minGapMs: number = 1100,
  maxRetries: number = 2
): Promise<Response> {
  const host = new URL(url).host;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const now = Date.now();
    const scheduled = Math.max(now, nextSlot.get(host) ?? 0);
    const waitMs = scheduled - now;
    nextSlot.set(host, scheduled + minGapMs);

    if (waitMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, waitMs));
    }

    const res = await fetch(url, init);

    if (res.status !== 429 && res.status !== 503) {
      return res;
    }

    if (attempt < maxRetries) {
      const retryAfterHeader = res.headers.get('Retry-After');
      const retryAfterSec = retryAfterHeader ? Number(retryAfterHeader) : NaN;
      const backoffMs =
        Number.isFinite(retryAfterSec) && retryAfterSec > 0
          ? Math.min(8000, retryAfterSec * 1000)
          : Math.min(5000, 1200 * Math.pow(2, attempt));
      nextSlot.set(host, Math.max(nextSlot.get(host) ?? 0, Date.now() + backoffMs));
      await new Promise((resolve) => setTimeout(resolve, backoffMs));
    } else {
      return res;
    }
  }

  return fetch(url, init);
}
