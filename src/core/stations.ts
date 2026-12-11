import { UserFacingError } from "./errors";
import type { TransitProvider } from "./provider";
import { nameMatchesTokens, queryTokens } from "./text";
import type { BoardEntry, Station, StopRef } from "./types";

export interface ResolvedStation {
  station: Station;
  /** Other plausible matches, so the model can correct a wrong guess. */
  alternatives: Station[];
}

const ID_PATTERN = /^\d{1,9}$/;

/** True if the input is a stop id of the provider rather than a name. */
export function isStopId(provider: TransitProvider, input: string): boolean {
  const value = input.trim();
  return provider.isStopId ? provider.isStopId(value) : ID_PATTERN.test(value);
}

/**
 * Resolves user input (station name or id) to a station of the provider.
 * Names are matched fuzzily; the best match wins and runner-ups are returned.
 */
export async function resolveStation(
  provider: TransitProvider,
  input: string,
): Promise<ResolvedStation> {
  const value = input.trim();
  if (value === "") throw new UserFacingError("Bitte einen Bahnhof angeben.");

  if (isStopId(provider, value)) {
    const station = await provider.getStation(value);
    if (station) return { station, alternatives: [] };
    // Unknown to the master data, but boards may still work for it (e.g. EVA numbers of non-DB stops).
    return {
      station: { id: value, name: value, stopIds: [value], providerId: provider.id },
      alternatives: [],
    };
  }

  const candidates = await provider.searchStations(value, 6);
  const [best, ...rest] = candidates;
  if (!best) {
    throw new UserFacingError(
      `Kein Bahnhof gefunden für "${value}". Tipp: offiziellen Namen verwenden (z. B. "Köln Hbf", "Frankfurt (Main) Hbf") oder search_stations nutzen.`,
    );
  }
  return { station: best, alternatives: rest.slice(0, 4) };
}

/**
 * A destination to look for in the stop lists of journeys. Matches the resolved
 * station(s) by id and – for name queries – every stop whose name matches the
 * query, so "Köln" also finds trains to "Köln Messe/Deutz".
 */
export interface StationTarget {
  query: string;
  station: Station;
  alternatives: Station[];
  stopIds: Set<string>;
  nameTokens?: string[];
}

export async function resolveTarget(
  provider: TransitProvider,
  input: string,
): Promise<StationTarget> {
  const { station, alternatives } = await resolveStation(provider, input);
  const isId = isStopId(provider, input);
  const tokens = isId ? undefined : queryTokens(input);
  return {
    query: input,
    station,
    alternatives,
    stopIds: new Set(station.stopIds),
    nameTokens: tokens && tokens.length > 0 ? tokens : undefined,
  };
}

export function stopMatchesTarget(stop: StopRef, target: StationTarget): boolean {
  if (target.stopIds.has(stop.id)) return true;
  return target.nameTokens !== undefined && nameMatchesTokens(stop.name, target.nameTokens);
}

/**
 * Finds the stop of a board entry that matches the target – for departures
 * among the following stops (incl. final destination), for arrivals among the
 * previous stops (incl. origin). Prefers the resolved main station over other
 * matching stops. Cancelled stops are returned with `cancelled`.
 */
export function findTargetStop(entry: BoardEntry, target: StationTarget): StopRef | undefined {
  const seen = new Set<string>();
  const candidates: StopRef[] = [];
  const sequence =
    entry.kind === "departure"
      ? [...entry.stops, entry.destination, entry.plannedDestination]
      : [entry.origin, ...entry.stops];
  for (const stop of sequence.filter((s): s is StopRef => s !== undefined)) {
    if (seen.has(stop.id) || stop.id === entry.stop.id) continue;
    seen.add(stop.id);
    if (stopMatchesTarget(stop, target)) candidates.push(stop);
  }
  if (candidates.length === 0) return undefined;
  const reachable = candidates.filter((s) => !s.cancelled && !isBeyondDifferingDestination(entry, s));
  const pool = reachable.length > 0 ? reachable : candidates.map((s) => ({ ...s, cancelled: true }));
  return pool.find((s) => target.station.stopIds.includes(s.id)) ?? pool[0];
}

/** A train that ends early (differing destination) does not reach the planned destination. */
function isBeyondDifferingDestination(entry: BoardEntry, stop: StopRef): boolean {
  return (
    entry.plannedDestination !== undefined &&
    entry.destination !== undefined &&
    entry.plannedDestination.id !== entry.destination.id &&
    stop.id === entry.plannedDestination.id
  );
}

export function describeStation(station: Station): Record<string, unknown> {
  return {
    name: station.name,
    id: station.id,
    ...(station.stopIds.length > 1 ? { stopIds: station.stopIds } : {}),
  };
}
