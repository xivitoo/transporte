export type TransitMode = 'urbano' | 'interurbano' | 'metro';

export interface Stop {
  id: string;
  code: string;
  apiId?: string;
  name: string;
  lat: number;
  lon: number;
  mode: TransitMode;
  municipality?: string | null;
  lines: string[];
}

export interface RouteShape {
  direction: number;
  points: [number, number][];
}

export interface Route {
  id: string;
  name: string;
  color: string;
  textColor: string;
  mode: TransitMode;
  shapes: RouteShape[];
}

export interface NetworkData {
  generatedAt: string;
  source: string;
  stops: Stop[];
  routes: Route[];
}

export interface ArrivalItem {
  lineId: string;
  lineName?: string;
  color: string;
  textColor: string;
  destination: string;
  minutes: number;
  timeText?: string;
  inRoute?: boolean;
}

export interface VehicleItem {
  lineId: string;
  direction: number;
  lat: number;
  lon: number;
  seenAt?: string | null;
}

export type DayBucket = 'wd' | 'sa' | 'su' | 'all';

export type ScheduleLineMap = Record<string, number[]>;

export type StopScheduleBuckets = Partial<Record<DayBucket, ScheduleLineMap>>;

export interface StopArrivalsResult {
  source: 'realtime' | 'gtfs' | 'unavailable';
  arrivals: ArrivalItem[];
  gtfsArrivals: ArrivalItem[];
  gtfsDayLabel?: string;
  hasGtfsData?: boolean;
  vehicles: VehicleItem[];
  error?: string;
}

export type ScheduleData = Record<string, StopScheduleBuckets | ScheduleLineMap>;

export type PlannerPointKind = 'geolocation' | 'stop' | 'place' | 'map';

export interface PlannerPoint {
  lat: number;
  lon: number;
  label: string;
  subtitle?: string;
  kind: PlannerPointKind;
  stop?: Stop;
}

export interface PlannedWalkLeg {
  type: 'walk';
  fromLabel: string;
  toLabel: string;
  fromCoords: [number, number];
  toCoords: [number, number];
  distanceMeters: number;
  minutes: number;
  isTransfer: boolean;
}

export interface PlannedRideLeg {
  type: 'ride';
  route: Route;
  directionLabel: string;
  directionSubtitle: string;
  boardStop: Stop;
  alightStop: Stop;
  intermediateStops: Stop[];
  hops: number;
  distanceMeters: number;
  waitMinutes: number;
  rideMinutes: number;
  totalLegMinutes: number;
  polyline: [number, number][];
}

export type PlannedLeg = PlannedWalkLeg | PlannedRideLeg;

export interface PlannedItinerary {
  id: string;
  origin: PlannerPoint;
  destination: PlannerPoint;
  legs: PlannedLeg[];
  totalMinutes: number;
  totalDistanceMeters: number;
  transfers: number;
  rideCount: number;
  walkMinutes: number;
  hasIntermodeTransfer: boolean;
  label: string;
}
