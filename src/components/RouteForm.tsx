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
  AlertTriangle,
  Bike,
  Compass,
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
  }) => Promise<void>;
  isLoading: boolean;
  loadingStatus?: string;
  selectedLocation: LatLng;
  onLocationChange: (loc: LatLng, address: string) => void;
  unit: DistanceUnit;
  onUnitChange: (unit: DistanceUnit) => void;
}

const PRESET_CITIES = [
  { name: 'Central Park, NYC', lat: 40.785091, lng: -73.968285 },
  { name: 'Hyde Park, London', lat: 51.507268, lng: -0.165730 },
  { name: 'Golden Gate, San Francisco', lat: 37.802375, lng: -122.405823 },
  { name: 'Seine River, Paris', lat: 48.856614, lng: 2.352222 },
  { name: 'Boulder Trails, Colorado', lat: 40.014986, lng: -105.270546 },
];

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

export const RouteForm: React.FC<RouteFormProps> = ({
  onGenerate,
  isLoading,
  loadingStatus,
  selectedLocation,
  onLocationChange,
  unit,
  onUnitChange,
}) => {
  // Form States
  const [addressQuery, setAddressQuery] = useState<string>('Central Park, NYC');
  const [searchResults, setSearchResults] = useState<PhotonFeature[]>([]);
  const [isSearching, setIsSearching] = useState<boolean>(false);
  const [showDropdown, setShowDropdown] = useState<boolean>(false);
  const [geoError, setGeoError] = useState<string | null>(null);

  const [activity, setActivity] = useState<ActivityType>('run');
  const [routeType, setRouteType] = useState<RouteType>('loop');
  const [gpsArtText, setGpsArtText] = useState<string>('RUNNING');
  const [distanceValue, setDistanceValue] = useState<number>(5.0);

  const searchDebounceRef = useRef<NodeJS.Timeout | null>(null);
  const searchContainerRef = useRef<HTMLDivElement>(null);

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
    if (addressQuery.startsWith('Pin (') || addressQuery.startsWith('GPS (')) {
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

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const distanceInKm = unit === 'km' ? distanceValue : distanceValue * 1.60934;

    await onGenerate({
      startLocation: selectedLocation,
      startingAddress: addressQuery,
      activity,
      routeType,
      targetDistanceKm: distanceInKm,
      gpsArtText: routeType === 'gps_art' ? gpsArtText : undefined,
      unit,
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
            Starting Location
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
            }}
            placeholder="Search address, park, or click on map..."
            className="w-full pl-9 pr-8 py-2.5 rounded-xl bg-white dark:bg-[#19201D] border border-[#E5DFD3] dark:border-[#2E3C34] text-xs text-[#1E2A24] dark:text-[#E8EAE6] placeholder-stone-400 dark:placeholder-stone-500 focus:outline-none focus:border-[#2D4F3E] dark:focus:border-[#5C8E76] focus:ring-1 focus:ring-[#2D4F3E] dark:focus:ring-[#5C8E76] transition-all shadow-sm"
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

        {/* Quick hotspots row */}
        <div className="flex items-center gap-1.5 overflow-x-auto py-1 scrollbar-none">
          <span className="text-[10px] text-stone-500 dark:text-stone-400 font-medium whitespace-nowrap">Hotspots:</span>
          {PRESET_CITIES.map((city) => (
            <button
              key={city.name}
              type="button"
              onClick={() => handleSelectPreset(city)}
              className="px-2 py-0.5 rounded-md bg-[#F4EFE6] dark:bg-[#25302A] hover:bg-[#EAE4D7] dark:hover:bg-[#324038] text-[10px] text-stone-700 dark:text-stone-300 whitespace-nowrap border border-[#E5DFD3] dark:border-[#2E3C34] transition-colors cursor-pointer"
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
        <div className="grid grid-cols-3 gap-2">
          {(
            [
              { id: 'loop', label: 'Loop', icon: RefreshCw },
              { id: 'out_and_back', label: 'Out & Back', icon: Compass },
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
                <span className="text-xs whitespace-nowrap">{item.label}</span>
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
        <div className="flex items-center justify-between">
          <label htmlFor="target-distance-input" className="text-xs font-semibold text-stone-700 dark:text-stone-300">
            Target Distance
          </label>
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
        </div>
      </div>

      {/* Road Crossing Guidance Notice */}
      {(routeType === 'loop' || routeType === 'out_and_back') && (
        <div className="flex items-start gap-2 p-2.5 rounded-xl bg-emerald-50 dark:bg-emerald-950/30 border border-emerald-200 dark:border-emerald-800 text-[11px] text-emerald-900 dark:text-emerald-200">
          <Shield className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0 mt-0.5" />
          <span>
            <strong>Road &amp; Crossing Audit:</strong> Main road crossings prioritize verified traffic signals and all-way stops within a ±5% distance target, falling back to regular street routing with uncontrolled crossings marked when signals are unavailable.
          </span>
        </div>
      )}

      {/* Generate Route CTA Button */}
      <button
        type="submit"
        id="generate-route-submit-btn"
        disabled={isLoading}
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
              {routeType === 'gps_art' ? `Generate "${gpsArtText || 'RUN'}" GPS Art` : 'Generate Optimal Route'}
            </span>
          </>
        )}
      </button>
    </form>
  );
};
