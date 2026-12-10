import { afterEach, describe, expect, it, vi } from 'vitest';
import { OVERPASS_MIRRORS, queryOverpassJson, resetThrottleForTests } from '../net/throttle';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  resetThrottleForTests();
});

const ok = (body: any) =>
  new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });

describe('Overpass client', () => {
  it('lists private.coffee once (kumi.systems is the same service) and mail.ru last', () => {
    expect(OVERPASS_MIRRORS[0]).toContain('overpass.private.coffee');
    expect(OVERPASS_MIRRORS.some((m) => m.includes('kumi.systems'))).toBe(false);
    expect(OVERPASS_MIRRORS.some((m) => m.includes('overpass-api.de'))).toBe(true);
    expect(OVERPASS_MIRRORS[OVERPASS_MIRRORS.length - 1]).toContain('maps.mail.ru');
  });

  it('remembers the server that answered (kept for the next page load)', async () => {
    const store = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
    });
    // the first server is at capacity (502), the second answers
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) =>
        String(url) === OVERPASS_MIRRORS[0] ? new Response('busy', { status: 502 }) : ok({ elements: [] })
      )
    );
    const res = await queryOverpassJson('x', { timeoutMs: 2000, totalBudgetMs: 6000 });
    expect(res).not.toBeNull();
    expect(store.get('wayline.lastOverpassMirror')).toBe(OVERPASS_MIRRORS[1]);
  });

  it('never sends two map-data requests at once (server allows 2 per visitor)', async () => {
    resetThrottleForTests();
    let inFlight = 0;
    let maxInFlight = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((r) => setTimeout(r, 150));
        inFlight--;
        return ok({ elements: [] });
      })
    );
    const results = await Promise.all([
      queryOverpassJson('a', { timeoutMs: 3000, totalBudgetMs: 8000 }),
      queryOverpassJson('b', { timeoutMs: 3000, totalBudgetMs: 8000 }),
      queryOverpassJson('c', { timeoutMs: 3000, totalBudgetMs: 8000 }),
    ]);
    expect(results.every((r) => r && Array.isArray(r.elements))).toBe(true);
    expect(maxInFlight).toBe(1);
  }, 15000);

  it('logs why a mirror failed and moves on (429 → next mirror)', async () => {
    resetThrottleForTests();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) =>
        String(url) === OVERPASS_MIRRORS[0]
          ? new Response('busy', { status: 429 })
          : ok({ elements: [{ type: 'node', id: 1 }] })
      )
    );
    const data = await queryOverpassJson('q', { timeoutMs: 3000, totalBudgetMs: 8000 });
    expect(data?.elements).toHaveLength(1);
    expect(warn.mock.calls.some((c) => String(c[0]).includes('HTTP 429'))).toBe(true);
  }, 15000);

  it('can be cancelled (hotspots stop when a route starts generating)', async () => {
    resetThrottleForTests();
    vi.stubGlobal(
      'fetch',
      vi.fn(
        (_url: string, init: RequestInit) =>
          new Promise((_res, rej) => init.signal?.addEventListener('abort', () => rej(new Error('aborted'))))
      )
    );
    const ctrl = new AbortController();
    const p = queryOverpassJson('slow', { timeoutMs: 5000, totalBudgetMs: 8000, signal: ctrl.signal });
    setTimeout(() => ctrl.abort(), 100);
    expect(await p).toBeNull();
    // The slot is released: the next lookup runs right away
    vi.stubGlobal('fetch', vi.fn(async () => ok({ elements: [] })));
    expect(await queryOverpassJson('next', { timeoutMs: 2000, totalBudgetMs: 4000 })).not.toBeNull();
  }, 15000);
});
