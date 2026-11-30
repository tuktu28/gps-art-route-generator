import { DistanceUnit, ElevationPoint } from '../types/route';
import { throttledFetch } from './net/throttle';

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

/**
 * Samples route coordinates roughly every 35-45m (always keeping start & end),
 * fetches real 90m DEM elevations from Open-Meteo in batches of <= 80 points,
 * interpolates elevations onto every coordinate, and applies a 3m noise deadband
 * before computing gain/loss (C-4).
 */
export async function fetchRealElevationProfile(
  coordinates: [number, number][],
  unit: DistanceUnit = 'km'
): Promise<{
  profile: ElevationPoint[];
  gainM: number;
  lossM: number;
  highestM: number;
  lowestM: number;
  elevationSource: 'open-meteo' | 'unavailable';
}> {
  if (!coordinates || coordinates.length === 0) {
    return {
      profile: [],
      gainM: 0,
      lossM: 0,
      highestM: 0,
      lowestM: 0,
      elevationSource: 'unavailable',
    };
  }

  // 1. Compute cumulative distances along all coordinates
  const cumDistM: number[] = [0];
  for (let i = 1; i < coordinates.length; i++) {
    cumDistM.push(cumDistM[i - 1] + haversineMeters(coordinates[i - 1], coordinates[i]));
  }
  const totalM = cumDistM[cumDistM.length - 1];

  // 2. Pick sample indices roughly every 40m (adaptive if route is huge, capped at 320 samples = 4 API calls)
  const sampleStepM = Math.max(35, totalM / 300);
  const sampleIndices: number[] = [0];
  let lastSampledM = 0;
  for (let i = 1; i < coordinates.length - 1; i++) {
    if (cumDistM[i] - lastSampledM >= sampleStepM) {
      sampleIndices.push(i);
      lastSampledM = cumDistM[i];
    }
  }
  if (coordinates.length > 1) {
    sampleIndices.push(coordinates.length - 1);
  }

  // 3. Query Open-Meteo Elevation API in batches (max 100 per call; we use 50). Each batch gets
  //    two attempts. Any failure is reported (console + elevationSource) instead of silently
  //    becoming a flat 0 m line, which is what made the chart look blank.
  const BATCH_SIZE = 50;
  const sampledElevations: number[] = [];
  let apiSucceeded = true;

  for (let b = 0; b < sampleIndices.length && apiSucceeded; b += BATCH_SIZE) {
    const batchIdx = sampleIndices.slice(b, b + BATCH_SIZE);
    const batch = await fetchElevationBatch(batchIdx.map((idx) => coordinates[idx]));
    if (batch) {
      sampledElevations.push(...batch);
    } else {
      apiSucceeded = false;
    }
  }

  // 4. Interpolate sampled elevations onto every route coordinate
  const rawElevations: number[] = new Array(coordinates.length).fill(0);
  if (apiSucceeded && sampledElevations.length === sampleIndices.length) {
    let sPtr = 0;
    for (let i = 0; i < coordinates.length; i++) {
      while (sPtr < sampleIndices.length - 2 && i > sampleIndices[sPtr + 1]) {
        sPtr++;
      }
      const leftIdx = sampleIndices[sPtr];
      const rightIdx = sampleIndices[Math.min(sPtr + 1, sampleIndices.length - 1)];
      const leftEle = sampledElevations[sPtr];
      const rightEle = sampledElevations[Math.min(sPtr + 1, sampledElevations.length - 1)];

      if (rightIdx === leftIdx || cumDistM[rightIdx] === cumDistM[leftIdx]) {
        rawElevations[i] = leftEle;
      } else {
        const t = (cumDistM[i] - cumDistM[leftIdx]) / (cumDistM[rightIdx] - cumDistM[leftIdx]);
        rawElevations[i] = leftEle + Math.max(0, Math.min(1, t)) * (rightEle - leftEle);
      }
    }
  }

  return computeElevationMetrics(coordinates, cumDistM, rawElevations, unit, apiSucceeded ? 'open-meteo' : 'unavailable');
}

/**
 * Computes smoothed elevation profile, gain/loss with a 3m noise deadband, and grade.
 * Exported separately so unit tests can verify deadband smoothing deterministically.
 */
