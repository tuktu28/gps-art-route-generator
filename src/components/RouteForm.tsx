import React, { useState, useEffect, useRef } from 'react';
import {
  ActivityType,
  DistanceUnit,
  LatLng,
  PhotonFeature,
  RouteType,
} from '../types/route';
import { throttledFetch } from '../lib/net/throttle';
import {
  fetchHotspotCandidates,
  Hotspot,
  HOTSPOT_REFRESH_KM,
  hotspotDistanceKm,
  rankHotspots,
} from '../lib/hotspotService';
import { distanceFromTimeGoalKm, KM_PER_MI } from '../lib/paceGoal';
import {
  AlertTriangle,
  ArrowUpDown,
  Bike,
  Clock,
  Compass,
  Flag,
  Footprints,
  Info,
  Loader2,
  Locate,
  MapPin,
  Mountain,
  Plus,
  Minus,
  RefreshCw,
  Search,
  Shield,
  Sparkles,
  Trees,
  Type,
  Zap,
} from 'lucide-react';

interface RouteFormProps {
  onGenerate: (params: {
    startLocation: LatLng;
    startingAddress: string;
    activity: ActivityType;
    routeType: RouteType;
    targetDistanceKm: number;
    gpsArtText?: string;
    unit: DistanceUnit;
    userPaceSecPerKm?: number;
    endLocation?: LatLng;
    endingAddress?: string;
  }) => Promise<void>;
  isLoading: boolean;
  loadingStatus?: string;
  selectedLocation: LatLng;
  onLocationChange: (loc: LatLng, address: string) => void;
  unit: DistanceUnit;
  onUnitChange: (unit: DistanceUnit) => void;
  /** Point to Point plumbing (the finish point lives in App so the map can show / set it). */
  onRouteTypeChange?: (routeType: RouteType) => void;
  endLocation?: LatLng | null;
  endAddress?: string;
  onEndLocationChange?: (loc: LatLng | null, address: string) => void;
  pickTarget?: 'start' | 'end';
  onPickTargetChange?: (target: 'start' | 'end') => void;
  /** Point to Point: the shortest safe route already found for these points (step 1 done). */
  p2pSafest?: { start: LatLng; end: LatLng; activity: ActivityType; km: number } | null;
}

const PRESET_CITIES = [
  { name: 'Central Park, NYC', lat: 40.785091, lng: -73.968285 },
  { name: 'Hyde Park, London', lat: 51.507268, lng: -0.165730 },
  { name: 'Golden Gate, San Francisco', lat: 37.802375, lng: -122.405823 },
  { name: 'Seine River, Paris', lat: 48.856614, lng: 2.352222 },
  { name: 'Boulder Trails, Colorado', lat: 40.014986, lng: -105.270546 },
];

const DEFAULT_START = PRESET_CITIES[0];
const MIN_GOAL_DISTANCE = 0.5;
const MAX_GOAL_DISTANCE = 150;

/** Run & Hike use pace (min per mile/km); bikes use average speed (mph / km/h). */
type PacedActivity = 'run' | 'hike';
type SpeedActivity = 'road_bike' | 'mountain_bike';
const DEFAULT_PACE_SEC_PER_KM: Record<PacedActivity, number> = {
  run: (10 * 60 + 30) / KM_PER_MI, // 10:30 per mile
  hike: (20 * 60) / KM_PER_MI, // 20:00 per mile
};
const DEFAULT_SPEED_KMH: Record<SpeedActivity, number> = {
  road_bike: 16 * KM_PER_MI, // 16 mph
  mountain_bike: 9 * KM_PER_MI, // 9 mph
};

function usesSpeed(a: ActivityType): a is SpeedActivity | 'bike' {
  return a === 'road_bike' || a === 'mountain_bike' || a === 'bike';
}

const GPS_ART_SHAPES = [
  'HEART',
  'STAR',
  'PACMAN',
  'TREE',
  'DIAMOND',
  'CROWN',
  'LIGHTNING',
  'SMILE',
  'FLOWER',
  'CAT',
  'DOG',
  'HOUSE',
  'ARROW',
];

const GPS_ART_WORDS = [
  'RUN',
  '5K',
  '10K',
  'LOVE',
  'BIKE',
  'GO',
  'HI',
  'FAST',
  'TRAIL',
  'JOY',
];

const photonSessionCache = new Map<string, PhotonFeature[]>();

function formatPhotonAddress(feature: PhotonFeature): string {
  const p = feature.properties || {};
  const streetLine = [p.housenumber, p.street].filter(Boolean).join(' ').trim();
  const parts = [
    p.name,
    streetLine,
    p.district,
    p.city || p.town || p.village || p.county,
    p.state,
    p.postcode,
    p.country,
  ]
    .map((s) => (s || '').trim())
    .filter(Boolean);

  // Deduplicate adjacent identical segments (e.g. when name === streetLine or city)
  const unique: string[] = [];
  for (const part of parts) {
    if (!unique.some((u) => u.toLowerCase() === part.toLowerCase())) {
      unique.push(part);
    }
  }
  return unique.join(', ') || 'Selected Location';
}

/** "Denver, Colorado" style label used to name hotspots. */
function areaLabelOf(feature: PhotonFeature): string {
  const p = feature.properties || {};
  return (p.city || p.town || p.village || p.county || p.state || p.name || '').trim();
}

