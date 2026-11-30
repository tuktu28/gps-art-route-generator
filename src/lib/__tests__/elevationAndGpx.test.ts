import { describe, expect, it } from 'vitest';
import { computeElevationMetrics } from '../elevationService';
import { escapeXml, generateGpxString } from '../gpxExporter';
import { GeneratedRoute } from '../../types/route';

describe('elevationService deadband smoothing (C-4)', () => {
  it('suppresses DEM jitter under 3m while capturing true climbs', () => {
    const coords: [number, number][] = [
      [39.7392, -104.9903],
      [39.7396, -104.9903],
      [39.7400, -104.9903],
      [39.7404, -104.9903],
      [39.7408, -104.9903],
    ];
    const cumDistM = [0, 45, 90, 135, 180];

    // Tiny +/- 1.5m jitter around Denver elevation (~1600m)
    const flatJitter = [1600, 1601.5, 1599.2, 1601.0, 1600.2];
    const flatRes = computeElevationMetrics(coords, cumDistM, flatJitter, 'mi');
    expect(flatRes.gainM).toBe(0);
    expect(flatRes.lossM).toBe(0);
    expect(flatRes.highestM).toBeGreaterThanOrEqual(1599);

    // Real 25m climb followed by 23m descent
    const hillCoords: [number, number][] = [
      ...coords,
      [39.7412, -104.9903],
    ];
    const hillCumDist = [...cumDistM, 225];
    const hill = [1600, 1608, 1618, 1625, 1610, 1602];
    const hillRes = computeElevationMetrics(hillCoords, hillCumDist, hill, 'mi');
    expect(hillRes.gainM).toBeGreaterThanOrEqual(15);
    expect(hillRes.lossM).toBeGreaterThanOrEqual(10);
    expect(hillRes.profile[0].elevation).toBe(1600);
  });
});

describe('gpxExporter XML escaping and real <ele> (C-14)', () => {
  it('escapes XML special characters and writes Wayline Route Studio creator + real elevations', () => {
    expect(escapeXml(`Run & Climb <5K> "Test" 'A'`)).toBe(
      'Run &amp; Climb &lt;5K&gt; &quot;Test&quot; &apos;A&apos;'
    );

    const sampleRoute: GeneratedRoute = {
      id: 'r_1',
      name: `Denver & Foothills <Loop> "Test"`,
      activity: 'run',
      routeType: 'loop',
      coordinates: [
        [39.7392, -104.9903],
        [39.7402, -104.9903],
      ],
      elevationProfile: [
        { distance: 0, elevation: 1609, grade: 0, lat: 39.7392, lng: -104.9903 },
        { distance: 0.11, elevation: 1624, grade: 13.6, lat: 39.7402, lng: -104.9903 },
      ],
      stats: {
        distanceKm: 0.11,
        distanceMi: 0.07,
        elevationGainM: 15,
        elevationLossM: 0,
        estimatedDurationMinutes: 5,
        estimatedCalories: 50,
        turnCount: 0,
        highestPointM: 1624,
        lowestPointM: 1609,
      },
      createdAt: '2026-11-26T12:00:00.000Z',
      startingAddress: 'Denver, CO',
    };

    const xml = generateGpxString(sampleRoute);
    expect(xml).toContain('creator="Wayline Route Studio"');
    expect(xml).toContain('<name>Denver &amp; Foothills &lt;Loop&gt; &quot;Test&quot;</name>');
    expect(xml).toContain('<ele>1609.0</ele>');
    expect(xml).toContain('<ele>1624.0</ele>');
    expect(xml).not.toContain('<Loop>');
  });
});
