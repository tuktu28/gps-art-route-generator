import { ActivityType, LatLng } from '../types/route';
import { throttledFetch } from './net/throttle';
import { postpassEnvelope, queryPostpass } from './net/postpass';

/**
 * Local "Hotspots": popular named parks, trails/greenways, nature areas and trailheads
 * around the entered location, found with Photon (komoot's free OpenStreetMap search — the
 * same service as the search box) and ranked for the selected activity.
 * Example: Denver, CO -> Washington Park, Cherry Creek Trail…
 *
 * Overpass is no longer used here: the public Overpass servers are overloaded (timeouts / 502s),
 * and hotspot lookups were competing with route generation for them.
 * When Photon is slow or down, the same parks / trails / trailheads come from Postpass.
 */

export type HotspotKind = 'park' | 'nature' | 'trail_paved' | 'trail_unpaved' | 'trailhead';

export interface Hotspot {
  name: string;
  lat: number;
  lng: number;
  kind: HotspotKind;
  /** Park/nature area in km² or trail length in km (approximate, from bounding boxes). */
  size: number;
  distanceKm: number;
  mtb?: boolean;
}

export const HOTSPOT_RADIUS_KM = 8;
/** Only refresh the list once the start moves this far from where the list was built. */
export const HOTSPOT_REFRESH_KM = 3;

const PAVED = new Set([
  'paved',
  'asphalt',
  'concrete',
  'concrete:plates',
  'concrete:lanes',
  'paving_stones',
  'sett',
  'chipseal',
  'metal',
  'wood',
]);

const EXCLUDED_NAME = /\b(dog park|dog run|skate|playground|tot lot|pocket park|parking|golf)\b/i;

const cache = new Map<string, Hotspot[]>();

