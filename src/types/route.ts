export type ActivityType = 'run' | 'road_bike' | 'mountain_bike' | 'bike' | 'hike';
export type RouteType = 'loop' | 'out_and_back' | 'gps_art' | 'point_to_point';
export type DistanceUnit = 'km' | 'mi';
export type ElevationPreference = 'flat' | 'moderate' | 'hilly';

export interface LatLng {
  lat: number;
  lng: number;
}

export interface ElevationPoint {
  distance: number; // in km or mi
  elevation: number; // in meters
  grade?: number; // in percentage
  lat: number;
  lng: number;
}

export interface RouteStats {
  distanceKm: number;
  distanceMi: number;
  elevationGainM: number;
  elevationLossM: number;
  estimatedDurationMinutes: number;
  estimatedCalories: number;
  confidenceScore?: number; // real fit score for GPS Art matching
  turnCount: number;
  highestPointM: number;
  lowestPointM: number;
  safeCrossingCount?: number;
  uncontrolledCrossingCount?: number;
}

export interface SafeCrossing {
  lat: number;
  lng: number;
  type: 'traffic_signals' | 'stop' | 'marked_crossing' | 'uncontrolled';
  name?: string;
  roadName?: string;
}

export interface TechnicalSegmentWarning {
  lat: number;
  lng: number;
  mtbScale: number;
  name?: string;
  description: string;
}

export interface GeneratedRoute {
  id: string;
  name: string;
  activity: ActivityType;
  routeType: RouteType;
  gpsArtText?: string;
  coordinates: [number, number][]; // [lat, lng] array for Leaflet
  elevationProfile: ElevationPoint[];
  /** False when real elevation could not be loaded; the chart then says so instead of drawing 0 m. */
  elevationAvailable?: boolean;
  /** Road bike: road surfaces couldn't be checked (free map-data servers unavailable). */
  surfaceUnverified?: boolean;
  /** Road bike: length (km) of unpaved / unmarked path on the route, when no all-paved route was found. */
  unpavedKm?: number;
  unpavedNames?: string[];
  /** The route misses the requested distance a little: "Closest we found: …". */
  distanceNote?: string;
  /** Crossings couldn't be checked (Postpass street data and the Overpass tag check both down). */
  crossingsUnchecked?: boolean;
  stats: RouteStats;
  safeCrossings?: SafeCrossing[];
  technicalWarnings?: TechnicalSegmentWarning[];
  gravelFallbackUsed?: boolean;
  safetyFallbackUsed?: boolean;
  terrainFocus?: string;
  surfaceType?: string;
  createdAt: string;
  startingAddress: string;
  startLocation?: LatLng;
  /** Point to Point: where the route finishes. */
  endLocation?: LatLng;
  endingAddress?: string;
}

export interface PhotonFeature {
  geometry: {
    type: 'Point';
    coordinates: [number, number]; // [lng, lat]
  };
  properties: {
    osm_id?: number;
    osm_type?: string;
    name?: string;
    housenumber?: string;
    street?: string;
    district?: string;
    city?: string;
    town?: string;
    village?: string;
    county?: string;
    state?: string;
    postcode?: string;
    country?: string;
  };
}
