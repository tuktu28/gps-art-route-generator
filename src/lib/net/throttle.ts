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

let lastWorkingOverpassMirror: string | null = null;

export function resetThrottleForTests(): void {
  nextSlot.clear();
  lastWorkingOverpassMirror = null;
}

export function getOrderedOverpassMirrors(): string[] {
  if (!lastWorkingOverpassMirror) return OVERPASS_MIRRORS;
  return [
    lastWorkingOverpassMirror,
    ...OVERPASS_MIRRORS.filter((mirror) => mirror !== lastWorkingOverpassMirror),
  ];
}

export async function queryOverpassJson(
  queryBody: string,
  options: { timeoutMs?: number; passes?: number; requireElements?: boolean } = {}
): Promise<any | null> {
  const timeoutMs = options.timeoutMs ?? 10500;
  const passes = options.passes ?? 1;

  for (let pass = 0; pass < passes; pass++) {
    if (pass > 0) {
      await new Promise((resolve) => setTimeout(resolve, 1200));
    }

    for (const endpoint of getOrderedOverpassMirrors()) {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const res = await throttledFetch(
          endpoint,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/x-www-form-urlencoded',
              Accept: 'application/json',
            },
            body: `data=${encodeURIComponent(queryBody)}`,
            signal: controller.signal,
          },
          1050,
          0
        );
        clearTimeout(timeoutId);

        if (!res.ok) {
          if (endpoint === lastWorkingOverpassMirror) lastWorkingOverpassMirror = null;
          continue;
        }

        const data = await res.json();
        if (!Array.isArray(data?.elements)) {
          if (endpoint === lastWorkingOverpassMirror) lastWorkingOverpassMirror = null;
          continue;
        }

        if (options.requireElements && data.elements.length === 0) {
          continue;
        }

        lastWorkingOverpassMirror = endpoint;
        return data;
      } catch {
        clearTimeout(timeoutId);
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