function kmBetween(a: LatLng, b: LatLng): number {
  const R = 6371;
  const dLat = ((b.lat - a.lat) * Math.PI) / 180;
  const dLng = ((b.lng - a.lng) * Math.PI) / 180;
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos((a.lat * Math.PI) / 180) * Math.cos((b.lat * Math.PI) / 180) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

export function hotspotDistanceKm(a: LatLng, b: LatLng): number {
  return kmBetween(a, b);
}

function normName(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

/** Turns raw Overpass elements into one candidate per named place. */
export function parseHotspotElements(elements: any[], center: LatLng): Hotspot[] {
  const cosLat = Math.cos((center.lat * Math.PI) / 180);
  const areas = new Map<string, Hotspot>();
  const trailGroups = new Map<
    string,
    { name: string; lengthKm: number; paved: number; unpaved: number; mtb: boolean; best: LatLng; bestD: number }
  >();
  const trailheads = new Map<string, Hotspot>();

  for (const el of Array.isArray(elements) ? elements : []) {
    const tags = el?.tags || {};
    const name: string = (tags.name || '').trim();
    if (!name || EXCLUDED_NAME.test(name)) continue;
    const key = normName(name);

    if (el.type === 'node') {
      if (!Number.isFinite(el.lat) || !Number.isFinite(el.lon)) continue;
      const pt = { lat: el.lat, lng: el.lon };
      if (!trailheads.has(key)) {
        trailheads.set(key, {
          name,
          lat: pt.lat,
          lng: pt.lng,
          kind: 'trailhead',
          size: 1,
          distanceKm: kmBetween(center, pt),
        });
      }
      continue;
    }

    const b = el.bounds;
    if (!b || ![b.minlat, b.minlon, b.maxlat, b.maxlon].every(Number.isFinite)) continue;
    const mid = { lat: (b.minlat + b.maxlat) / 2, lng: (b.minlon + b.maxlon) / 2 };
    const hKm = (b.maxlat - b.minlat) * 111.32;
    const wKm = (b.maxlon - b.minlon) * 111.32 * cosLat;

    if (tags.leisure === 'park' || tags.leisure === 'nature_reserve') {
      const areaKm2 = hKm * wKm;
      if (areaKm2 < 0.04) continue; // skip pocket parks (< ~200 m × 200 m)
      const kind: HotspotKind = tags.leisure === 'nature_reserve' ? 'nature' : 'park';
      const prev = areas.get(key);
      if (!prev || areaKm2 > prev.size) {
        areas.set(key, { name, lat: mid.lat, lng: mid.lng, kind, size: areaKm2, distanceKm: kmBetween(center, mid) });
      }
      continue;
    }

    if (tags.highway) {
      const lenKm = Math.sqrt(hKm * hKm + wKm * wKm);
      const surface = String(tags.surface || '').toLowerCase();
      const isPaved = surface
        ? PAVED.has(surface)
        : tags.highway === 'cycleway' || tags.highway === 'footway';
      const isMtb = !!tags['mtb:scale'] || tags.mtb === 'yes' || tags.mtb === 'designated';
      const g = trailGroups.get(key) || {
        name,
        lengthKm: 0,
        paved: 0,
        unpaved: 0,
        mtb: false,
        best: mid,
        bestD: Infinity,
      };
      g.lengthKm += lenKm;
      if (isPaved) g.paved += lenKm;
      else g.unpaved += lenKm;
      g.mtb = g.mtb || isMtb;
      // Start pin = the piece of the trail closest to where the user searched
      const d = kmBetween(center, mid);
      if (d < g.bestD) {
        g.bestD = d;
        g.best = mid;
      }
      trailGroups.set(key, g);
    }
  }

  const out: Hotspot[] = [...areas.values()];
  for (const g of trailGroups.values()) {
    if (g.lengthKm < 0.8) continue; // short named footpaths aren't destinations
    if (areas.has(normName(g.name))) continue;
    out.push({
      name: g.name,
      lat: g.best.lat,
      lng: g.best.lng,
      kind: g.paved >= g.unpaved ? 'trail_paved' : 'trail_unpaved',
      size: g.lengthKm,
      distanceKm: g.bestD,
      mtb: g.mtb,
    });
  }
  for (const [key, th] of trailheads) {
    if (!areas.has(key) && !trailGroups.has(key)) out.push(th);
  }
  return out;
}

const KIND_WEIGHT: Record<string, Record<HotspotKind, number>> = {
  run: { park: 1.0, trail_paved: 1.0, trail_unpaved: 0.7, nature: 0.6, trailhead: 0.4 },
  road_bike: { park: 0.45, trail_paved: 1.3, trail_unpaved: 0.05, nature: 0.15, trailhead: 0.05 },
  mountain_bike: { park: 0.35, trail_paved: 0.25, trail_unpaved: 1.3, nature: 0.9, trailhead: 1.0 },
  hike: { park: 0.6, trail_paved: 0.45, trail_unpaved: 1.2, nature: 1.1, trailhead: 1.0 },
};

/** Ranks candidates for the activity: bigger/longer + closer + right surface first. */
export function rankHotspots(candidates: Hotspot[], activity: ActivityType, limit = 6): Hotspot[] {
  const weights = KIND_WEIGHT[activity === 'bike' ? 'road_bike' : activity] || KIND_WEIGHT.run;
  const scored = candidates
    .map((h) => {
      let sizeScore: number;
      if (h.kind === 'park' || h.kind === 'nature') sizeScore = 1 + Math.log2(Math.max(1, h.size / 0.04));
      else if (h.kind === 'trailhead') sizeScore = 2.5;
      else sizeScore = 1 + Math.log2(Math.max(1, h.size / 0.8));
      let w = weights[h.kind];
      if (activity === 'mountain_bike' && h.mtb) w *= 1.4;
      return { h, score: (w * sizeScore) / (1 + h.distanceKm / 6) };
    })
    .filter((x) => x.score > 0.15)
    .sort((a, b) => b.score - a.score);

  const picked: Hotspot[] = [];
  let trailheadCount = 0;
  for (const { h } of scored) {
    if (h.kind === 'trailhead') {
      if (trailheadCount >= 2) continue;
      trailheadCount++;
    }
    picked.push(h);
    if (picked.length >= limit) break;
  }
  return picked;
}

const PHOTON_URL = 'https://photon.komoot.io/api/';
const HOTSPOT_TRAIL_HIGHWAYS = /^(cycleway|path|footway|track|bridleway)$/;

/** Photon searches: each is a name word + an OpenStreetMap tag filter, limited to the area. */
export const HOTSPOT_PHOTON_SEARCHES: { q: string; osmTag: string }[] = [
  { q: 'park', osmTag: 'leisure:park' },
  { q: 'trail', osmTag: 'highway' },
  { q: 'greenway', osmTag: 'highway' },
  { q: 'trailhead', osmTag: 'highway:trailhead' },
];

export function buildPhotonHotspotUrl(center: LatLng, search: { q: string; osmTag: string }, radiusKm = HOTSPOT_RADIUS_KM): string {
  const dLat = radiusKm / 111.32;
  const dLng = radiusKm / (111.32 * Math.max(0.2, Math.cos((center.lat * Math.PI) / 180)));
  const bbox = [center.lng - dLng, center.lat - dLat, center.lng + dLng, center.lat + dLat]
    .map((v) => v.toFixed(5))
    .join(',');
  return (
    `${PHOTON_URL}?q=${encodeURIComponent(search.q)}` +
    `&lat=${center.lat.toFixed(5)}&lon=${center.lng.toFixed(5)}` +
    `&bbox=${bbox}&osm_tag=${encodeURIComponent(search.osmTag)}&limit=40&lang=en`
  );
}

/** Photon GeoJSON features -> the element shape parseHotspotElements understands. */
export function photonFeaturesToElements(features: any[]): any[] {
  const out: any[] = [];
  for (const f of Array.isArray(features) ? features : []) {
    const p = f?.properties || {};
    const coords = f?.geometry?.coordinates;
    const name = typeof p.name === 'string' ? p.name : '';
    if (!name || !Array.isArray(coords)) continue;
    const key = String(p.osm_key || '');
    const value = String(p.osm_value || '');
    if (key === 'highway' && !HOTSPOT_TRAIL_HIGHWAYS.test(value) && value !== 'trailhead') continue;
    if (key === 'leisure' && value !== 'park' && value !== 'nature_reserve') continue;
    if (key !== 'highway' && key !== 'leisure') continue;
    const tags = { [key]: value, name };
    const [lon, lat] = coords;
    if (p.osm_type === 'N' || value === 'trailhead') {
      out.push({ type: 'node', id: p.osm_id, lat, lon, tags });
      continue;
    }
    const ext = p.extent; // [minLon, maxLat, maxLon, minLat]
    const bounds =
      Array.isArray(ext) && ext.length === 4
        ? { minlon: ext[0], maxlat: ext[1], maxlon: ext[2], minlat: ext[3] }
        : { minlat: lat - 0.0003, maxlat: lat + 0.0003, minlon: lon - 0.0003, maxlon: lon + 0.0003 };
    out.push({ type: p.osm_type === 'R' ? 'relation' : 'way', id: p.osm_id, tags, bounds });
  }
  return out;
}

/** Each Photon search gets this long; a slow Photon used to leave the chips spinning. */
export const PHOTON_HOTSPOT_TIMEOUT_MS = 6000;

/** Parks, named trails and trailheads around `center` from Postpass (one request). */
export function buildPostpassHotspotSql(center: LatLng, radiusKm = HOTSPOT_RADIUS_KM): string {
  const env = postpassEnvelope(center, radiusKm);
  const bounds = `ST_XMin(geom) AS minlon, ST_YMin(geom) AS minlat, ST_XMax(geom) AS maxlon, ST_YMax(geom) AS maxlat`;
  return `SELECT * FROM (
  (SELECT osm_type, osm_id, 'area' AS kind,
    jsonb_build_object('name', tags->>'name', 'leisure', tags->>'leisure') AS tags, ${bounds},
    ST_PointOnSurface(geom) AS geom
  FROM postpass_polygon
  WHERE geom && ${env} AND tags->>'leisure' IN ('park','nature_reserve') AND tags ? 'name'
  ORDER BY ST_Area(geom) DESC LIMIT 150)
  UNION ALL
  (SELECT osm_type, osm_id, 'trail' AS kind,
    jsonb_build_object('name', tags->>'name', 'highway', tags->>'highway', 'surface', tags->>'surface',
      'mtb:scale', tags->>'mtb:scale', 'mtb', tags->>'mtb') AS tags, ${bounds},
    ST_PointOnSurface(geom) AS geom
  FROM postpass_line
  WHERE geom && ${env} AND tags->>'highway' IN ('cycleway','path','footway','track','bridleway') AND tags ? 'name'
    AND COALESCE(tags->>'footway','') NOT IN ('sidewalk','crossing')
  LIMIT 600)
  UNION ALL
  (SELECT osm_type, osm_id, 'trailhead' AS kind,
    jsonb_build_object('name', tags->>'name', 'highway', tags->>'highway') AS tags,
    ST_X(geom) AS minlon, ST_Y(geom) AS minlat, ST_X(geom) AS maxlon, ST_Y(geom) AS maxlat, geom
  FROM postpass_point
  WHERE geom && ${env} AND tags->>'highway' = 'trailhead' AND tags ? 'name'
  LIMIT 100)
) AS hotspots`;
}

/** Postpass hotspot rows (points + bounds) -> the element shape parseHotspotElements understands. */
export function postpassHotspotsToElements(fc: { features: any[] } | null): any[] {
  const out: any[] = [];
  for (const f of fc?.features || []) {
    const p = f?.properties || {};
    let tags: Record<string, string> = {};
    try {
      tags = typeof p.tags === 'string' ? JSON.parse(p.tags) : p.tags || {};
    } catch {
      continue;
    }
    // drop null values from jsonb_build_object
    tags = Object.fromEntries(Object.entries(tags).filter(([, v]) => v !== null && v !== undefined && v !== '')) as Record<string, string>;
    const id = Number(p.osm_id);
    const coords = f?.geometry?.coordinates;
    if (!tags.name || !Number.isFinite(id) || !Array.isArray(coords)) continue;
    if (p.kind === 'trailhead') {
      out.push({ type: 'node', id, lat: coords[1], lon: coords[0], tags });
      continue;
    }
    const b = { minlat: Number(p.minlat), minlon: Number(p.minlon), maxlat: Number(p.maxlat), maxlon: Number(p.maxlon) };
    if (![b.minlat, b.minlon, b.maxlat, b.maxlon].every(Number.isFinite)) continue;
    out.push({ type: 'way', id, tags, bounds: b });
  }
  return out;
}

/**
 * Fetches hotspot candidates around a location (cached per ~1 km cell).
 * Photon first; when a Photon search fails or times out, the rest are skipped and the list
 * comes from Postpass instead. Returns null when neither can be reached (caller shows Retry).
 */
export async function fetchHotspotCandidates(
  center: LatLng,
  signal?: AbortSignal
): Promise<Hotspot[] | null> {
  const cacheKey = `${center.lat.toFixed(2)},${center.lng.toFixed(2)}`;
  const cached = cache.get(cacheKey);
  if (cached) return cached;

  const elements: any[] = [];
  let answered = 0;
  let photonFailed = false;
  for (const search of HOTSPOT_PHOTON_SEARCHES) {
    if (signal?.aborted) return null;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), PHOTON_HOTSPOT_TIMEOUT_MS);
    const onAbort = () => ctrl.abort();
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      const res = await throttledFetch(buildPhotonHotspotUrl(center, search), { signal: ctrl.signal }, 1100, 1);
      if (!res.ok) {
        console.warn(`[Wayline] Hotspot search "${search.q}" failed (Photon HTTP ${res.status})`);
        photonFailed = true;
        break;
      }
      const data = await res.json();
      answered++;
      elements.push(...photonFeaturesToElements(data?.features));
    } catch (err) {
      if (signal?.aborted) return null;
      console.warn(
        `[Wayline] Hotspot search "${search.q}" failed (Photon ${ctrl.signal.aborted ? 'timed out' : 'unreachable'}); using Postpass instead.`
      );
      photonFailed = true;
      break;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    }
  }

  let postpassAnswered = false;
  if (photonFailed && !signal?.aborted) {
    const fc = await queryPostpass(buildPostpassHotspotSql(center), { timeoutMs: 10000, signal });
    if (fc) {
      postpassAnswered = true;
      elements.push(...postpassHotspotsToElements(fc));
    }
  }
  if (signal?.aborted) return null;
  if (answered === 0 && !postpassAnswered) return null;
  const parsed = parseHotspotElements(elements, center);
  cache.set(cacheKey, parsed);
  return parsed;
}
