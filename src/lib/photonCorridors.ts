import { ActivityType, LatLng } from '../types/route';
import { throttledFetch } from './net/throttle';

/**
 * Backup source for greenway / trail data when BOTH Overpass and Postpass are down (as in the
 * live logs): Photon, komoot's free OpenStreetMap search — the same service the search box uses,
 * which keeps working. Each result is one OSM way piece with its centre point and bounding box,
 * enough to aim routes ALONG a greenbelt or trail system.
 */
const PHOTON_URL = 'https://photon.komoot.io/api/';

const SEARCHES: Record<'run' | 'road_bike' | 'trail', { q: string; values: RegExp }[]> = {
  run: [
    { q: 'greenbelt', values: /^(cycleway|path|footway|pedestrian)$/ },
    { q: 'greenway', values: /^(cycleway|path|footway|pedestrian)$/ },
    { q: 'river path', values: /^(cycleway|path|footway|pedestrian)$/ },
  ],
  road_bike: [
    { q: 'greenbelt', values: /^(cycleway|path)$/ },
    { q: 'greenway', values: /^(cycleway|path)$/ },
    { q: 'bike path', values: /^(cycleway|path)$/ },
  ],
  trail: [{ q: 'trail', values: /^(path|track|bridleway|footway)$/ }],
};

export function buildPhotonCorridorUrl(center: LatLng, q: string, radiusKm: number): string {
  const dLat = radiusKm / 111.32;
  const dLng = radiusKm / (111.32 * Math.max(0.2, Math.cos((center.lat * Math.PI) / 180)));
  const bbox = [center.lng - dLng, center.lat - dLat, center.lng + dLng, center.lat + dLat]
    .map((v) => v.toFixed(5))
    .join(',');
  return `${PHOTON_URL}?q=${encodeURIComponent(q)}&lat=${center.lat.toFixed(5)}&lon=${center.lng.toFixed(
    5
  )}&bbox=${bbox}&osm_tag=highway&limit=50&lang=en`;
}

/**
 * Photon results -> Overpass-style way elements (one point each, at the piece's centre) plus the
 * piece length estimated from its bounding box (keyed by element id).
 */
export function photonToCorridorElements(
  features: any[],
  values: RegExp,
  activity: ActivityType
): { elements: any[]; lengths: Map<number, number> } {
  const elements: any[] = [];
  const lengths = new Map<number, number>();
  for (const f of Array.isArray(features) ? features : []) {
    const p = f?.properties || {};
    const c = f?.geometry?.coordinates;
    if (p.osm_key !== 'highway' || !values.test(String(p.osm_value || '')) || !Array.isArray(c)) continue;
    const id = Number(p.osm_id);
    if (!Number.isFinite(id) || lengths.has(id)) continue;
    const [lon, lat] = c;
    const ext = p.extent; // [minLon, maxLat, maxLon, minLat]
    let lenM = 150;
    if (Array.isArray(ext) && ext.length === 4) {
      const dy = (ext[1] - ext[3]) * 111320;
      const dx = (ext[2] - ext[0]) * 111320 * Math.cos((lat * Math.PI) / 180);
      lenM = Math.max(50, Math.hypot(dx, dy));
    }
    const tags: Record<string, string> = { highway: String(p.osm_value), name: String(p.name || '') };
    // A named greenbelt / greenway found this way is treated as a paved multi-use path
    if (activity === 'road_bike' || activity === 'bike') tags.bicycle = 'designated';
    elements.push({ type: 'way', id, tags, geometry: [{ lat, lon }] });
    lengths.set(id, lenM);
  }
  return { elements, lengths };
}

export async function fetchPhotonCorridorElements(
  center: LatLng,
  radiusKm: number,
  activity: ActivityType
): Promise<{ elements: any[]; lengths: Map<number, number> }> {
  const kind = activity === 'run' ? 'run' : activity === 'road_bike' || activity === 'bike' ? 'road_bike' : 'trail';
  const elements: any[] = [];
  const lengths = new Map<number, number>();
  for (const s of SEARCHES[kind]) {
    try {
      const res = await throttledFetch(buildPhotonCorridorUrl(center, s.q, radiusKm), {}, 1100, 1);
      if (!res.ok) continue;
      const data = await res.json();
      const got = photonToCorridorElements(data?.features, s.values, activity);
      for (const el of got.elements) {
        if (lengths.has(el.id)) continue;
        elements.push(el);
        lengths.set(el.id, got.lengths.get(el.id)!);
      }
    } catch {
      // ignore: this is already the backup source
    }
  }
  return { elements, lengths };
}