export const RouteForm: React.FC<RouteFormProps> = ({
  onGenerate,
  isLoading,
  loadingStatus,
  selectedLocation,
  onLocationChange,
  unit,
  onUnitChange,
  onRouteTypeChange,
  endLocation = null,
  endAddress = '',
  onEndLocationChange,
  pickTarget = 'start',
  onPickTargetChange,
  p2pSafest = null,
}) => {
  // Form States
  // Starts on Central Park (map + default start) but the search box itself is empty
  const [addressQuery, setAddressQuery] = useState<string>('');
  const [searchResults, setSearchResults] = useState<PhotonFeature[]>([]);
  const [isSearching, setIsSearching] = useState<boolean>(false);
  const [showDropdown, setShowDropdown] = useState<boolean>(false);
  const [geoError, setGeoError] = useState<string | null>(null);

  const [activity, setActivity] = useState<ActivityType>('run');
  const [routeType, setRouteType] = useState<RouteType>('loop');
  const [gpsArtText, setGpsArtText] = useState<string>('RUNNING');
  const [distanceValue, setDistanceValue] = useState<number>(5.0);

  // Time & Pace goal ("run 45 min at 10:30/mi" -> distance)
  const [goalMode, setGoalMode] = useState<'distance' | 'time'>('distance');
  const [goalHours, setGoalHours] = useState<number>(0);
  const [goalMinutes, setGoalMinutes] = useState<number>(45);
  const [paceSecPerKm, setPaceSecPerKm] = useState<Record<PacedActivity, number>>(DEFAULT_PACE_SEC_PER_KM);
  const [speedKmh, setSpeedKmh] = useState<Record<SpeedActivity, number>>(DEFAULT_SPEED_KMH);

  // Local hotspots (default world list until the user picks a place)
  const [localHotspots, setLocalHotspots] = useState<Hotspot[] | null>(null);
  const [hotspotsLoading, setHotspotsLoading] = useState<boolean>(false);
  const [hotspotsFailed, setHotspotsFailed] = useState<boolean>(false);
  const [hotspotRetryNonce, setHotspotRetryNonce] = useState<number>(0);
  const [areaLabel, setAreaLabel] = useState<string>('');
  const hotspotAnchorRef = useRef<LatLng | null>(null);
  const skipHotspotRefreshRef = useRef<boolean>(false);
  const [hotspotCandidates, setHotspotCandidates] = useState<Hotspot[] | null>(null);

  const searchDebounceRef = useRef<NodeJS.Timeout | null>(null);
  const searchContainerRef = useRef<HTMLDivElement>(null);

  // Point to Point: finish search box + whether the distance stretches the route
  const isP2P = routeType === 'point_to_point';
  const [endQuery, setEndQuery] = useState<string>('');
  const [endResults, setEndResults] = useState<PhotonFeature[]>([]);
  const [endSearching, setEndSearching] = useState<boolean>(false);
  const [showEndDropdown, setShowEndDropdown] = useState<boolean>(false);
  const endDebounceRef = useRef<NodeJS.Timeout | null>(null);
  const endContainerRef = useRef<HTMLDivElement>(null);
  const [p2pStretch, setP2pStretch] = useState<boolean>(false);
  const [p2pAccepted, setP2pAccepted] = useState<boolean>(false);
  // Point to Point is two steps: 1) the shortest safe route between the points, then
  // 2) keep it, or add distance and stretch the route between the same points
  const samePt = (a: LatLng, b: LatLng) => Math.abs(a.lat - b.lat) < 1e-5 && Math.abs(a.lng - b.lng) < 1e-5;
  const p2pSafestKm =
    isP2P && p2pSafest && endLocation && p2pSafest.activity === activity && samePt(p2pSafest.start, selectedLocation) && samePt(p2pSafest.end, endLocation)
      ? p2pSafest.km
      : null;
  useEffect(() => {
    // new points / activity: back to step 1
    if (p2pSafestKm === null) {
      setP2pStretch(false);
      setP2pAccepted(false);
    }
  }, [p2pSafestKm]);

  useEffect(() => {
    onRouteTypeChange?.(routeType);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [routeType]);

  // Finish set from the map (click / drag): show it in the End box
  useEffect(() => {
    if (endAddress.startsWith('Pin (')) setEndQuery(endAddress);
  }, [endAddress]);

  useEffect(() => {
    const close = (event: MouseEvent) => {
      if (endContainerRef.current && !endContainerRef.current.contains(event.target as Node)) {
        setShowEndDropdown(false);
      }
    };
    document.addEventListener('mousedown', close);
    return () => document.removeEventListener('mousedown', close);
  }, []);

  const setEnd = (loc: LatLng, label: string) => {
    onEndLocationChange?.(loc, label);
  };

  // Same Photon search as the start box, biased toward the start so "Downtown" finds the nearby one
  const handleEndInputChange = (val: string) => {
    setEndQuery(val);
    onPickTargetChange?.('end');
    if (endDebounceRef.current) clearTimeout(endDebounceRef.current);
    const trimmed = val.trim();
    if (trimmed.length < 3) {
      setEndResults([]);
      setShowEndDropdown(false);
      return;
    }
    const bias = `&lat=${selectedLocation.lat.toFixed(3)}&lon=${selectedLocation.lng.toFixed(3)}`;
    const cacheKey = `${trimmed.toLowerCase()}|${selectedLocation.lat.toFixed(2)},${selectedLocation.lng.toFixed(2)}`;
    const apply = (features: PhotonFeature[]) => {
      setEndResults(features);
      setShowEndDropdown(true);
      if (features.length > 0) {
        const [lng, lat] = features[0].geometry.coordinates;
        if (Number.isFinite(lat) && Number.isFinite(lng)) setEnd({ lat, lng }, formatPhotonAddress(features[0]));
      }
    };
    if (photonSessionCache.has(cacheKey)) {
      apply(photonSessionCache.get(cacheKey)!);
      return;
    }
    setEndSearching(true);
    endDebounceRef.current = setTimeout(async () => {
      try {
        const response = await throttledFetch(
          `https://photon.komoot.io/api/?q=${encodeURIComponent(trimmed)}&limit=5${bias}`,
          {},
          1000,
          1
        );
        if (response.ok) {
          const data = await response.json();
          const features: PhotonFeature[] = Array.isArray(data?.features) ? data.features : [];
          photonSessionCache.set(cacheKey, features);
          apply(features);
        }
      } catch (err) {
        console.error('Geocoding error:', err);
      } finally {
        setEndSearching(false);
      }
    }, 450);
  };

  const handleSelectEndResult = (feature: PhotonFeature) => {
    const [lng, lat] = feature.geometry.coordinates;
    const formatted = formatPhotonAddress(feature);
    setEnd({ lat, lng }, formatted);
    setEndQuery(formatted);
    setShowEndDropdown(false);
  };

  const handleSwapPoints = () => {
    if (!endLocation) return;
    const oldStart = { ...selectedLocation };
    const oldStartLabel =
      addressQuery.trim() || `Pin (${selectedLocation.lat.toFixed(4)}, ${selectedLocation.lng.toFixed(4)})`;
    const oldEndLabel = endQuery.trim() || endAddress || `Pin (${endLocation.lat.toFixed(4)}, ${endLocation.lng.toFixed(4)})`;
    skipHotspotRefreshRef.current = true;
    onLocationChange({ ...endLocation }, oldEndLabel);
    setAddressQuery(oldEndLabel);
    setEnd(oldStart, oldStartLabel);
    setEndQuery(oldStartLabel);
  };

  // Close dropdown on click outside
  useEffect(() => {
    const handleClickOutside = (event: MouseEvent) => {
      if (searchContainerRef.current && !searchContainerRef.current.contains(event.target as Node)) {
        setShowDropdown(false);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, []);

  // Sync address if selectedLocation is changed externally (e.g. via map click)
  useEffect(() => {
    // When location updates without an explicit addressQuery match
    // (Point to Point: an empty Start box also shows the pin, so both points are visible)
    if (addressQuery.startsWith('Pin (') || addressQuery.startsWith('GPS (') || (isP2P && !addressQuery.trim())) {
      setAddressQuery(`Pin (${selectedLocation.lat.toFixed(4)}, ${selectedLocation.lng.toFixed(4)})`);
    }
  }, [selectedLocation]);

  // Debounced Photon search-as-you-type geocoding with 1 req/s throttle + session cache (C-10)
  const handleAddressInputChange = (val: string) => {
    setAddressQuery(val);
    setGeoError(null);
    if (searchDebounceRef.current) clearTimeout(searchDebounceRef.current);

    const trimmed = val.trim();
    if (trimmed.length < 3) {
      setSearchResults([]);
      setShowDropdown(false);
      return;
    }

    const cacheKey = trimmed.toLowerCase();
    if (photonSessionCache.has(cacheKey)) {
      const cached = photonSessionCache.get(cacheKey)!;
      setSearchResults(cached);
      setShowDropdown(true);
      if (cached.length > 0) {
        const [lng, lat] = cached[0].geometry.coordinates;
        setAreaLabel(areaLabelOf(cached[0]));
        onLocationChange({ lat, lng }, formatPhotonAddress(cached[0]));
      }
      return;
    }

    setIsSearching(true);
    searchDebounceRef.current = setTimeout(async () => {
      try {
        const response = await throttledFetch(
          `https://photon.komoot.io/api/?q=${encodeURIComponent(trimmed)}&limit=5`,
          {},
          1000,
          1
        );
        if (response.ok) {
          const data = await response.json();
          const features: PhotonFeature[] = Array.isArray(data?.features) ? data.features : [];
          photonSessionCache.set(cacheKey, features);
          setSearchResults(features);
          setShowDropdown(true);

          if (features.length > 0) {
            const [firstLng, firstLat] = features[0].geometry.coordinates;
            if (Number.isFinite(firstLat) && Number.isFinite(firstLng)) {
              setAreaLabel(areaLabelOf(features[0]));
              onLocationChange({ lat: firstLat, lng: firstLng }, formatPhotonAddress(features[0]));
            }
          }
        }
      } catch (err) {
        console.error('Geocoding error:', err);
      } finally {
        setIsSearching(false);
      }
    }, 450);
  };

  const handleKeyDown = async (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter' && searchResults.length > 0) {
      e.preventDefault();
      handleSelectPhotonResult(searchResults[0]);
    }
  };

  const handleSelectPhotonResult = (feature: PhotonFeature) => {
    const [lng, lat] = feature.geometry.coordinates;
    const formatted = formatPhotonAddress(feature);
    setAreaLabel(areaLabelOf(feature));
    onLocationChange({ lat, lng }, formatted);
    setAddressQuery(formatted);
    setShowDropdown(false);
  };

  const handleSelectPreset = (city: { name: string; lat: number; lng: number }) => {
    onLocationChange({ lat: city.lat, lng: city.lng }, city.name);
    setAddressQuery(city.name);
    setShowDropdown(false);
    setGeoError(null);
  };

  const handleSelectHotspot = (spot: Hotspot) => {
    const label = areaLabel && !spot.name.includes(areaLabel) ? `${spot.name}, ${areaLabel}` : spot.name;
    // Point to Point: the chip fills whichever point is active
    if (isP2P && pickTarget === 'end') {
      setEnd({ lat: spot.lat, lng: spot.lng }, label);
      setEndQuery(label);
      setShowEndDropdown(false);
      return;
    }
    // Picking a hotspot moves the pin inside the same area: keep the current list
    skipHotspotRefreshRef.current = true;
    onLocationChange({ lat: spot.lat, lng: spot.lng }, label);
    setAddressQuery(label);
    setShowDropdown(false);
    setGeoError(null);
    if (isP2P && !endLocation) onPickTargetChange?.('end');
  };

  // Refresh hotspots when the start moves to a new area (search, GPS, or a far map click)
  useEffect(() => {
    if (skipHotspotRefreshRef.current) {
      skipHotspotRefreshRef.current = false;
      return;
    }
    const isDefaultStart =
      hotspotAnchorRef.current === null &&
      hotspotDistanceKm(selectedLocation, DEFAULT_START) < 0.05;
    if (isDefaultStart) return; // nothing entered yet: keep the default list
    if (
      hotspotAnchorRef.current &&
      hotspotDistanceKm(selectedLocation, hotspotAnchorRef.current) < HOTSPOT_REFRESH_KM
    ) {
      return;
    }
    if (isLoading) return; // don't compete with route generation for the map servers

    let cancelled = false;
    const loc = { ...selectedLocation };
    // Cancelled when the pin moves again or a route starts generating (frees the map server)
    const abort = new AbortController();
    const timer = setTimeout(async () => {
      setHotspotsLoading(true);
      setHotspotsFailed(false);
      const found = await fetchHotspotCandidates(loc, abort.signal);
      if (cancelled) return;
      setHotspotsLoading(false);
      if (found) {
        hotspotAnchorRef.current = loc;
        setHotspotCandidates(found);
      } else {
        // Map servers unreachable: say so (with a Retry chip) instead of silently keeping the old list
        setHotspotsFailed(true);
      }
    }, 1200);
    return () => {
      cancelled = true;
      clearTimeout(timer);
      abort.abort();
      setHotspotsLoading(false);
    };
  }, [selectedLocation, isLoading, hotspotRetryNonce]);

  // Re-rank for the selected activity (no extra network calls)
  useEffect(() => {
    setLocalHotspots(hotspotCandidates ? rankHotspots(hotspotCandidates, activity) : null);
  }, [hotspotCandidates, activity]);

  const handleGeolocate = () => {
    setGeoError(null);
    if (!navigator.geolocation) {
      setGeoError('Geolocation is not supported by your browser.');
      return;
    }
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        const lat = pos.coords.latitude;
        const lng = pos.coords.longitude;
        onLocationChange({ lat, lng }, 'Current Device Location');
        setAddressQuery(`GPS (${lat.toFixed(4)}, ${lng.toFixed(4)})`);
      },
      (err) => {
        setGeoError(`Location unavailable: ${err.message}`);
      }
    );
  };

  const adjustDistance = (delta: number) => {
    setDistanceValue((prev) => {
      const next = Math.max(0.5, Math.min(100, parseFloat((prev + delta).toFixed(1))));
      return next;
    });
  };

  // ---- Time & Pace -------------------------------------------------------
  const unitKm = unit === 'km' ? 1 : KM_PER_MI;
  const speedMode = usesSpeed(activity);
  const pacedKey: PacedActivity = activity === 'hike' ? 'hike' : 'run';
  const speedKey: SpeedActivity = activity === 'mountain_bike' ? 'mountain_bike' : 'road_bike';
  const currentPaceSecPerKm = speedMode ? 3600 / speedKmh[speedKey] : paceSecPerKm[pacedKey];

  const paceSecPerUnit = Math.round(paceSecPerKm[pacedKey] * unitKm);
  const paceMin = Math.floor(paceSecPerUnit / 60);
  const paceSec = paceSecPerUnit % 60;
  const speedPerUnit = Math.round((speedKmh[speedKey] / unitKm) * 10) / 10;

  const setPace = (min: number, sec: number) => {
    // 0:00 is allowed while typing (the form then asks for a pace instead of snapping back)
    const total = Math.max(0, min) * 60 + Math.max(0, Math.min(59, sec));
    setPaceSecPerKm((prev) => ({ ...prev, [pacedKey]: total / unitKm }));
  };
  // What the pace boxes show while being edited: the raw text, so a box can be emptied
  const [paceDraft, setPaceDraft] = useState<{ min: string; sec: string } | null>(null);
  const pad2 = (n: number) => String(n).padStart(2, '0');
  const editPace = (field: 'min' | 'sec', raw: string) => {
    const text = raw.replace(/[^0-9]/g, '').slice(0, 2);
    const draft = { min: paceDraft?.min ?? String(paceMin), sec: paceDraft?.sec ?? pad2(paceSec), [field]: text };
    setPaceDraft(draft);
    setPace(parseInt(draft.min, 10) || 0, Math.min(59, parseInt(draft.sec, 10) || 0));
  };
  const setSpeed = (v: number) => {
    if (v > 0) setSpeedKmh((prev) => ({ ...prev, [speedKey]: v * unitKm }));
  };

  const goalTotalMinutes = Math.max(0, goalHours) * 60 + Math.max(0, goalMinutes);
  const timeGoalDistanceKm = distanceFromTimeGoalKm(goalTotalMinutes, currentPaceSecPerKm);
  const timeGoalDistanceInUnit = Math.round((timeGoalDistanceKm / unitKm) * 100) / 100;
  const timeGoalError =
    goalMode !== 'time'
      ? null
      : goalTotalMinutes <= 0
      ? 'Enter a time goal.'
      : !(currentPaceSecPerKm > 0)
      ? 'Enter a pace.'
      : timeGoalDistanceInUnit < MIN_GOAL_DISTANCE
      ? `That's only ${timeGoalDistanceInUnit} ${unit}. Minimum is ${MIN_GOAL_DISTANCE} ${unit}.`
      : timeGoalDistanceInUnit > MAX_GOAL_DISTANCE
      ? `That works out to ${timeGoalDistanceInUnit} ${unit}. Maximum is ${MAX_GOAL_DISTANCE} ${unit}.`
      : null;

  const fmtUnit = (km: number) => (unit === 'km' ? km : km / KM_PER_MI).toFixed(1);
  const p2pTargetKmNow = goalMode === 'time' ? timeGoalDistanceKm : unit === 'km' ? distanceValue : distanceValue * KM_PER_MI;
  const p2pTooShort = isP2P && p2pStretch && p2pSafestKm !== null && p2pTargetKmNow <= p2pSafestKm * 1.02;
  const startAddDistance = () => {
    if (p2pSafestKm === null) return;
    const inUnit = unit === 'km' ? p2pSafestKm : p2pSafestKm / KM_PER_MI;
    setGoalMode('distance');
    setDistanceValue(Math.ceil((inUnit + 1) * 2) / 2); // safest + about 1 mi / km, on a half step
    setP2pAccepted(false);
    setP2pStretch(true);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isP2P && !endLocation) return;
    if (timeGoalError && !(isP2P && !p2pStretch)) return;
    if (isP2P && p2pStretch && p2pTooShort) return;
    const distanceInKm =
      goalMode === 'time' ? timeGoalDistanceKm : unit === 'km' ? distanceValue : distanceValue * KM_PER_MI;

    // Search box can be empty (default start): describe the pin instead
    const typed = addressQuery.trim();
    const startingAddress =
      typed ||
      (hotspotDistanceKm(selectedLocation, DEFAULT_START) < 0.05
        ? DEFAULT_START.name
        : `Pin (${selectedLocation.lat.toFixed(4)}, ${selectedLocation.lng.toFixed(4)})`);

    const p2pDirect = isP2P && !p2pStretch;
    await onGenerate({
      startLocation: selectedLocation,
      startingAddress,
      activity,
      routeType,
      // Point to Point with no distance: 0 = the direct (safest / greenest) way
      targetDistanceKm: p2pDirect ? 0 : distanceInKm,
      gpsArtText: routeType === 'gps_art' ? gpsArtText : undefined,
      unit,
      userPaceSecPerKm: goalMode === 'time' && !p2pDirect ? currentPaceSecPerKm : undefined,
      endLocation: isP2P && endLocation ? endLocation : undefined,
      endingAddress: isP2P
        ? endQuery.trim() || endAddress || (endLocation ? `Pin (${endLocation.lat.toFixed(4)}, ${endLocation.lng.toFixed(4)})` : undefined)
        : undefined,
    });
  };

  // Preset Distance Chips (including 20 miles and 26.2 marathon miles)
  const distancePresets = unit === 'mi'
    ? [3.1, 5.0, 6.2, 10.0, 13.1, 20.0, 26.2]
    : [5.0, 8.0, 10.0, 15.0, 21.1, 32.2, 42.2];

  return (
    <form
      id="route-generator-form"
      onSubmit={handleSubmit}
      className="flex-1 flex flex-col justify-between gap-4 text-[#1E2A24] dark:text-[#E8EAE6]"
    >
      <div className="flex flex-col gap-4">
        {/* 1. Address Search / Starting Location */}
        <div ref={searchContainerRef} className="relative flex flex-col gap-1.5">
        <label className="text-xs font-semibold text-stone-700 dark:text-stone-300 flex items-center justify-between">
          <span className="flex items-center gap-1.5">
            <MapPin className="w-3.5 h-3.5 text-[#C86432]" />
            {isP2P ? 'Start Point' : 'Starting Location'}
            {isP2P && pickTarget === 'start' && (
              <span className="text-[9px] font-semibold uppercase tracking-wide px-1.5 py-px rounded bg-[#2D4F3E]/10 text-[#2D4F3E] dark:text-[#7EB89B]">
                map click sets this
              </span>
            )}
          </span>
          <button
            type="button"
            onClick={handleGeolocate}
            id="geolocate-me-btn"
            className="text-[11px] text-[#2D4F3E] dark:text-[#7EB89B] hover:underline flex items-center gap-1 transition-colors cursor-pointer font-medium"
          >
            <Locate className="w-3 h-3 text-[#C86432]" /> Use My GPS
          </button>
        </label>

        <div className="relative">
          <input
            type="text"
            id="address-search-input"
            value={addressQuery}
            title={addressQuery}
            onChange={(e) => handleAddressInputChange(e.target.value)}
            onKeyDown={handleKeyDown}
            onFocus={() => {
              if (searchResults.length > 0) setShowDropdown(true);
              if (isP2P) onPickTargetChange?.('start');
            }}
            placeholder="Search address, park, or click on map..."
            className={`w-full pl-9 pr-8 py-2.5 rounded-xl bg-white dark:bg-[#19201D] border ${
              isP2P && pickTarget === 'start' ? 'border-[#2D4F3E] dark:border-[#5C8E76]' : 'border-[#E5DFD3] dark:border-[#2E3C34]'
            } text-xs text-[#1E2A24] dark:text-[#E8EAE6] placeholder-stone-400 dark:placeholder-stone-500 focus:outline-none focus:border-[#2D4F3E] dark:focus:border-[#5C8E76] focus:ring-1 focus:ring-[#2D4F3E] dark:focus:ring-[#5C8E76] transition-all shadow-sm`}
          />
          <Search className="w-4 h-4 text-stone-400 dark:text-stone-500 absolute left-3 top-3 pointer-events-none" />
          {isSearching && (
            <Loader2 className="w-3.5 h-3.5 text-[#2D4F3E] dark:text-[#7EB89B] animate-spin absolute right-3 top-3" />
          )}
        </div>

        {geoError && (
          <div className="text-[11px] text-amber-700 dark:text-amber-400 px-1">
            {geoError}
          </div>
        )}

        {/* Point to Point: End point (search, hotspot chip, or map click) */}
        {isP2P && (
          <div ref={endContainerRef} className="relative flex flex-col gap-1.5 pt-1">
            <label className="text-xs font-semibold text-stone-700 dark:text-stone-300 flex items-center justify-between">
              <span className="flex items-center gap-1.5">
                <Flag className="w-3.5 h-3.5 text-[#C86432]" />
                End Point
                {pickTarget === 'end' && (
                  <span className="text-[9px] font-semibold uppercase tracking-wide px-1.5 py-px rounded bg-[#C86432]/10 text-[#C86432]">
                    map click sets this
                  </span>
                )}
              </span>
              <button
                type="button"
                id="swap-points-btn"
                onClick={handleSwapPoints}
                disabled={!endLocation}
                title="Swap start and end"
                className="text-[11px] text-[#2D4F3E] dark:text-[#7EB89B] hover:underline flex items-center gap-1 transition-colors cursor-pointer font-medium disabled:opacity-40 disabled:cursor-not-allowed disabled:no-underline"
              >
                <ArrowUpDown className="w-3 h-3" /> Swap
              </button>
            </label>
            <div className="relative">
              <input
                type="text"
                id="end-search-input"
                value={endQuery}
                title={endQuery}
                onChange={(e) => handleEndInputChange(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && endResults.length > 0) {
                    e.preventDefault();
                    handleSelectEndResult(endResults[0]);
                  }
                }}
                onFocus={() => {
                  onPickTargetChange?.('end');
                  setShowDropdown(false);
                  if (endResults.length > 0) setShowEndDropdown(true);
                }}
                placeholder="Search, pick a hotspot, or click the map..."
                className={`w-full pl-9 pr-8 py-2.5 rounded-xl bg-white dark:bg-[#19201D] border ${
                  pickTarget === 'end' ? 'border-[#C86432]' : 'border-[#E5DFD3] dark:border-[#2E3C34]'
                } text-xs text-[#1E2A24] dark:text-[#E8EAE6] placeholder-stone-400 dark:placeholder-stone-500 focus:outline-none focus:border-[#C86432] focus:ring-1 focus:ring-[#C86432] transition-all shadow-sm`}
              />
              <Flag className="w-4 h-4 text-stone-400 dark:text-stone-500 absolute left-3 top-3 pointer-events-none" />
              {endSearching && (
                <Loader2 className="w-3.5 h-3.5 text-[#C86432] animate-spin absolute right-3 top-3" />
              )}
            </div>
            {showEndDropdown && endResults.length > 0 && (
              <div className="absolute top-full mt-1 left-0 right-0 z-50 rounded-xl bg-white dark:bg-[#19201D] border border-[#E5DFD3] dark:border-[#2E3C34] shadow-xl p-1 backdrop-blur-lg flex flex-col gap-0.5 max-h-60 overflow-y-auto">
                {endResults.map((feature, idx) => (
                  <button
                    key={`end_${feature.properties?.osm_id ?? idx}_${idx}`}
                    type="button"
                    onClick={() => handleSelectEndResult(feature)}
                    className="w-full text-left px-3 py-2 rounded-lg text-xs text-stone-700 dark:text-stone-200 hover:bg-[#F4EFE6] dark:hover:bg-[#25302A] hover:text-[#C86432] transition-colors flex items-start gap-2 cursor-pointer"
                  >
                    <Flag className="w-3.5 h-3.5 text-stone-400 shrink-0 mt-0.5" />
                    <span className="truncate">{formatPhotonAddress(feature)}</span>
                  </button>
                ))}
                <div className="px-3 py-1 border-t border-[#E5DFD3] dark:border-[#2E3C34] text-[10px] text-stone-400">
                  Search via Photon · &copy; OpenStreetMap contributors
                </div>
              </div>
            )}
          </div>
        )}

        {/* Quick hotspots row */}
        <div className="flex flex-wrap items-center gap-1.5 py-1 min-w-0">
          <span
            className="text-[10px] text-stone-500 dark:text-stone-400 font-medium whitespace-nowrap"
            title={localHotspots && areaLabel ? `Popular spots near ${areaLabel}` : undefined}
          >
            {isP2P ? (pickTarget === 'end' ? 'Hotspots → End:' : 'Hotspots → Start:') : 'Hotspots:'}
          </span>
          {hotspotsLoading && (
            <Loader2 className="w-3 h-3 text-[#2D4F3E] dark:text-[#7EB89B] animate-spin shrink-0" />
          )}
          {hotspotsLoading && (
            <span className="text-[10px] text-stone-400 whitespace-nowrap">Finding nearby spots…</span>
          )}
          {hotspotsFailed && !hotspotsLoading && (
            <button
              type="button"
              id="hotspots-retry-btn"
              onClick={() => setHotspotRetryNonce((n) => n + 1)}
              title="The free map server didn't answer. Try again."
              className="px-2 py-0.5 rounded-md bg-amber-50 dark:bg-amber-900/20 hover:bg-amber-100 text-[10px] text-amber-800 dark:text-amber-300 whitespace-nowrap border border-amber-200 dark:border-amber-800 transition-colors cursor-pointer"
            >
              Couldn&apos;t load nearby spots · Retry
            </button>
          )}
          {localHotspots && localHotspots.length === 0 && !hotspotsLoading && (
            <span className="text-[10px] text-stone-400 whitespace-nowrap">None found nearby</span>
          )}
          {localHotspots?.map((spot) => (
            <button
              key={`${spot.name}_${spot.lat.toFixed(4)}`}
              type="button"
              onClick={() => handleSelectHotspot(spot)}
              title={`${spot.name} (${spot.distanceKm.toFixed(1)} km away)`}
              className="px-2 py-0.5 rounded-md bg-[#F4EFE6] dark:bg-[#25302A] hover:bg-[#EAE4D7] dark:hover:bg-[#324038] text-[10px] text-stone-700 dark:text-stone-300 whitespace-nowrap max-w-full truncate border border-[#E5DFD3] dark:border-[#2E3C34] transition-colors cursor-pointer"
            >
              {spot.name.length > 28 ? `${spot.name.slice(0, 27)}…` : spot.name}
            </button>
          ))}
          {!localHotspots && PRESET_CITIES.map((city) => (
            <button
              key={city.name}
              type="button"
              onClick={() => handleSelectPreset(city)}
              className="px-2 py-0.5 rounded-md bg-[#F4EFE6] dark:bg-[#25302A] hover:bg-[#EAE4D7] dark:hover:bg-[#324038] text-[10px] text-stone-700 dark:text-stone-300 whitespace-nowrap max-w-full truncate border border-[#E5DFD3] dark:border-[#2E3C34] transition-colors cursor-pointer"
            >
              {city.name.split(',')[0]}
            </button>
          ))}
        </div>

        {/* Photon Search Dropdown with OSM attribution (C-10) */}
        {showDropdown && searchResults.length > 0 && (
          <div className="absolute top-16 left-0 right-0 z-50 rounded-xl bg-white dark:bg-[#19201D] border border-[#E5DFD3] dark:border-[#2E3C34] shadow-xl p-1 backdrop-blur-lg flex flex-col gap-0.5 max-h-60 overflow-y-auto">
            {searchResults.map((feature, idx) => {
              const label = formatPhotonAddress(feature);
              return (
                <button
                  key={`${feature.properties?.osm_id ?? idx}_${idx}`}
                  type="button"
                  onClick={() => handleSelectPhotonResult(feature)}
                  className="w-full text-left px-3 py-2 rounded-lg text-xs text-stone-700 dark:text-stone-200 hover:bg-[#F4EFE6] dark:hover:bg-[#25302A] hover:text-[#2D4F3E] dark:hover:text-[#7EB89B] transition-colors flex items-start gap-2 cursor-pointer"
                >
                  <MapPin className="w-3.5 h-3.5 text-stone-400 shrink-0 mt-0.5" />
                  <span className="truncate">{label}</span>
                </button>
              );
            })}
            <div className="px-3 py-1 border-t border-[#E5DFD3] dark:border-[#2E3C34] text-[10px] text-stone-400">
              Search via Photon · &copy; OpenStreetMap contributors
            </div>
          </div>
        )}
      </div>

      {/* 2. Activity Selector */}
      <div className="flex flex-col gap-1.5">
        <label className="text-xs font-semibold text-stone-700 dark:text-stone-300">Activity Type</label>
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
          {(
            [
              { id: 'run', label: 'Run', icon: Footprints, color: 'text-[#2D4F3E] dark:text-[#7EB89B]' },
              { id: 'road_bike', label: 'Road Bike', icon: Bike, color: 'text-[#C86432]' },
              { id: 'mountain_bike', label: 'Mountain Bike', icon: Trees, color: 'text-sky-600 dark:text-sky-400' },
              { id: 'hike', label: 'Hike', icon: Mountain, color: 'text-[#8C6838]' },
            ] as const
          ).map((item) => {
            const Icon = item.icon;
            const isSelected = activity === item.id || (item.id === 'road_bike' && activity === 'bike');
            return (
              <button
                key={item.id}
                type="button"
                id={`activity-btn-${item.id}`}
                onClick={() => setActivity(item.id)}
                className={`py-2.5 px-2 rounded-xl border flex flex-col items-center gap-1 transition-all cursor-pointer ${
                  isSelected
                    ? item.id === 'mountain_bike'
                      ? 'bg-sky-500/10 dark:bg-sky-500/20 border-sky-600 dark:border-sky-500 shadow-sm text-sky-800 dark:text-sky-300 font-semibold'
                      : item.id === 'road_bike'
                      ? 'bg-[#C86432]/10 dark:bg-[#C86432]/25 border-[#C86432] shadow-sm text-[#C86432] font-semibold'
                      : item.id === 'hike'
                      ? 'bg-[#8C6838]/10 dark:bg-[#8C6838]/25 border-[#8C6838] shadow-sm text-[#8C6838] dark:text-[#DFBD84] font-semibold'
                      : 'bg-[#2D4F3E]/10 dark:bg-[#3D6B56]/25 border-[#2D4F3E] dark:border-[#5C8E76] shadow-sm text-[#2D4F3E] dark:text-[#E8EAE6] font-semibold'
                    : 'bg-white dark:bg-[#19201D] border-[#E5DFD3] dark:border-[#2E3C34] text-stone-600 dark:text-stone-400 hover:bg-[#F4EFE6] dark:hover:bg-[#25302A]'
                }`}
              >
                <Icon className={`w-4 h-4 ${isSelected ? item.color : 'text-stone-400'}`} />
                <span className="text-xs text-center font-medium">{item.label}</span>
              </button>
            );
          })}
        </div>

        {/* Activity Terrain Bias Feedback */}
        {activity === 'run' && (
          <div className="flex items-start gap-2 p-2.5 rounded-xl bg-[#2D4F3E]/8 dark:bg-[#3D6B56]/15 border border-[#2D4F3E]/20 text-[11px] text-stone-700 dark:text-stone-300 animate-fadeIn">
            <Footprints className="w-3.5 h-3.5 text-[#2D4F3E] dark:text-[#7EB89B] shrink-0 mt-0.5" />
            <span>
              <strong className="text-[#2D4F3E] dark:text-[#7EB89B]">Greenway, Park &amp; Calm Road Layout:</strong> Maps paved segments cleanly onto street centerlines (never zig-zagging sidewalks) to minimize watch turn alerts while connecting greenways, greenbelts, and parks.
            </span>
          </div>
        )}

        {(activity === 'road_bike' || activity === 'bike') && (
          <div className="flex items-start gap-2 p-2.5 rounded-xl bg-[#C86432]/10 dark:bg-[#C86432]/20 border border-[#C86432]/30 text-[11px] text-stone-700 dark:text-stone-300 animate-fadeIn">
            <Bike className="w-3.5 h-3.5 text-[#C86432] shrink-0 mt-0.5" />
            <span>
              <strong className="text-[#C86432]">Road Bike (Strict Paved):</strong> Prioritizes designated bike lanes, paved greenways, and low-stress bike-friendly roads. Never routes onto unpaved trails, dirt, or loose gravel.
            </span>
          </div>
        )}

        {activity === 'mountain_bike' && (
          <div className="flex items-start gap-2 p-2.5 rounded-xl bg-sky-500/10 dark:bg-sky-500/15 border border-sky-500/30 text-[11px] text-stone-700 dark:text-stone-300 animate-fadeIn">
            <Trees className="w-3.5 h-3.5 text-sky-600 dark:text-sky-400 shrink-0 mt-0.5" />
            <span>
              <strong className="text-sky-700 dark:text-sky-400">Mountain Bike (±10% Margin):</strong> Seeks singletrack and forest trails with a ±10% distance tolerance. Falls back gracefully to gravel multi-use paths if singletrack is unavailable, and flags technical sections (S3+).
            </span>
          </div>
        )}

        {activity === 'hike' && (
          <div className="flex items-start gap-2 p-2.5 rounded-xl bg-[#8C6838]/10 dark:bg-[#8C6838]/20 border border-[#8C6838]/30 text-[11px] text-stone-700 dark:text-stone-300 animate-fadeIn">
            <Mountain className="w-3.5 h-3.5 text-[#8C6838] dark:text-[#DFBD84] shrink-0 mt-0.5" />
            <span>
              <strong className="text-[#8C6838] dark:text-[#DFBD84]">Nature Trail Priority:</strong> Routes seek unpaved nature trails, designated hiking footpaths, nature reserve tracks, and elevation singletracks.
            </span>
          </div>
        )}
      </div>

      {/* 3. Route Type Selector */}
      <div className="flex flex-col gap-1.5">
        <label className="text-xs font-semibold text-stone-700 dark:text-stone-300">Route Geometry</label>
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
          {(
            [
              { id: 'loop', label: 'Loop', icon: RefreshCw },
              { id: 'out_and_back', label: 'Out & Back', icon: Compass },
              { id: 'point_to_point', label: 'Point to Point', icon: Flag },
              { id: 'gps_art', label: 'GPS Art', icon: Sparkles },
            ] as const
          ).map((item) => {
            const Icon = item.icon;
            const isSelected = routeType === item.id;
            return (
              <button
                key={item.id}
                type="button"
                id={`route-type-btn-${item.id}`}
                onClick={() => setRouteType(item.id)}
                className={`py-2.5 px-2 rounded-xl border flex flex-col items-center gap-1 transition-all cursor-pointer ${
                  isSelected
                    ? item.id === 'gps_art'
                      ? 'bg-[#8A4A72]/10 dark:bg-[#8A4A72]/25 border-[#8A4A72] text-[#8A4A72] dark:text-[#E1B8D4] font-semibold'
                      : 'bg-[#2D4F3E]/10 dark:bg-[#3D6B56]/25 border-[#2D4F3E] dark:border-[#5C8E76] shadow-sm text-[#2D4F3E] dark:text-[#E8EAE6] font-semibold'
                    : 'bg-white dark:bg-[#19201D] border-[#E5DFD3] dark:border-[#2E3C34] text-stone-600 dark:text-stone-400 hover:bg-[#F4EFE6] dark:hover:bg-[#25302A]'
                }`}
              >
                <Icon
                  className={`w-4 h-4 ${
                    isSelected
                      ? item.id === 'gps_art'
                        ? 'text-[#8A4A72] dark:text-[#E1B8D4]'
                        : 'text-[#2D4F3E] dark:text-[#7EB89B]'
                      : 'text-stone-400'
                  }`}
                />
                <span className="text-xs text-center leading-tight">{item.label}</span>
              </button>
            );
          })}
        </div>
      </div>

      {/* 4. CONDITIONAL LOGIC: GPS Art Text Input & Controls */}
      {routeType === 'gps_art' && (
        <div className="p-3.5 rounded-2xl bg-[#8A4A72]/10 dark:bg-[#8A4A72]/20 border border-[#8A4A72]/30 flex flex-col gap-3">
          <div className="flex flex-col gap-1.5">
            <label className="text-xs font-semibold text-[#8A4A72] dark:text-[#E1B8D4] flex items-center justify-between">
              <span className="flex items-center gap-1.5">
                <Type className="w-3.5 h-3.5 text-[#8A4A72] dark:text-[#E1B8D4]" />
                GPS Art Character / Shape
              </span>
              <span className="text-[10px] text-stone-500 font-mono">Letters A-Z, 0-9 & Shapes</span>
            </label>
            <input
              type="text"
              id="gps-art-text-input"
              value={gpsArtText}
              onChange={(e) => {
                // Strictly filter to uppercase letters, numbers, and single spaces
                const clean = e.target.value.replace(/[^a-zA-Z0-9 ]/g, '').toUpperCase();
                setGpsArtText(clean);
              }}
              placeholder="e.g. HEART, STAR, 5K, RUN"
              maxLength={14}
              className="w-full px-3 py-2.5 rounded-xl bg-white dark:bg-[#19201D] border border-[#8A4A72]/40 text-sm font-mono font-bold tracking-wider text-[#8A4A72] dark:text-[#E1B8D4] focus:outline-none focus:border-[#8A4A72] uppercase shadow-xs"
            />
          </div>

          {/* Quick Preset Shapes */}
          <div className="flex flex-col gap-1">
            <span className="text-[10px] text-[#8A4A72] dark:text-[#E1B8D4] font-semibold">Preset Shapes:</span>
            <div className="flex items-center gap-1.5 flex-wrap">
              {GPS_ART_SHAPES.map((shape) => (
                <button
                  key={shape}
                  type="button"
                  onClick={() => setGpsArtText(shape)}
                  className={`px-2 py-0.5 rounded-md text-[10px] font-mono border transition-all cursor-pointer ${
                    gpsArtText === shape
                      ? 'bg-[#8A4A72] text-white border-[#8A4A72] font-bold shadow-xs'
                      : 'bg-white/90 dark:bg-[#19201D] text-[#8A4A72] dark:text-[#E1B8D4] border-[#8A4A72]/30 hover:bg-[#8A4A72]/15'
                  }`}
                >
                  {shape}
                </button>
              ))}
            </div>
          </div>

          {/* Quick Preset Words */}
          <div className="flex flex-col gap-1">
            <span className="text-[10px] text-[#8A4A72] dark:text-[#E1B8D4] font-semibold">Preset Words:</span>
            <div className="flex items-center gap-1.5 flex-wrap">
              {GPS_ART_WORDS.map((word) => (
                <button
                  key={word}
                  type="button"
                  onClick={() => setGpsArtText(word)}
                  className={`px-2 py-0.5 rounded-md text-[10px] font-mono border transition-all cursor-pointer ${
                    gpsArtText === word
                      ? 'bg-[#8A4A72] text-white border-[#8A4A72] font-bold shadow-xs'
                      : 'bg-white/90 dark:bg-[#19201D] text-[#8A4A72] dark:text-[#E1B8D4] border-[#8A4A72]/30 hover:bg-[#8A4A72]/15'
                  }`}
                >
                  {word}
                </button>
              ))}
            </div>
          </div>
        </div>
      )}

      {/* 5. Target Distance: Now shown for all route types */}
      <div className="flex flex-col gap-2.5 p-3.5 rounded-2xl bg-white dark:bg-[#19201D] border border-[#E5DFD3] dark:border-[#2E3C34] shadow-sm">
        {isP2P && (
          <div className="flex flex-col gap-2" id="p2p-steps">
            {p2pSafestKm === null ? (
              <p className="text-[11px] text-stone-600 dark:text-stone-300">
                <strong>Step 1:</strong> find the shortest safe route between your points (greenways, trails and signalized
                crossings first). Then you can keep it or add distance.
              </p>
            ) : !p2pStretch ? (
              p2pAccepted ? (
                <div className="flex items-center justify-between gap-2 text-[11px] text-emerald-900 dark:text-emerald-200">
                  <span className="flex items-center gap-1.5">
                    <Shield className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" />
                    Shortest safe route kept · {fmtUnit(p2pSafestKm)} {unit}
                  </span>
                  <button type="button" id="p2p-add-distance-link" onClick={startAddDistance} className="underline font-semibold cursor-pointer">
                    Add distance
                  </button>
                </div>
              ) : (
                <div className="flex flex-col gap-2">
                  <p className="text-[11px] text-stone-700 dark:text-stone-200">
                    Shortest safe route: <strong className="font-mono">{fmtUnit(p2pSafestKm)} {unit}</strong>. Keep it, or add
                    distance between the same points?
                  </p>
                  <div className="flex gap-2">
                    <button
                      type="button"
                      id="p2p-accept-btn"
                      onClick={() => setP2pAccepted(true)}
                      className="flex-1 py-1.5 rounded-lg bg-[#2D4F3E] text-white text-[11px] font-semibold cursor-pointer hover:bg-[#233F31]"
                    >
                      Accept this route
                    </button>
                    <button
                      type="button"
                      id="p2p-add-distance-btn"
                      onClick={startAddDistance}
                      className="flex-1 py-1.5 rounded-lg border border-[#2D4F3E] text-[#2D4F3E] dark:text-[#7EB89B] dark:border-[#5C8E76] text-[11px] font-semibold cursor-pointer hover:bg-[#F4EFE6] dark:hover:bg-[#25302A]"
                    >
                      Add distance
                    </button>
                  </div>
                </div>
              )
            ) : (
              <div className="flex items-center justify-between gap-2 text-[11px] text-stone-600 dark:text-stone-300">
                <span>
                  Step 2: a longer route between the same points (more than the {fmtUnit(p2pSafestKm)} {unit} safest one).
                </span>
                <button
                  type="button"
                  id="p2p-back-to-safest"
                  onClick={() => setP2pStretch(false)}
                  className="underline font-semibold cursor-pointer shrink-0"
                >
                  Back
                </button>
              </div>
            )}
            {p2pStretch && p2pTooShort && (
              <p className="text-[11px] text-amber-700 dark:text-amber-300">
                Set more than {fmtUnit(p2pSafestKm ?? 0)} {unit}: shorter than the safest route isn't possible.
              </p>
            )}
          </div>
        )}
        {(!isP2P || p2pStretch) && (
        <>
        <div className="flex items-center justify-between">
          <div className="flex items-center rounded-lg bg-[#F4EFE6] dark:bg-[#121614] p-0.5 border border-[#E5DFD3] dark:border-[#2E3C34]">
            <button
              type="button"
              id="goal-mode-distance-btn"
              onClick={() => setGoalMode('distance')}
              className={`px-2.5 py-0.5 rounded-md text-[10px] font-semibold transition-colors cursor-pointer ${
                goalMode === 'distance' ? 'bg-[#2D4F3E] text-white shadow-sm' : 'text-stone-600 dark:text-stone-400 hover:text-stone-900 dark:hover:text-white'
              }`}
            >
              Target Distance
            </button>
            <button
              type="button"
              id="goal-mode-time-btn"
              onClick={() => setGoalMode('time')}
              className={`px-2.5 py-0.5 rounded-md text-[10px] font-semibold transition-colors cursor-pointer flex items-center gap-1 ${
                goalMode === 'time' ? 'bg-[#2D4F3E] text-white shadow-sm' : 'text-stone-600 dark:text-stone-400 hover:text-stone-900 dark:hover:text-white'
              }`}
            >
              <Clock className="w-3 h-3" /> Time &amp; Pace
            </button>
          </div>
            <div className="flex items-center rounded-lg bg-[#F4EFE6] dark:bg-[#121614] p-0.5 border border-[#E5DFD3] dark:border-[#2E3C34]">
              <button
                type="button"
                id="unit-km-btn"
                onClick={() => onUnitChange('km')}
                className={`px-2.5 py-0.5 rounded-md text-[10px] font-mono font-semibold transition-colors cursor-pointer ${
                  unit === 'km' ? 'bg-[#2D4F3E] text-white shadow-sm' : 'text-stone-600 dark:text-stone-400 hover:text-stone-900 dark:hover:text-white'
                }`}
              >
                KM
              </button>
              <button
                type="button"
                id="unit-mi-btn"
                onClick={() => onUnitChange('mi')}
                className={`px-2.5 py-0.5 rounded-md text-[10px] font-mono font-semibold transition-colors cursor-pointer ${
                  unit === 'mi' ? 'bg-[#2D4F3E] text-white shadow-sm' : 'text-stone-600 dark:text-stone-400 hover:text-stone-900 dark:hover:text-white'
                }`}
              >
                MILES
              </button>
            </div>
          </div>

          {goalMode === 'time' && (
            <div className="flex flex-col gap-2">
              <div className="grid grid-cols-2 gap-2">
                {/* Time goal */}
                <div className="flex flex-col gap-1">
                  <span className="text-[10px] text-stone-500 font-medium">Time goal</span>
                  <div className="flex items-center gap-1">
                    <input
                      type="number"
                      id="goal-hours-input"
                      aria-label="Hours"
                      min="0"
                      max="24"
                      value={goalHours}
                      onChange={(e) => setGoalHours(Math.max(0, parseInt(e.target.value, 10) || 0))}
                      className="w-full text-center py-1.5 px-1 text-sm font-mono font-bold text-[#2D4F3E] dark:text-[#7EB89B] bg-[#F8F5EE] dark:bg-[#121614] border border-[#E5DFD3] dark:border-[#2E3C34] rounded-lg focus:outline-none focus:border-[#2D4F3E] dark:focus:border-[#5C8E76]"
                    />
                    <span className="text-[10px] font-mono text-stone-400">h</span>
                    <input
                      type="number"
                      id="goal-minutes-input"
                      aria-label="Minutes"
                      min="0"
                      max="59"
                      value={goalMinutes}
                      onChange={(e) => setGoalMinutes(Math.max(0, Math.min(59, parseInt(e.target.value, 10) || 0)))}
                      className="w-full text-center py-1.5 px-1 text-sm font-mono font-bold text-[#2D4F3E] dark:text-[#7EB89B] bg-[#F8F5EE] dark:bg-[#121614] border border-[#E5DFD3] dark:border-[#2E3C34] rounded-lg focus:outline-none focus:border-[#2D4F3E] dark:focus:border-[#5C8E76]"
                    />
                    <span className="text-[10px] font-mono text-stone-400">min</span>
                  </div>
                </div>

                {/* Pace (run/hike) or average speed (bikes) */}
                <div className="flex flex-col gap-1">
                  <span className="text-[10px] text-stone-500 font-medium">
                    {speedMode ? 'Average speed' : 'Pace'}
                  </span>
                  {speedMode ? (
                    <div className="flex items-center gap-1">
                      <input
                        type="number"
                        id="goal-speed-input"
                        aria-label="Average speed"
                        min="1"
                        max="60"
                        step="0.5"
                        value={speedPerUnit}
                        onChange={(e) => setSpeed(parseFloat(e.target.value) || 0)}
                        className="w-full text-center py-1.5 px-1 text-sm font-mono font-bold text-[#2D4F3E] dark:text-[#7EB89B] bg-[#F8F5EE] dark:bg-[#121614] border border-[#E5DFD3] dark:border-[#2E3C34] rounded-lg focus:outline-none focus:border-[#2D4F3E] dark:focus:border-[#5C8E76]"
                      />
                      <span className="text-[10px] font-mono text-stone-400 whitespace-nowrap">
                        {unit === 'mi' ? 'mph' : 'km/h'}
                      </span>
                    </div>
                  ) : (
                    <div className="flex items-center gap-1">
                      <input
                        type="number"
                        id="goal-pace-min-input"
                        aria-label="Pace minutes"
                        min="0"
                        max="99"
                        value={paceDraft ? paceDraft.min : paceMin}
                        onFocus={(e) => {
                          setPaceDraft({ min: String(paceMin), sec: pad2(paceSec) });
                          e.target.select();
                        }}
                        onBlur={() => setPaceDraft(null)}
                        onChange={(e) => editPace('min', e.target.value)}
                        className="w-full text-center py-1.5 px-1 text-sm font-mono font-bold text-[#2D4F3E] dark:text-[#7EB89B] bg-[#F8F5EE] dark:bg-[#121614] border border-[#E5DFD3] dark:border-[#2E3C34] rounded-lg focus:outline-none focus:border-[#2D4F3E] dark:focus:border-[#5C8E76]"
                      />
                      <span className="text-xs font-mono text-stone-400">:</span>
                      <input
                        type="number"
                        id="goal-pace-sec-input"
                        aria-label="Pace seconds"
                        min="0"
                        max="59"
                        value={paceDraft ? paceDraft.sec : pad2(paceSec)}
                        onFocus={(e) => {
                          setPaceDraft({ min: String(paceMin), sec: pad2(paceSec) });
                          e.target.select();
                        }}
                        onBlur={() => setPaceDraft(null)}
                        onChange={(e) => editPace('sec', e.target.value)}
                        className="w-full text-center py-1.5 px-1 text-sm font-mono font-bold text-[#2D4F3E] dark:text-[#7EB89B] bg-[#F8F5EE] dark:bg-[#121614] border border-[#E5DFD3] dark:border-[#2E3C34] rounded-lg focus:outline-none focus:border-[#2D4F3E] dark:focus:border-[#5C8E76]"
                      />
                      <span className="text-[10px] font-mono text-stone-400 whitespace-nowrap">/{unit}</span>
                    </div>
                  )}
                </div>
              </div>

              {timeGoalError ? (
                <div className="text-[11px] text-amber-700 dark:text-amber-400 px-1">{timeGoalError}</div>
              ) : (
                <div className="text-[11px] text-stone-600 dark:text-stone-300 px-1">
                  Route distance:{' '}
                  <strong className="font-mono text-[#2D4F3E] dark:text-[#7EB89B]">
                    {timeGoalDistanceInUnit} {unit}
                  </strong>
                  <span className="text-stone-400"> · final route may differ by a few percent</span>
                </div>
              )}
            </div>
          )}

          {goalMode === 'distance' && (
          <>
          {/* Dedicated Numeric Input Box with Steppers */}
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => adjustDistance(-0.5)}
              aria-label="Decrease distance"
              className="w-10 h-10 rounded-xl bg-[#F4EFE6] dark:bg-[#25302A] border border-[#E5DFD3] dark:border-[#2E3C34] text-stone-700 dark:text-stone-300 hover:bg-[#EAE4D7] dark:hover:bg-[#324038] flex items-center justify-center transition-colors cursor-pointer"
            >
              <Minus className="w-4 h-4" />
            </button>

            <div className="relative flex-1">
              <input
                type="number"
                id="target-distance-input"
                min="0.5"
                max="150"
                step="0.1"
                value={distanceValue}
                onChange={(e) => {
                  const val = parseFloat(e.target.value);
                  if (!isNaN(val)) setDistanceValue(val);
                  else setDistanceValue(0);
                }}
                className="w-full text-center py-2 px-3 text-lg font-mono font-bold text-[#2D4F3E] dark:text-[#7EB89B] bg-[#F8F5EE] dark:bg-[#121614] border border-[#E5DFD3] dark:border-[#2E3C34] rounded-xl focus:outline-none focus:border-[#2D4F3E] dark:focus:border-[#5C8E76]"
              />
              <span className="absolute right-3 top-2.5 text-xs font-mono font-semibold text-stone-400">
                {unit}
              </span>
            </div>

            <button
              type="button"
              onClick={() => adjustDistance(0.5)}
              aria-label="Increase distance"
              className="w-10 h-10 rounded-xl bg-[#F4EFE6] dark:bg-[#25302A] border border-[#E5DFD3] dark:border-[#2E3C34] text-stone-700 dark:text-stone-300 hover:bg-[#EAE4D7] dark:hover:bg-[#324038] flex items-center justify-center transition-colors cursor-pointer"
            >
              <Plus className="w-4 h-4" />
            </button>
          </div>

          {/* Quick Distance Preset Chips */}
          <div className="flex items-center gap-1.5 flex-wrap pt-0.5">
            <span className="text-[10px] text-stone-500 font-medium">Presets:</span>
            {distancePresets.map((val) => (
              <button
                key={val}
                type="button"
                onClick={() => setDistanceValue(val)}
                className={`px-2 py-0.5 rounded-md text-[11px] font-mono transition-colors border cursor-pointer ${
                  distanceValue === val
                    ? 'bg-[#2D4F3E] text-white border-[#2D4F3E] font-semibold'
                    : 'bg-[#F4EFE6] dark:bg-[#25302A] text-stone-700 dark:text-stone-300 border-[#E5DFD3] dark:border-[#2E3C34] hover:bg-[#EAE4D7] dark:hover:bg-[#324038]'
                }`}
              >
                {val} {unit}
              </button>
            ))}
          </div>
          </>
          )}
        </>
        )}
        </div>
      </div>

      {/* Road Crossing Guidance Notice */}
      {(routeType === 'loop' || routeType === 'out_and_back' || routeType === 'point_to_point') && (
        <div className="flex items-start gap-2 p-2.5 rounded-xl bg-emerald-50 dark:bg-emerald-950/30 border border-emerald-200 dark:border-emerald-800 text-[11px] text-emerald-900 dark:text-emerald-200">
          <Shield className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0 mt-0.5" />
          <span>
            <strong>Road &amp; Crossing Audit:</strong> Main road crossings prioritize verified traffic signals and all-way stops. Distance lands within ±0.1 mi on short routes, widening to ±5% at 10 mi and longer. Falls back to regular street routing with uncontrolled crossings marked when signals are unavailable.
          </span>
        </div>
      )}

      {/* Generate Route CTA Button */}
      <button
        type="submit"
        id="generate-route-submit-btn"
        disabled={isLoading || (isP2P ? !endLocation || (p2pStretch && (!!timeGoalError || p2pTooShort)) : !!timeGoalError)}
        className="w-full mt-auto pt-3.5 pb-3.5 px-4 rounded-xl bg-[#2D4F3E] hover:bg-[#233F31] active:bg-[#1C3328] text-white font-bold text-sm tracking-wide shadow-md hover:shadow-lg transition-all flex items-center justify-center gap-2 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
      >
        {isLoading ? (
          <>
            <Loader2 className="w-4 h-4 animate-spin text-white" />
            <span>{loadingStatus || 'Calculating Real Road Route…'}</span>
          </>
        ) : (
          <>
            <Zap className="w-4 h-4 fill-white" />
            <span>
              {routeType === 'gps_art'
                ? `Generate "${gpsArtText || 'RUN'}" GPS Art`
                : isP2P
                ? !endLocation
                  ? 'Pick an End Point'
                  : p2pStretch
                  ? `Generate ${distanceValue} ${unit} Point to Point`
                  : p2pSafestKm !== null
                  ? 'Find Another Safe Route'
                  : 'Find Shortest Safe Route'
                : 'Generate Optimal Route'}
            </span>
          </>
        )}
      </button>
    </form>
  );
};
