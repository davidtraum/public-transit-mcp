/**
 * Provider-independent domain model.
 *
 * Every transit provider (Deutsche Bahn, Transitous, later e.g. regional APIs)
 * maps its API responses onto these types, so that the MCP tools and the
 * journey planner work the same way for all providers.
 */

export type TransportType =
  | "HIGH_SPEED_TRAIN"
  | "INTERCITY_TRAIN"
  | "INTER_REGIONAL_TRAIN"
  | "REGIONAL_TRAIN"
  | "CITY_TRAIN"
  | "SUBWAY"
  | "TRAM"
  | "BUS"
  /** Long-distance bus [Fernbus]. */
  | "COACH"
  | "FERRY"
  | "SHUTTLE"
  /** Aerial lift or funicular [Seilbahn, Standseilbahn]. */
  | "CABLE_CAR"
  | "FLIGHT"
  | "CHARTER_TRAIN"
  | "UNKNOWN";

export const TRANSPORT_TYPES: readonly TransportType[] = [
  "HIGH_SPEED_TRAIN",
  "INTERCITY_TRAIN",
  "INTER_REGIONAL_TRAIN",
  "REGIONAL_TRAIN",
  "CITY_TRAIN",
  "SUBWAY",
  "TRAM",
  "BUS",
  "COACH",
  "FERRY",
  "SHUTTLE",
  "CABLE_CAR",
  "FLIGHT",
  "CHARTER_TRAIN",
  "UNKNOWN",
];

/** Local/regional transport types (e.g. valid with the Deutschlandticket). */
export const REGIONAL_TRANSPORT_TYPES: readonly TransportType[] = [
  "INTER_REGIONAL_TRAIN",
  "REGIONAL_TRAIN",
  "CITY_TRAIN",
  "SUBWAY",
  "TRAM",
  "BUS",
  "FERRY",
  "SHUTTLE",
];

export function isRegionalTransport(type: TransportType): boolean {
  return REGIONAL_TRANSPORT_TYPES.includes(type);
}

export interface Coordinates {
  latitude: number;
  longitude: number;
}

export interface Station {
  /** Provider-specific primary id (DB: main EVA number). */
  id: string;
  name: string;
  /** All ids that can be used to request boards for this station (DB: all EVA numbers). */
  stopIds: string[];
  coordinates?: Coordinates;
  providerId: string;
  /** Size/importance, 1 = largest (DB station category 1–7). */
  category?: number;
  /** Additional provider-specific identifiers (e.g. StaDa number, RIL100 code). */
  extra?: Record<string, string | number>;
  /**
   * Set if this is not a stop but an address or another place (e.g. a POI or a
   * town) that only providers with door-to-door routing can use.
   */
  kind?: "address" | "place";
}

export interface StationWithDistance extends Station {
  distanceKm: number;
}

export interface StopRef {
  id: string;
  name: string;
  cancelled?: boolean;
  additional?: boolean;
  /** Display priority of a via stop (1 = most important). */
  priority?: number;
}

export interface TrainInfo {
  /** Name as shown to travellers, e.g. "ICE 945", "RE 1", "S 6". */
  name: string;
  /** Category, e.g. "ICE", "RE", "S". */
  category: string;
  number?: string;
  line?: string;
  type: TransportType;
  /** Marketing name, e.g. "Sprinter". */
  label?: string;
  operator?: string;
  /** Set for rail replacement services (SEV); value is the real vehicle type (e.g. BUS). */
  replacementBy?: TransportType;
}

export interface BoardEntry {
  kind: "departure" | "arrival";
  journeyId: string;
  /** The stop where this departure/arrival happens. */
  stop: StopRef;
  /** Scheduled time (ISO 8601). */
  plannedTime: string;
  /** Best known time (real-time forecast if available, ISO 8601). */
  time: string;
  /** True if `time` is based on real-time/forecast data. */
  realtime: boolean;
  delayMinutes?: number;
  platform?: string;
  plannedPlatform?: string;
  cancelled: boolean;
  additional: boolean;
  train: TrainInfo;
  /** Direction text ("Richtung"). */
  direction?: string;
  origin?: StopRef;
  /** Effective final destination (differs from the planned one if the train ends early). */
  destination?: StopRef;
  plannedDestination?: StopRef;
  /** For departures: following stops; for arrivals: previous stops. Route order. */
  stops: StopRef[];
  /** Human readable disruption texts, delay reasons and notes. */
  messages: string[];
  /** The whole journey is cancelled. */
  journeyCancelled?: boolean;
  /** Set for replacement trains [Ersatzzug]: the trains being replaced (empty if unknown). */
  replacementFor?: string[];
}

export interface Board {
  kind: "departures" | "arrivals";
  entries: BoardEntry[];
  /** Stop places the board was created for. */
  stops: StopRef[];
  /** Entries are complete up to this time (ISO 8601). */
  coveredUntil: string;
  /** True if the requested window could not be covered completely. */
  truncated: boolean;
  /** Station-level disruption messages. */
  messages: string[];
}

export interface BoardQuery {
  kind: "departures" | "arrivals";
  stopIds: string[];
  from: Date;
  until: Date;
  transportTypes?: TransportType[];
  /** Also include stop places in walking distance that the provider groups with the station. */
  includeWalkableStops?: boolean;
  /** Return all stops of each journey (needed for routing) instead of only the most important ones. */
  allStops?: boolean;
  /** Upper bound of API requests used to cover the time window. */
  maxRequests?: number;
}

export interface FacilityStatus {
  type: string;
  description?: string;
  state: "ACTIVE" | "INACTIVE" | "UNKNOWN";
  stateExplanation?: string;
  expectedBackInService?: string;
}

export interface StationDetails {
  station: Station;
  /** Free-form, provider-specific facts (address, services, opening hours, ...). */
  facts: Record<string, unknown>;
  facilities?: FacilityStatus[];
  /** Hints about data that could not be loaded. */
  warnings: string[];
}
