/**
 * Connection search for the tools: uses the provider's own routing
 * (`planJourneys`) when it has one, otherwise the board-based planner.
 */
import { type Journey, planJourneys } from "./journeys";
import type { TransitProvider } from "./provider";
import { type ResolvedStation, resolveStation, resolveTarget, type StationTarget } from "./stations";
import type { BoardEntry, TransportType } from "./types";

export interface ConnectionSearch {
  from: string;
  to: string;
  departureAfter: Date;
  windowMinutes: number;
  limit: number;
  /** Undefined = provider default (board planner: 1, native routing: unlimited). */
  maxTransfers?: number;
  /** Undefined = provider default (board planner: 5 minutes, native routing: realistic transfer times). */
  minTransferMinutes?: number;
  transportTypes?: TransportType[];
  includeWalkableStops: boolean;
  /** Board planner: "auto" searches transfers only if there are few direct trains. */
  transferSearch: "auto" | "always";
}

export interface ConnectionResult {
  origin: ResolvedStation;
  target: StationTarget;
  journeys: Journey[];
  notes: string[];
  /** Departure board at the origin (board planner only). */
  departures?: BoardEntry[];
  transferStationsChecked: string[];
  /** True if the provider's own routing was used. */
  native: boolean;
}

export async function searchConnections(provider: TransitProvider, search: ConnectionSearch): Promise<ConnectionResult> {
  const [origin, target] = await Promise.all([resolveStation(provider, search.from), resolveTarget(provider, search.to)]);

  if (provider.capabilities.journeyPlanning && provider.planJourneys) {
    const plan = await provider.planJourneys({
      origin: origin.station,
      destination: target.station,
      departureAfter: search.departureAfter,
      windowMinutes: search.windowMinutes,
      limit: search.limit,
      maxTransfers: search.maxTransfers,
      transportTypes: search.transportTypes,
      minTransferMinutes: search.minTransferMinutes,
    });
    return {
      origin,
      target,
      journeys: plan.journeys.slice(0, search.limit),
      notes: plan.notes,
      transferStationsChecked: [],
      native: true,
    };
  }

  const plan = await planJourneys(provider, {
    origin: origin.station,
    destination: target,
    departureAfter: search.departureAfter,
    windowMinutes: search.windowMinutes,
    maxTransfers: (search.maxTransfers ?? 1) >= 1 ? 1 : 0,
    transferSearch: search.transferSearch,
    limit: search.limit,
    transportTypes: search.transportTypes,
    minTransferMinutes: search.minTransferMinutes ?? 5,
    includeWalkableStops: search.includeWalkableStops,
  });
  return {
    origin,
    target,
    journeys: plan.journeys,
    notes: plan.notes,
    departures: plan.departures,
    transferStationsChecked: plan.transferStationsChecked,
    native: false,
  };
}

/** The first leg that is not a walk. */
export function firstTransitLeg(journey: Journey) {
  return journey.legs.find((l) => !l.walk);
}
