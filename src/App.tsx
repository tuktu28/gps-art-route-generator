import React, { useState, useEffect, useRef } from 'react';
import {
  ActivityType,
  DistanceUnit,
  ElevationPoint,
  GeneratedRoute,
  LatLng,
  RouteType,
} from './types/route';
import { generateFullRoute } from './lib/routingEngine';
import { downloadGpxFile } from './lib/gpxExporter';
import { Map } from './components/Map';
import { ElevationChart } from './components/ElevationChart';
import { RouteForm } from './components/RouteForm';
import { MasterGuideModal } from './components/MasterGuideModal';
import {
  Activity,
  AlertTriangle,
  BookOpen,
  Clock,
  Download,
  Flame,
  Moon,
  Mountain,
  ShieldCheck,
  Sparkles,
  Sun,
} from 'lucide-react';

const ROUTE_TYPE_LABEL: Record<string, string> = {
  loop: 'loop',
  out_and_back: 'out & back',
  gps_art: 'gps art',
  point_to_point: 'point to point',
};

const DEFAULT_START_LOCATION: LatLng = {
  lat: 40.785091,
  lng: -73.968285, // Central Park, NYC
};

export default function App() {
  // Theme state (Light mode / Dark mode)
  const [isDarkMode, setIsDarkMode] = useState<boolean>(() => {
    try {
      const saved = localStorage.getItem('wayline_theme');
      if (saved) return saved === 'dark';
      return false; // Default to natural light mode
    } catch {
      return false;
    }
  });

  // Sync theme with document class
  useEffect(() => {
    if (isDarkMode) {
      document.documentElement.classList.add('dark');
      localStorage.setItem('wayline_theme', 'dark');
    } else {
      document.documentElement.classList.remove('dark');
      localStorage.setItem('wayline_theme', 'light');
    }
  }, [isDarkMode]);

  const toggleTheme = () => {
    setIsDarkMode((prev) => !prev);
  };

  // Application State
  const [currentRoute, setCurrentRoute] = useState<GeneratedRoute | null>(null);
  const [selectedLocation, setSelectedLocation] = useState<LatLng>(DEFAULT_START_LOCATION);
  const [selectedAddress, setSelectedAddress] = useState<string>('Central Park, NYC');
  const [isLoading, setIsLoading] = useState<boolean>(false);
  const [loadingStatus, setLoadingStatus] = useState<string>('');
  const [routeError, setRouteError] = useState<string | null>(null);
  const [unit, setUnit] = useState<DistanceUnit>('mi');

  // Point to Point: finish point, and which point a map click sets
  const [isPointToPoint, setIsPointToPoint] = useState<boolean>(false);
  const [endLocation, setEndLocation] = useState<LatLng | null>(null);
  // Point to Point step 1 result (shortest safe route) for these points
  const [p2pSafest, setP2pSafest] = useState<{ start: LatLng; end: LatLng; activity: ActivityType; km: number } | null>(null);
  const [endAddress, setEndAddress] = useState<string>('');
  const [pickTarget, setPickTarget] = useState<'start' | 'end'>('start');

  // Elevation Hover Synchronization
  const [hoveredElevationPoint, setHoveredElevationPoint] = useState<ElevationPoint | null>(null);

  // Modals
  const [isGuideModalOpen, setIsGuideModalOpen] = useState<boolean>(false);

  // Generate Route Handler
  const handleGenerateRoute = async (params: {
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
  }) => {
    setIsLoading(true);
    setRouteError(null);
    setLoadingStatus('Starting route generation…');
    try {
      const route = await generateFullRoute({
        startLocation: params.startLocation,
        startingAddress: params.startingAddress,
        activity: params.activity,
        routeType: params.routeType,
        targetDistanceKm: params.targetDistanceKm,
        gpsArtText: params.gpsArtText,
        unit: params.unit,
        userPaceSecPerKm: params.userPaceSecPerKm,
        endLocation: params.endLocation,
        endingAddress: params.endingAddress,
        onStatus: (msg) => setLoadingStatus(msg),
      });

      setCurrentRoute(route);
      if (params.routeType === 'point_to_point' && params.endLocation && !(params.targetDistanceKm > 0)) {
        setP2pSafest({ start: params.startLocation, end: params.endLocation, activity: params.activity, km: route.stats.distanceKm });
      }
      if (
        params.routeType === 'gps_art' &&
        route.startLocation &&
        (Math.abs(route.startLocation.lat - params.startLocation.lat) > 0.0005 ||
          Math.abs(route.startLocation.lng - params.startLocation.lng) > 0.0005)
      ) {
        setSelectedLocation(route.startLocation);
      }
    } catch (err: any) {
      console.error('Route generation error:', err);
      setRouteError(err?.message || 'Unable to generate route at this location.');
    } finally {
      setIsLoading(false);
      setLoadingStatus('');
    }
  };

  // Handle map click: sets the start, or (Point to Point with "End" active) the finish
  const setStartFromMap = (latLng: LatLng) => {
    setSelectedLocation(latLng);
    setSelectedAddress(`Pin Location (${latLng.lat.toFixed(4)}, ${latLng.lng.toFixed(4)})`);
    setRouteError(null);
  };
  const setEndFromMap = (latLng: LatLng) => {
    setEndLocation(latLng);
    setEndAddress(`Pin (${latLng.lat.toFixed(4)}, ${latLng.lng.toFixed(4)})`);
    setRouteError(null);
  };
  const handleMapClick = (latLng: LatLng) => {
    if (isPointToPoint && pickTarget === 'end') {
      setEndFromMap(latLng);
      return;
    }
    setStartFromMap(latLng);
    // Start placed and no finish yet: the next click sets the finish
    if (isPointToPoint && !endLocation) setPickTarget('end');
  };
  // The map keeps one click listener: always call the latest handler
  const mapClickRef = useRef(handleMapClick);
  mapClickRef.current = handleMapClick;

  const protectedCrossingCount =
    currentRoute?.stats.safeCrossingCount ??
    currentRoute?.safeCrossings?.filter((c) => c.type !== 'uncontrolled').length ??
    0;
  const uncontrolledCrossingCount =
    currentRoute?.stats.uncontrolledCrossingCount ??
    currentRoute?.safeCrossings?.filter((c) => c.type === 'uncontrolled').length ??
    0;

  // Every crossing type, same colors as the map markers (shown even when zero)
  const crossingsOfType = (t: string) => currentRoute?.safeCrossings?.filter((c) => c.type === t).length ?? 0;
  const crossingBreakdown = [
    { label: 'Signal', count: crossingsOfType('traffic_signals'), color: '#10B981', title: 'Traffic lights' },
    { label: 'Stop', count: crossingsOfType('stop'), color: '#EF4444', title: 'All-way stops' },
    { label: 'Marked', count: crossingsOfType('marked_crossing'), color: '#3B82F6', title: 'Marked crosswalks (no signal)' },
    { label: 'Unprotected', count: crossingsOfType('uncontrolled'), color: '#F59E0B', title: 'No signal, stop or crosswalk' },
  ];

  return (
    <div className="min-h-screen bg-[#F8F6F0] dark:bg-[#121715] text-stone-800 dark:text-stone-100 flex flex-col font-sans transition-colors duration-200 selection:bg-[#2D4F3E] selection:text-white">
      {/* ================= HEADER NAVBAR ================= */}
      <header className="sticky top-0 z-50 w-full bg-[#FAF7F2]/95 dark:bg-[#161D1A]/95 border-b border-[#E5DFD3] dark:border-[#2E3C34] backdrop-blur-md px-4 lg:px-8 py-3.5 flex items-center justify-between transition-colors shadow-xs">
        {/* Brand Header */}
        <div className="flex items-center gap-3">
          <div className="w-10 h-10 rounded-2xl bg-[#2D4F3E] dark:bg-[#3D6B56] flex items-center justify-center shadow-md shadow-[#2D4F3E]/20 text-white font-serif">
            <Activity className="w-5 h-5 text-white" />
          </div>
          <div>
            <div className="flex items-center gap-2">
              <h1 className="text-base sm:text-lg font-bold font-serif tracking-wide text-stone-900 dark:text-stone-50">
                Wayline <span className="font-sans text-xs font-semibold px-2 py-0.5 rounded-full bg-[#2D4F3E]/10 dark:bg-[#3D6B56]/30 text-[#2D4F3E] dark:text-[#7EB89B] border border-[#2D4F3E]/20">Route Studio</span>
              </h1>
            </div>
            <p className="text-[11px] text-stone-500 dark:text-stone-400 hidden sm:block">
              Curated Trails, Adaptive Street Loops & GPS Art Studio
            </p>
          </div>
        </div>

        {/* Action Controls & Theme Toggle */}
        <div className="flex items-center gap-2 sm:gap-3">
          {/* How-To Modal Button */}
          <button
            id="open-guide-btn"
            onClick={() => setIsGuideModalOpen(true)}
            title="How To Use Wayline"
            className="hidden sm:flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-white dark:bg-[#1E2723] border border-[#E5DFD3] dark:border-[#2E3C34] hover:border-[#2D4F3E]/40 text-stone-700 dark:text-stone-300 hover:text-stone-900 dark:hover:text-white shadow-xs text-xs font-semibold transition-all cursor-pointer"
          >
            <BookOpen className="w-3.5 h-3.5 text-[#2D4F3E] dark:text-[#7EB89B]" />
            <span>How To</span>
          </button>

          {/* Light / Dark Mode Toggle */}
          <button
            id="theme-mode-toggle-btn"
            onClick={toggleTheme}
            title={isDarkMode ? 'Switch to Natural Light Mode' : 'Switch to Dark Forest Mode'}
            className="p-2 rounded-xl bg-white dark:bg-[#1E2723] border border-[#E5DFD3] dark:border-[#2E3C34] text-stone-700 dark:text-stone-300 hover:text-[#2D4F3E] dark:hover:text-[#7EB89B] shadow-xs transition-all cursor-pointer flex items-center gap-1.5 text-xs font-medium"
          >
            {isDarkMode ? (
              <>
                <Sun className="w-4 h-4 text-[#DFBD84]" />
                <span className="hidden md:inline text-[11px]">Light</span>
              </>
            ) : (
              <>
                <Moon className="w-4 h-4 text-[#2D4F3E]" />
                <span className="hidden md:inline text-[11px]">Dark</span>
              </>
            )}
          </button>

          {/* Distance Unit Toggle */}
          <button
            onClick={() => setUnit((prev) => (prev === 'mi' ? 'km' : 'mi'))}
            title="Toggle Distance Units (Miles / Kilometers)"
            className="px-2.5 py-1.5 rounded-xl bg-white dark:bg-[#1E2723] border border-[#E5DFD3] dark:border-[#2E3C34] text-stone-700 dark:text-stone-300 hover:text-[#2D4F3E] dark:hover:text-[#7EB89B] shadow-xs text-xs font-mono font-bold transition-all cursor-pointer"
          >
            {unit.toUpperCase()}
          </button>
        </div>
      </header>

      {/* ================= EDITORIAL HERO SECTION ================= */}
      <section className="w-full max-w-[1700px] mx-auto px-4 sm:px-6 lg:px-8 pt-6 pb-2">
        <div className="flex flex-col md:flex-row md:items-end justify-between gap-4 border-b border-[#E5DFD3] dark:border-[#2E3C34] pb-5">
          <div className="flex flex-col gap-1.5">
            {/* Eyebrow */}
            <div className="flex items-center gap-2 text-[11px] font-bold tracking-widest uppercase text-stone-600 dark:text-stone-400">
              <span className="w-2 h-2 rounded-full bg-[#D98A3C]" />
              <span>MAKE A WAYLINE</span>
            </div>

            {/* Poetic Serif Title */}
            <h2 className="text-3xl sm:text-4xl lg:text-5xl font-serif font-bold text-stone-900 dark:text-stone-50 tracking-tight leading-none">
              Go somewhere <span className="italic font-normal text-[#365D48] dark:text-[#7EB89B]">on purpose.</span>
            </h2>
          </div>

          {/* Editorial Note with Amber Bar */}
          <div className="max-w-md border-l-2 border-[#D98A3C] pl-3.5 py-0.5">
            <p className="text-xs sm:text-[13px] text-stone-600 dark:text-stone-300 italic font-serif leading-relaxed">
              Start with a few deliberate parameters. Preview the shape and export a route you&apos;ll want to go outside for.
            </p>
          </div>
        </div>
      </section>

      {/* ================= MAIN CONTENT WORKSPACE ================= */}
      <main className="flex-1 w-full max-w-[1700px] mx-auto p-3 sm:p-5 lg:p-6 grid grid-cols-1 lg:grid-cols-12 gap-5">
        {/* LEFT COLUMN: Route Designer Controls (4 cols on lg) */}
        <aside className="lg:col-span-4 flex flex-col">
          <div className="flex-1 flex flex-col p-4 sm:p-5 rounded-3xl bg-white dark:bg-[#19201D] border border-[#E5DFD3] dark:border-[#2E3C34] shadow-sm transition-colors">
            <div className="flex items-center justify-between border-b border-[#E5DFD3] dark:border-[#2E3C34] pb-3 mb-4">
              <div className="flex flex-col">
                <span className="text-[10px] font-mono uppercase tracking-widest text-[#D98A3C] font-bold">ROUTE RECIPE</span>
                <h3 className="text-lg font-serif font-bold text-stone-900 dark:text-stone-100">Set the feeling.</h3>
              </div>

              <div className="flex items-center gap-1.5 text-[10px] font-mono text-[#2D4F3E] dark:text-[#7EB89B] bg-[#2D4F3E]/10 dark:bg-[#3D6B56]/20 px-2.5 py-1 rounded-full border border-[#2D4F3E]/20">
                <span className="w-1.5 h-1.5 rounded-full bg-[#2D4F3E] dark:bg-[#7EB89B] animate-pulse" />
                <span>{isLoading ? 'CALCULATING' : 'READY'}</span>
              </div>
            </div>

            {/* Main Interactive Form */}
            <RouteForm
              onGenerate={handleGenerateRoute}
              isLoading={isLoading}
              loadingStatus={loadingStatus}
              selectedLocation={selectedLocation}
              onLocationChange={(loc, addr) => {
                setSelectedLocation(loc);
                setSelectedAddress(addr);
                setRouteError(null);
              }}
              unit={unit}
              onUnitChange={setUnit}
              onRouteTypeChange={(rt) => setIsPointToPoint(rt === 'point_to_point')}
              endLocation={endLocation}
              endAddress={endAddress}
              onEndLocationChange={(loc, addr) => {
                setEndLocation(loc);
                setEndAddress(addr);
                setRouteError(null);
              }}
              pickTarget={pickTarget}
              onPickTargetChange={setPickTarget}
              p2pSafest={p2pSafest}
            />
          </div>
        </aside>

        {/* RIGHT COLUMN: Map, Telemetry HUD, & Elevation Chart (8 cols on lg) */}
        <section className="lg:col-span-8 flex flex-col gap-4 min-w-0">
          {/* Top Leaflet Map Section */}
          <div className="w-full h-[460px] sm:h-[520px] relative rounded-3xl overflow-hidden shadow-sm border border-[#E5DFD3] dark:border-[#2E3C34] group">
            {/* Floating Map Status Badges matching Screenshot */}
            <div className="absolute top-3.5 left-3.5 z-20 pointer-events-none flex items-center gap-2 flex-wrap">
              <div className="px-3 py-1 rounded-full bg-[#FAF7F2]/95 dark:bg-[#161D1A]/95 border border-[#E5DFD3] dark:border-[#2E3C34] shadow-md backdrop-blur-sm text-[11px] font-mono font-bold text-stone-800 dark:text-stone-200 flex items-center gap-1.5">
                <span className="text-[#365D48] dark:text-[#7EB89B]">PREVIEW / 01</span>
                <span className="text-stone-400 dark:text-stone-600">•</span>
                <span>
                  {currentRoute
                    ? `${unit === 'km' ? currentRoute.stats.distanceKm : currentRoute.stats.distanceMi} ${unit} ${ROUTE_TYPE_LABEL[currentRoute.routeType] ?? currentRoute.routeType}`
                    : `Set trailhead & distance`}
                </span>
              </div>

              <div className="px-2.5 py-1 rounded-full bg-[#FAF7F2]/95 dark:bg-[#161D1A]/95 border border-[#E5DFD3] dark:border-[#2E3C34] shadow-md backdrop-blur-sm text-[10px] font-mono text-stone-700 dark:text-stone-300 flex items-center gap-1.5">
                <span className="w-1.5 h-1.5 rounded-full bg-[#D98A3C]" />
                <span className="uppercase font-semibold">{currentRoute ? 'ACTIVE ROUTE' : 'DRAG PIN TO MOVE'}</span>
              </div>

              {currentRoute?.terrainFocus && (
                <div className="px-2.5 py-1 rounded-full bg-[#FAF7F2]/95 dark:bg-[#161D1A]/95 border border-[#E5DFD3] dark:border-[#2E3C34] shadow-md backdrop-blur-sm text-[10px] font-mono text-stone-700 dark:text-stone-300 flex items-center gap-1.5">
                  <span className="font-semibold text-[#2D4F3E] dark:text-[#7EB89B]">{currentRoute.terrainFocus}</span>
                </div>
              )}

              {protectedCrossingCount > 0 && (
                <div className="px-2.5 py-1 rounded-full bg-emerald-50/95 dark:bg-emerald-950/90 border border-emerald-300 dark:border-emerald-700 shadow-md backdrop-blur-sm text-[10px] font-mono text-emerald-800 dark:text-emerald-200 flex items-center gap-1.5">
                  <ShieldCheck className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" />
                  <span className="font-semibold">
                    {protectedCrossingCount} Controlled {protectedCrossingCount === 1 ? 'Crossing' : 'Crossings'}
                  </span>
                </div>
              )}

              {uncontrolledCrossingCount > 0 && (
                <div className="px-2.5 py-1 rounded-full bg-amber-50/95 dark:bg-amber-950/90 border border-amber-300 dark:border-amber-700 shadow-md backdrop-blur-sm text-[10px] font-mono text-amber-800 dark:text-amber-200 flex items-center gap-1.5">
                  <AlertTriangle className="w-3.5 h-3.5 text-amber-600 dark:text-amber-400" />
                  <span className="font-semibold">
                    {uncontrolledCrossingCount} Uncontrolled
                  </span>
                </div>
              )}

              {currentRoute?.safetyFallbackUsed && (
                <div className="px-2.5 py-1 rounded-full bg-amber-50/95 dark:bg-amber-950/90 border border-amber-300 dark:border-amber-700 shadow-md backdrop-blur-sm text-[10px] font-mono text-amber-800 dark:text-amber-200 flex items-center gap-1.5">
                  <span className="w-1.5 h-1.5 rounded-full bg-amber-500" />
                  <span className="font-semibold">Regular Mapping Fallback</span>
                </div>
              )}

              {currentRoute?.crossingsUnchecked && (
                <div
                  title="The free street-data servers (Postpass and Overpass) didn't answer, so road crossings on this route couldn't be checked. Look over busy-road crossings yourself."
                  className="px-2.5 py-1 rounded-full bg-amber-50/95 dark:bg-amber-950/90 border border-amber-300 dark:border-amber-700 shadow-md backdrop-blur-sm text-[10px] font-mono text-amber-800 dark:text-amber-200 flex items-center gap-1.5"
                >
                  <AlertTriangle className="w-3.5 h-3.5 text-amber-600 dark:text-amber-400" />
                  <span className="font-semibold">Crossings Not Checked</span>
                </div>
              )}

              {currentRoute?.surfaceUnverified && (
                <div
                  title="The free map-data servers didn't answer, so road surfaces couldn't be checked. Routes with dirt in a road's name are still avoided."
                  className="px-2.5 py-1 rounded-full bg-amber-50/95 dark:bg-amber-950/90 border border-amber-300 dark:border-amber-700 shadow-md backdrop-blur-sm text-[10px] font-mono text-amber-800 dark:text-amber-200 flex items-center gap-1.5"
                >
                  <AlertTriangle className="w-3.5 h-3.5 text-amber-600 dark:text-amber-400" />
                  <span className="font-semibold">Surface Not Verified</span>
                </div>
              )}

              {currentRoute?.unpavedKm !== undefined && currentRoute.unpavedKm > 0 && (
                <div
                  title={`No all-paved route was found from here, so this one includes about ${(unit === 'km' ? currentRoute.unpavedKm : currentRoute.unpavedKm / 1.60934).toFixed(1)} ${unit === 'km' ? 'km' : 'mi'} of unpaved or unmarked path${currentRoute.unpavedNames?.length ? ` (${currentRoute.unpavedNames.join(', ')})` : ''}. Regenerate may find a paved one.`}
                  className="px-2.5 py-1 rounded-full bg-amber-50/95 dark:bg-amber-950/90 border border-amber-300 dark:border-amber-700 shadow-md backdrop-blur-sm text-[10px] font-mono text-amber-800 dark:text-amber-200 flex items-center gap-1.5"
                >
                  <AlertTriangle className="w-3.5 h-3.5 text-amber-600 dark:text-amber-400" />
                  <span className="font-semibold">
                    Includes {(unit === 'km' ? currentRoute.unpavedKm : currentRoute.unpavedKm / 1.60934).toFixed(1)} {unit === 'km' ? 'km' : 'mi'} Unpaved
                  </span>
                </div>
              )}

              {currentRoute?.distanceNote && (
                <div className="px-2.5 py-1 rounded-full bg-stone-50/95 dark:bg-stone-900/90 border border-stone-300 dark:border-stone-600 shadow-md backdrop-blur-sm text-[10px] font-mono text-stone-700 dark:text-stone-200 flex items-center gap-1.5">
                  <span className="font-semibold">{currentRoute.distanceNote}</span>
                </div>
              )}

              {currentRoute?.gravelFallbackUsed && (
                <div className="px-2.5 py-1 rounded-full bg-sky-50/95 dark:bg-sky-950/90 border border-sky-300 dark:border-sky-700 shadow-md backdrop-blur-sm text-[10px] font-mono text-sky-800 dark:text-sky-200 flex items-center gap-1.5">
                  <span className="w-1.5 h-1.5 rounded-full bg-sky-500" />
                  <span className="font-semibold">Gravel Multi-Use Path Fallback</span>
                </div>
              )}

              {currentRoute?.technicalWarnings && currentRoute.technicalWarnings.length > 0 && (
                <div className="px-2.5 py-1 rounded-full bg-amber-50/95 dark:bg-amber-950/90 border border-amber-300 dark:border-amber-700 shadow-md backdrop-blur-sm text-[10px] font-mono text-amber-800 dark:text-amber-200 flex items-center gap-1.5">
                  <AlertTriangle className="w-3.5 h-3.5 text-amber-600 dark:text-amber-400" />
                  <span className="font-semibold">
                    {currentRoute.technicalWarnings.length} Technical Trail {currentRoute.technicalWarnings.length === 1 ? 'Warning' : 'Warnings'} (S3+)
                  </span>
                </div>
              )}
            </div>

            <Map
              route={currentRoute}
              unit={unit}
              hoveredElevationPoint={hoveredElevationPoint}
              onMapClick={(ll) => mapClickRef.current(ll)}
              onStartDrag={setStartFromMap}
              selectedLocation={selectedLocation}
              endLocation={isPointToPoint ? endLocation : null}
              onEndDrag={setEndFromMap}
              isDarkMode={isDarkMode}
            />
          </div>

          {/* Inline Error Banner (replaces alert()) */}
          {routeError && (
            <div className="p-3.5 rounded-2xl bg-rose-50/95 dark:bg-rose-950/40 border border-rose-300 dark:border-rose-800 text-xs text-rose-900 dark:text-rose-200 flex items-start justify-between gap-3 shadow-sm">
              <div className="flex items-start gap-2.5">
                <AlertTriangle className="w-4 h-4 text-rose-600 dark:text-rose-400 shrink-0 mt-0.5" />
                <div>
                  <div className="font-bold">Route Unavailable</div>
                  <p className="text-[11px] mt-0.5">{routeError}</p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setRouteError(null)}
                className="text-[11px] font-semibold underline cursor-pointer shrink-0"
              >
                Dismiss
              </button>
            </div>
          )}

          {/* Technical Warning Alert Banner for MTB */}
          {currentRoute?.technicalWarnings && currentRoute.technicalWarnings.length > 0 && (
            <div className="p-3.5 rounded-2xl bg-amber-50/90 dark:bg-amber-950/30 border border-amber-300 dark:border-amber-900/60 text-xs text-amber-950 dark:text-amber-200 flex items-start gap-3 shadow-sm">
              <AlertTriangle className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" />
              <div className="flex-1 space-y-1">
                <div className="font-bold flex items-center gap-2">
                  <span>Advanced Mountain Bike Handling Required</span>
                  <span className="px-2 py-0.5 rounded-full bg-amber-200 dark:bg-amber-900/80 text-amber-800 dark:text-amber-200 text-[10px] font-mono font-bold">
                    mtb:scale 3+
                  </span>
                </div>
                <p className="text-[11px] text-amber-900/85 dark:text-amber-300 leading-relaxed">
                  This route traverses {currentRoute.technicalWarnings.length} severe singletrack {currentRoute.technicalWarnings.length === 1 ? 'section' : 'sections'} rated S3 or higher. Expect large rock gardens, steep drop-offs (over 40% grade), tight switchbacks, or exposed roots. Inspect the orange warning pins on the map before riding.
                </p>
              </div>
            </div>
          )}

          {/* Active Route Telemetry & Action Bar */}
          {currentRoute ? (
            <div
              id="route-telemetry-bar"
              className="p-4 rounded-2xl bg-white dark:bg-[#19201D] border border-[#E5DFD3] dark:border-[#2E3C34] shadow-sm flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4 sm:gap-10 transition-colors"
            >
              <div className="grid grid-cols-2 md:grid-cols-3 xl:flex xl:items-start xl:justify-between gap-x-6 gap-y-4 w-full sm:flex-1 sm:min-w-0 font-mono text-xs">
                {/* Distance */}
                <div className="flex flex-col">
                  <span className="text-[10px] text-stone-500 uppercase tracking-wider">Distance</span>
                  <span className="text-base font-bold text-[#2D4F3E] dark:text-[#7EB89B]">
                    {unit === 'km' ? currentRoute.stats.distanceKm : currentRoute.stats.distanceMi}{' '}
                    <span className="text-xs text-stone-500">{unit}</span>
                  </span>
                </div>

                {/* Duration */}
                <div className="flex flex-col">
                  <span className="text-[10px] text-stone-500 uppercase tracking-wider">Est. Duration</span>
                  <span className="text-base font-bold text-stone-800 dark:text-stone-100 flex items-center gap-1">
                    <Clock className="w-3.5 h-3.5 text-[#8C6838] dark:text-[#DFBD84]" />
                    {currentRoute.stats.estimatedDurationMinutes}m
                  </span>
                </div>

                {/* Elevation */}
                <div className="flex flex-col">
                  <span className="text-[10px] text-stone-500 uppercase tracking-wider">Climb Gain</span>
                  <span className="text-base font-bold text-stone-800 dark:text-stone-100 flex items-center gap-1">
                    <Mountain className="w-3.5 h-3.5 text-[#2D4F3E] dark:text-[#7EB89B]" />
                    +{currentRoute.stats.elevationGainM}m
                  </span>
                </div>

                {/* Road Crossings: every type, colour-matched to the map markers, zeros included */}
                <div className="flex flex-col">
                  <span className="text-[10px] text-stone-500 uppercase tracking-wider">Safe Crossings</span>
                  {currentRoute.crossingsUnchecked ? (
                    <span
                      id="crossing-breakdown"
                      title="Street data was down, so crossings couldn't be checked"
                      className="text-[11px] font-bold text-amber-700 dark:text-amber-300 mt-1"
                    >
                      Not checked (map data down)
                    </span>
                  ) : (
                  <div id="crossing-breakdown" className="grid grid-cols-[auto_auto] gap-x-3 gap-y-1 mt-1">
                    {crossingBreakdown.map((c) => (
                      <span
                        key={c.label}
                        title={c.title}
                        className="flex items-center gap-1 text-[11px] font-bold text-stone-700 dark:text-stone-200 whitespace-nowrap"
                      >
                        <span className="w-2 h-2 rounded-full shrink-0" style={{ backgroundColor: c.color }} />
                        {c.count} {c.label}
                      </span>
                    ))}
                  </div>
                  )}
                </div>

                {/* Calories / Confidence */}
                <div className="flex flex-col">
                  <span className="text-[10px] text-stone-500 uppercase tracking-wider">
                    {currentRoute.routeType === 'gps_art' ? 'Art Precision' : 'Est. Calories'}
                  </span>
                  {currentRoute.routeType === 'gps_art' ? (
                    <span className="text-base font-bold text-[#8C6838] dark:text-[#DFBD84] flex items-center gap-1">
                      <Sparkles className="w-3.5 h-3.5 text-[#8C6838] dark:text-[#DFBD84]" />
                      {currentRoute.stats.confidenceScore}%
                    </span>
                  ) : (
                    <span className="text-base font-bold text-[#C86432] flex items-center gap-1">
                      <Flame className="w-3.5 h-3.5 text-[#C86432]" />
                      {currentRoute.stats.estimatedCalories} kcal
                    </span>
                  )}
                </div>
              </div>

              {/* Action Buttons */}
              <div className="flex items-center gap-2 w-full sm:w-auto justify-end border-t sm:border-t-0 pt-3 sm:pt-0 border-[#E5DFD3] dark:border-[#2E3C34]">
                {/* Download GPX CTA */}
                <button
                  id="download-gpx-btn"
                  onClick={() => downloadGpxFile(currentRoute)}
                  className="px-4 py-2 rounded-xl bg-[#2D4F3E] hover:bg-[#233F31] text-white text-xs font-bold flex items-center gap-1.5 shadow-sm transition-all cursor-pointer"
                >
                  <Download className="w-3.5 h-3.5 stroke-[2.5]" />
                  <span>Export .GPX</span>
                </button>
              </div>
            </div>
          ) : null}

          {/* Bottom Synced Elevation Chart */}
          <ElevationChart
            profile={currentRoute?.elevationProfile || []}
            elevationAvailable={currentRoute?.elevationAvailable !== false}
            stats={
              currentRoute?.stats || {
                distanceKm: 0,
                distanceMi: 0,
                elevationGainM: 0,
                elevationLossM: 0,
                estimatedDurationMinutes: 0,
                estimatedCalories: 0,
                turnCount: 0,
                highestPointM: 0,
                lowestPointM: 0,
              }
            }
            unit={unit}
            onHoverPoint={setHoveredElevationPoint}
            hoveredPoint={hoveredElevationPoint}
          />
        </section>
      </main>

      {/* ================= MODALS ================= */}
      {/* 1. Master Blueprint Guide Modal */}
      <MasterGuideModal
        isOpen={isGuideModalOpen}
        onClose={() => setIsGuideModalOpen(false)}
      />
    </div>
  );
}
