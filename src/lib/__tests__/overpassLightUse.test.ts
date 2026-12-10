import { afterEach, describe, expect, it, vi } from 'vitest';

// Count every Overpass request generation makes
const mocks = vi.hoisted(() => ({ overpassCalls: 0, overpassAnswer: null as any }));
vi.mock('../net/throttle', async (orig) => {
  const actual: any = await orig();
  return {
    ...actual,
    queryOverpassJson: vi.fn(async () => {
      mocks.overpassCalls++;
      return mocks.overpassAnswer;
    }),
  };
});

import { resetAreaContextForTests } from '../areaContext';
import { resetSurfaceIndexForTests } from '../surfaceIndex';
import { resetPostpassForTests } from '../net/postpass';
import { resetThrottleForTests } from '../net/throttle';
import {
  generateFullRoute,
  resetAuditBreakerForTests,
  resetGenerationVariantsForTests,
  resetRoutingCachesForTests,
} from '../routingEngine';

const PIN = { lat: 43.5827, lng: -116.1872 };
const kx = 111320 * Math.cos((PIN.lat * Math.PI) / 180);
const pt = (x: number, y: number): [number, number] => [PIN.lat + y / 111320, PIN.lng + x / kx];

function stub(postpassUp: boolean) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('postpass')) {
        if (!postpassUp) return new Response('down', { status: 503 });
        const sql = decodeURIComponent(String(init?.body || '').replace(/^data=/, ''));
        // a 4-lane road 1 km east with a signal, so crossings can be checked from Postpass
        const feats = sql.includes("'busy' AS kind")
          ? [
              {
                type: 'Feature',
                properties: { kind: 'busy', osm_type: 'W', osm_id: 1, tags: { highway: 'secondary', lanes: '4' } },
                geometry: { type: 'LineString', coordinates: [pt(1000, -5000), pt(1000, 5000)].map(([la, ln]) => [ln, la]) },
              },
              {
                type: 'Feature',
                properties: { kind: 'signal', osm_type: 'N', osm_id: 2, tags: { highway: 'traffic_signals' } },
                geometry: { type: 'Point', coordinates: [pt(1000, 0)[1], pt(1000, 0)[0]] },
              },
            ]
          : [];
        return new Response(JSON.stringify({ type: 'FeatureCollection', features: feats }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes('routing.openstreetmap.de')) {
        const wps = url.split('/driving/')[1].split('?')[0].split(';')
          .map((p) => p.split(',').map(Number)).map(([lng, lat]) => [lat, lng] as [number, number]);
        const geom: [number, number][] = [wps[0]];
        for (let i = 1; i < wps.length; i++) {
          const a = wps[i - 1];
          const b = wps[i];
          for (let k = 1; k <= 20; k++) geom.push([a[0] + ((b[0] - a[0]) * k) / 20, a[1]]);
          for (let k = 1; k <= 20; k++) geom.push([b[0], a[1] + ((b[1] - a[1]) * k) / 20]);
        }
        return new Response(
          JSON.stringify({
            code: 'Ok',
            routes: [{ geometry: { coordinates: geom.map(([la, ln]) => [ln, la]) }, legs: [{ annotation: { nodes: geom.map((_, k) => 100 + k) }, steps: [] }] }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response('down', { status: 503 });
    })
  );
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  mocks.overpassCalls = 0;
  mocks.overpassAnswer = null;
  resetAreaContextForTests();
  resetSurfaceIndexForTests();
  resetPostpassForTests();
  resetThrottleForTests();
  resetAuditBreakerForTests();
  resetGenerationVariantsForTests();
  resetRoutingCachesForTests();
});

describe('Overpass is only a light, final check (update 20)', () => {
  for (const [activity, routeType] of [
    ['run', 'loop'],
    ['road_bike', 'out_and_back'],
    ['hike', 'loop'],
  ] as const) {
    it(`${activity} ${routeType}: at most one Overpass request for the whole generation`, async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      stub(true);
      const route = await generateFullRoute({
        startLocation: PIN,
        startingAddress: 'Pin',
        activity,
        routeType,
        targetDistanceKm: 8,
      });
      expect(route.coordinates.length).toBeGreaterThan(2);
      expect(mocks.overpassCalls).toBeLessThanOrEqual(1);
      // crossings were checked from the Postpass street data, so no "not checked" badge
      expect(route.crossingsUnchecked).toBeUndefined();
    }, 180000);
  }

  it('with Postpass AND Overpass down, the route says crossings were not checked', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    stub(false);
    const route = await generateFullRoute({
      startLocation: PIN,
      startingAddress: 'Pin',
      activity: 'run',
      routeType: 'out_and_back',
      targetDistanceKm: 6,
    });
    expect(route.coordinates.length).toBeGreaterThan(2);
    expect(route.crossingsUnchecked).toBe(true);
  }, 180000);
});
