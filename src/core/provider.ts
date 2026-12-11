import type { Journey } from "./journeys";
import type {
  Board,
  BoardQuery,
  Coordinates,
  Station,
  StationDetails,
  StationWithDistance,
  TransportType,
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
  /** Native journey planning via `planJourneys` (any number of transfers, walking legs). */
  journeyPlanning: boolean;
  /** Addresses and other places (not only stops) can be used as origin/destination. */
  addresses: boolean;
  /** Max number of stop ids a single board request accepts. */
  maxStopsPerBoard: number;
}

/** A journey search for providers with their own routing (see `TransitProvider.planJourneys`). */
export interface JourneyRequest {
  /** A stop, or – if `kind` is set – an address/place, routed by its coordinates. */
  origin: Station;
  destination: Station;
  departureAfter: Date;
  /** Departures within this many minutes after `departureAfter` are of interest. */
  windowMinutes: number;
  /** Number of journeys wanted (more may be returned). */
  limit: number;
  /** Undefined = no limit (provider default). */
  maxTransfers?: number;
  transportTypes?: TransportType[];
  /** Undefined = the provider's realistic transfer times. */
  minTransferMinutes?: number;
}

export interface JourneyResponse {
  journeys: Journey[];
  notes: string[];
}

/**
 * Contract every transit data provider implements.
 *
 * Journey planning comes in two flavours:
 * - Providers with their own routing (e.g. Transitous/MOTIS) implement
 *   `planJourneys` and set `capabilities.journeyPlanning`. Tools always use it
 *   when present.
 * - For all others, journeys (direct connections, one transfer, alternatives,
 *   nearby stations with direct trains) are derived generically from
 *   `getBoard` (src/core/journeys.ts), so a new provider gets all tools as soon
 *   as it delivers departure/arrival boards with the stop sequence of each journey.
 */
export interface TransitProvider {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  /** Human readable description of geographical/modal coverage and limitations. */
  readonly coverage: string;
  readonly attribution?: string;
  readonly capabilities: ProviderCapabilities;

  /**
   * Search stations by (partial) name, best match first. Providers with
   * `capabilities.addresses` may also return addresses/places (`Station.kind`).
   */
  searchStations(query: string, limit: number): Promise<Station[]>;

  /** Look up a station by one of its ids. Returns undefined if unknown. */
  getStation(id: string): Promise<Station | undefined>;

  /** True if the input is one of this provider's stop ids (default: digits only). */
  isStopId?(input: string): boolean;

  /** Stations around a coordinate, nearest first. */
  findNearbyStations?(
    center: Coordinates,
    radiusKm: number,
    limit: number,
  ): Promise<StationWithDistance[]>;

  /** Departure or arrival board for one or more stop ids. */
  getBoard(query: BoardQuery): Promise<Board>;

  /** Native journey planning (door-to-door, any number of transfers). */
  planJourneys?(request: JourneyRequest): Promise<JourneyResponse>;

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
