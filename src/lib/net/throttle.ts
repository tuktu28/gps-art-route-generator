/**
 * Per-host request throttle and exponential backoff helper (C-15).
 * Ensures FOSSGIS OSRM (max 1 req/s), Overpass, and Photon public APIs are respected.
 */

const nextSlot = new Map<string, number>();

export function resetThrottleForTests(): void {
  nextSlot.clear();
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
