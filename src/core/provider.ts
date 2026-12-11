import type {
  Board,
  BoardQuery,
  Coordinates,
  Station,
  StationDetails,
  StationWithDistance,
} from "./types";

/**
 * What a provider can do. Tools check these flags and give a helpful error
 * instead of failing when a capability is missing.
 */
export interface ProviderCapabilities {
  stationSearch: boolean;
  nearbyStations: boolean;
  departures: boolean;
  arrivals: boolean;
  stationDetails: boolean;
  facilityStatus: boolean;
  /** Max number of stop ids a single board request accepts. */
  maxStopsPerBoard: number;
}

/**
 * Contract every transit data provider implements.
 *
 * Journey planning (direct connections, one transfer, alternatives, nearby
 * stations with direct trains) is implemented generically on top of
 * `getBoard`, so a new provider gets all tools as soon as it delivers
 * departure/arrival boards with the stop sequence of each journey.
 */
export interface TransitProvider {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  /** Human readable description of geographical/modal coverage and limitations. */
  readonly coverage: string;
  readonly attribution?: string;
  readonly capabilities: ProviderCapabilities;

  /** Search stations by (partial) name, best match first. */
  searchStations(query: string, limit: number): Promise<Station[]>;

  /** Look up a station by one of its ids. Returns undefined if unknown. */
  getStation(id: string): Promise<Station | undefined>;

  /** Stations around a coordinate, nearest first. */
  findNearbyStations?(
    center: Coordinates,
    radiusKm: number,
    limit: number,
  ): Promise<StationWithDistance[]>;

  /** Departure or arrival board for one or more stop ids. */
  getBoard(query: BoardQuery): Promise<Board>;

  /** Detailed station information (services, accessibility, elevators, ...). */
  getStationDetails?(station: Station): Promise<StationDetails>;
}

/** Runtime context handed to providers. */
export interface ProviderContext {
  /** Schedule background work (e.g. cache writes) that may outlive the response. */
  waitUntil(promise: Promise<unknown>): void;
}

export interface ProviderFactory<E = unknown> {
  readonly id: string;
  readonly name: string;
  /** Returns a list of missing configuration items (empty = ready). */
  missingConfig(env: E): string[];
  create(env: E, ctx: ProviderContext): TransitProvider;
}
