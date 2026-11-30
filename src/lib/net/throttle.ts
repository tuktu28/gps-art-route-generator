/**
 * Per-host request throttle and exponential backoff helper (C-15).
 * Ensures FOSSGIS OSRM (max 1 req/s), Overpass, and Photon public APIs are respected.
 */

const nextSlot = new Map<string, number>();

export const OVERPASS_MIRRORS = [
  'https://maps.mail.ru/osm/tools/overpass/api/interpreter',
  'https://overpass-api.de/api/interpreter',
  'https://overpass.private.coffee/api/interpreter',
  'https://lz4.overpass-api.de/api/interpreter',
];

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
let lastWorkingOverpassMirror: string | null = null;
const mirrorCooldownUntil = new Map<string, number>();

export function resetThrottleForTests(): void {
  nextSlot.clear();
  mirrorCooldownUntil.clear();
  lastWorkingOverpassMirror = null;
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

export async function queryOverpassJson(
  queryBody: string,
  options: {
    timeoutMs?: number;
    passes?: number;
    requireElements?: boolean;
    totalBudgetMs?: number;
  } = {}
): Promise<any | null> {
  const timeoutMs = options.timeoutMs ?? 4500;
  const passes = options.passes ?? 1;
  const totalBudgetMs = options.totalBudgetMs ?? 7000;
  const deadline = Date.now() + totalBudgetMs;

  for (let pass = 0; pass < passes; pass++) {
    if (Date.now() >= deadline - 750) break;
    if (pass > 0) {
      const pauseMs = Math.min(800, Math.max(0, deadline - Date.now() - 750));
      if (pauseMs <= 0) break;
      await new Promise((resolve) => setTimeout(resolve, pauseMs));
    }

    const mirrors = getOrderedOverpassMirrors();
    if (mirrors.length === 0) return null;

    for (const endpoint of mirrors) {
      const remainingMs = deadline - Date.now();
      if (remainingMs < 750) return null;

      const controller = new AbortController();
      const timeoutId = setTimeout(
        () => controller.abort(),
        Math.min(timeoutMs, remainingMs)
      );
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
          mirrorCooldownUntil.set(endpoint, Date.now() + MIRROR_COOLDOWN_MS);
          if (endpoint === lastWorkingOverpassMirror) lastWorkingOverpassMirror = null;
          continue;
        }

        const data = await res.json();
        if (!Array.isArray(data?.elements)) {
          mirrorCooldownUntil.set(endpoint, Date.now() + MIRROR_COOLDOWN_MS);
          if (endpoint === lastWorkingOverpassMirror) lastWorkingOverpassMirror = null;
          continue;
        }

        if (options.requireElements && data.elements.length === 0) {
          continue;
        }

        mirrorCooldownUntil.delete(endpoint);
        lastWorkingOverpassMirror = endpoint;
        return data;
      } catch {
        clearTimeout(timeoutId);
        mirrorCooldownUntil.set(endpoint, Date.now() + MIRROR_TIMEOUT_COOLDOWN_MS);
        if (endpoint === lastWorkingOverpassMirror) lastWorkingOverpassMirror = null;
      }
    }
  }

  return null;
}

export interface RoutingBudget {
  used: number;
  maxCalls: number;
  onStatus?: (message: string) => void;
}

export function createRoutingBudget(
  maxCalls: number = 20,
  onStatus?: (message: string) => void
): RoutingBudget {
  return { used: 0, maxCalls, onStatus };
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