export function computeElevationMetrics(
  coordinates: [number, number][],
  cumDistM: number[],
  rawElevations: number[],
  unit: DistanceUnit = 'km',
  elevationSource: 'open-meteo' | 'unavailable' = 'open-meteo'
): {
  profile: ElevationPoint[];
  gainM: number;
  lossM: number;
  highestM: number;
  lowestM: number;
  elevationSource: 'open-meteo' | 'unavailable';
} {
  if (coordinates.length === 0) {
    return { profile: [], gainM: 0, lossM: 0, highestM: 0, lowestM: 0, elevationSource };
  }

  // Light 3-point moving average to reduce 90m DEM quantization steps before deadband integration
  const smoothed = rawElevations.map((val, idx) => {
    if (idx === 0 || idx === rawElevations.length - 1) return val;
    return (rawElevations[idx - 1] + val + rawElevations[idx + 1]) / 3;
  });

  const DEADBAND_M = 3.0;
  let gainM = 0;
  let lossM = 0;
  let anchorEle = smoothed[0] ?? 0;
  let highestM = smoothed[0] ?? 0;
  let lowestM = smoothed[0] ?? 0;

  const profile: ElevationPoint[] = [];

  for (let i = 0; i < coordinates.length; i++) {
    const ele = smoothed[i] ?? 0;
    if (ele > highestM) highestM = ele;
    if (ele < lowestM) lowestM = ele;

    const deltaFromAnchor = ele - anchorEle;
    if (deltaFromAnchor >= DEADBAND_M) {
      gainM += deltaFromAnchor;
      anchorEle = ele;
    } else if (deltaFromAnchor <= -DEADBAND_M) {
      lossM += Math.abs(deltaFromAnchor);
      anchorEle = ele;
    }

    const stepDistM = i > 0 ? cumDistM[i] - cumDistM[i - 1] : 0;
    const stepEleDiff = i > 0 ? ele - smoothed[i - 1] : 0;
    const rawGrade = stepDistM >= 5 ? (stepEleDiff / stepDistM) * 100 : 0;
    const clampedGrade = Math.max(-35, Math.min(35, rawGrade));
    const distOut = unit === 'km' ? cumDistM[i] / 1000 : (cumDistM[i] / 1000) * 0.621371;

    profile.push({
      distance: Number(distOut.toFixed(2)),
      elevation: Math.round(ele),
      grade: Number(clampedGrade.toFixed(1)),
      lat: coordinates[i][0],
      lng: coordinates[i][1],
    });
  }

  return {
    profile,
    gainM: Math.round(gainM),
    lossM: Math.round(lossM),
    highestM: Math.round(highestM),
    lowestM: Math.round(lowestM),
    elevationSource,
  };
}

/**
 * Fetches one batch of elevations from Open-Meteo, trying twice. Returns null on failure and
 * logs the reason so a blank chart can be diagnosed from the browser console.
 */
export async function fetchElevationBatch(
  points: [number, number][],
  attempts: number = 2
): Promise<number[] | null> {
  if (points.length === 0) return [];
  const lats = points.map((p) => p[0].toFixed(5)).join(',');
  const lngs = points.map((p) => p[1].toFixed(5)).join(',');
  const url = `https://api.open-meteo.com/v1/elevation?latitude=${lats}&longitude=${lngs}`;
  let lastReason = 'unknown';

  for (let attempt = 0; attempt < attempts; attempt++) {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 9000);
    try {
      const res = await throttledFetch(url, { signal: controller.signal }, 300, 1);
      clearTimeout(timeoutId);
      if (!res.ok) {
        let body = '';
        try {
          body = (await res.text()).slice(0, 160);
        } catch {
          /* ignore */
        }
        lastReason = `HTTP ${res.status} ${body}`;
      } else {
        const data = await res.json();
        if (Array.isArray(data?.elevation) && data.elevation.length === points.length) {
          return data.elevation.map((ele: unknown) =>
            typeof ele === 'number' && Number.isFinite(ele) ? ele : 0
          );
        }
        lastReason = `unexpected response: ${JSON.stringify(data).slice(0, 160)}`;
      }
    } catch (err: any) {
      clearTimeout(timeoutId);
      lastReason = err?.name === 'AbortError' ? 'timed out after 9 s' : String(err?.message || err);
    }
    if (attempt < attempts - 1) {
      await new Promise((resolve) => setTimeout(resolve, 900));
    }
  }

  console.warn(`[Wayline] Elevation lookup failed (Open-Meteo): ${lastReason}`);
  return null;
}
