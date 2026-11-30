import { describe, expect, it } from 'vitest';
import {
  classifyOsmWayTags,
  evaluateRouteWayTags,
  isMaxSpeedOver30Mph,
  isWayAllowedForActivity,
  OsmWayInfo,
  SafeCrossingNode,
} from '../roadPolicy';

describe('roadPolicy speed and surface rules (C-1, C-5)', () => {
  it('enforces 30 mph / 48 km/h speed threshold accurately', () => {
    expect(isMaxSpeedOver30Mph('25 mph')).toBe(false);
    expect(isMaxSpeedOver30Mph('30 mph')).toBe(false);
    expect(isMaxSpeedOver30Mph('35 mph')).toBe(true);
    expect(isMaxSpeedOver30Mph('45 km/h')).toBe(false);
    expect(isMaxSpeedOver30Mph('50')).toBe(true);
    expect(isMaxSpeedOver30Mph('48')).toBe(false);
    expect(isMaxSpeedOver30Mph('none')).toBe(true);
    expect(isMaxSpeedOver30Mph(undefined)).toBeNull();
  });

  it('treats unposted primary/secondary roads as fast and unpaved paths strictly for road_bike', () => {
    const unpostedPrimary = classifyOsmWayTags({ highway: 'primary' });
    expect(unpostedPrimary.isFastRoad).toBe(true);

    const postedSlowSecondary = classifyOsmWayTags({ highway: 'secondary', maxspeed: '25 mph' });
    expect(postedSlowSecondary.isFastRoad).toBe(false);

    const dirtPath = classifyOsmWayTags({ highway: 'path', surface: 'dirt' });
    expect(dirtPath.isUnpaved).toBe(true);
    expect(isWayAllowedForActivity({ highway: 'path', surface: 'dirt' }, 'road_bike')).toBe(false);
    expect(isWayAllowedForActivity({ highway: 'path', surface: 'dirt' }, 'mountain_bike')).toBe(true);
    expect(isWayAllowedForActivity({ highway: 'path', surface: 'dirt' }, 'hike')).toBe(true);

    const sidewalk = classifyOsmWayTags({ highway: 'footway', footway: 'sidewalk' });
    expect(sidewalk.isSidewalk).toBe(true);
    expect(isWayAllowedForActivity({ highway: 'footway', footway: 'sidewalk' }, 'run')).toBe(false);
  });

  it('allows brief perpendicular fast-road crossings and distinguishes protected vs uncontrolled crossings', () => {
    const residentialWest: OsmWayInfo = {
      id: 1,
      tags: { highway: 'residential', maxspeed: '25 mph', surface: 'asphalt', name: 'Elm St W' },
      nodes: [10, 11],
    };
    const mainRoad: OsmWayInfo = {
      id: 2,
      tags: { highway: 'primary', maxspeed: '40 mph', surface: 'asphalt', name: 'Main Ave' },
      nodes: [11, 12],
    };
    const residentialEast: OsmWayInfo = {
      id: 3,
      tags: { highway: 'residential', maxspeed: '25 mph', surface: 'asphalt', name: 'Elm St E' },
      nodes: [12, 13, 14],
    };

    const waysById = new Map<number, OsmWayInfo>([
      [1, residentialWest],
      [2, mainRoad],
      [3, residentialEast],
    ]);
    const waysByNodeId = new Map<number, OsmWayInfo[]>([
      [10, [residentialWest]],
      [11, [residentialWest, mainRoad]],
      [12, [mainRoad, residentialEast]],
      [13, [residentialEast]],
      [14, [residentialEast]],
    ]);
    // 11 -> 12 is ~15m perpendicular crossing
    const nodeCoordsById = new Map<number, [number, number]>([
      [10, [40.0, -105.0]],
      [11, [40.0005, -105.0]],
      [12, [40.00063, -105.0]],
      [13, [40.001, -105.0]],
      [14, [40.0015, -105.0]],
    ]);

    const signalNode: SafeCrossingNode = {
      lat: 40.00056,
      lng: -105.0,
      type: 'traffic_signals',
      roadName: 'Main Ave',
    };

    const protectedAudit = evaluateRouteWayTags(
      [10, 11, 12, 13, 14],
      waysById,
      waysByNodeId,
      nodeCoordsById,
      'run',
      [signalNode]
    );

    expect(protectedAudit.hasHighSpeedRoad).toBe(false);
    expect(protectedAudit.crossings.some((c) => c.type === 'traffic_signals')).toBe(true);
    expect(protectedAudit.crossings.some((c) => c.type === 'uncontrolled')).toBe(false);

    // Without a signal/all-way-stop, crossing is flagged uncontrolled
    const uncontrolledAudit = evaluateRouteWayTags(
      [10, 11, 12, 13, 14],
      waysById,
      waysByNodeId,
      nodeCoordsById,
      'run',
      []
    );
    expect(uncontrolledAudit.hasHighSpeedRoad).toBe(false);
    expect(uncontrolledAudit.crossings.some((c) => c.type === 'uncontrolled')).toBe(true);
    expect(uncontrolledAudit.terrainFocus).toContain('%');
  });

  it('flags riding along a fast road (>40m) as hasHighSpeedRoad', () => {
    const mainRoad: OsmWayInfo = {
      id: 9,
      tags: { highway: 'primary', maxspeed: '45 mph', name: 'Fast Blvd' },
      nodes: [1, 2, 3, 4],
    };
    const waysById = new Map<number, OsmWayInfo>([[9, mainRoad]]);
    const waysByNodeId = new Map<number, OsmWayInfo[]>([
      [1, [mainRoad]],
      [2, [mainRoad]],
      [3, [mainRoad]],
      [4, [mainRoad]],
    ]);
    const nodeCoordsById = new Map<number, [number, number]>([
      [1, [40.0, -105.0]],
      [2, [40.001, -105.0]],
      [3, [40.002, -105.0]],
      [4, [40.003, -105.0]],
    ]);

    const audit = evaluateRouteWayTags([1, 2, 3, 4], waysById, waysByNodeId, nodeCoordsById, 'road_bike', []);
    expect(audit.hasHighSpeedRoad).toBe(true);
  });

  it('flags untagged footways, bad smoothness, and crushed limestone as unpaved for road_bike and captures unpavedPoints', () => {
    expect(isWayAllowedForActivity({ highway: 'footway' }, 'road_bike')).toBe(false);
    expect(isWayAllowedForActivity({ highway: 'footway', surface: 'asphalt' }, 'road_bike')).toBe(true);
    expect(isWayAllowedForActivity({ highway: 'service', smoothness: 'bad' }, 'road_bike')).toBe(false);
    expect(isWayAllowedForActivity({ highway: 'cycleway', surface: 'crushed_limestone' }, 'road_bike')).toBe(false);
    expect(isWayAllowedForActivity({ highway: 'footway' }, 'run')).toBe(true);

    const pavedWay: OsmWayInfo = {
      id: 10,
      tags: { highway: 'residential', surface: 'asphalt', name: 'Oak Ave' },
      nodes: [1, 2],
    };
    const dirtTrack: OsmWayInfo = {
      id: 11,
      tags: { highway: 'track', name: 'Canal Maintenance Track' },
      nodes: [2, 3],
    };
    const waysById = new Map<number, OsmWayInfo>([
      [10, pavedWay],
      [11, dirtTrack],
    ]);
    const waysByNodeId = new Map<number, OsmWayInfo[]>([
      [1, [pavedWay]],
      [2, [pavedWay, dirtTrack]],
      [3, [dirtTrack]],
    ]);
    const nodeCoordsById = new Map<number, [number, number]>([
      [1, [40.0, -105.0]],
      [2, [40.001, -105.0]],
      [3, [40.002, -105.0]],
    ]);

    const audit = evaluateRouteWayTags([1, 2, 3], waysById, waysByNodeId, nodeCoordsById, 'road_bike', []);
    expect(audit.hasUnpavedTrail).toBe(true);
    expect(audit.unpavedPoints?.length).toBeGreaterThan(0);

    expect(isWayAllowedForActivity({ highway: 'service', name: 'Canal Maintenance Access' }, 'road_bike')).toBe(false);
    expect(isWayAllowedForActivity({ highway: 'service', service: 'emergency_access' }, 'road_bike')).toBe(false);
    expect(isWayAllowedForActivity({ highway: 'service', surface: 'asphalt', name: 'Canal Access' }, 'road_bike')).toBe(true);
    expect(isWayAllowedForActivity({ highway: 'steps' }, 'road_bike')).toBe(false);
    expect(isWayAllowedForActivity({ highway: 'cycleway', name: 'Old Canal Towpath' }, 'road_bike')).toBe(false);
  });
});
