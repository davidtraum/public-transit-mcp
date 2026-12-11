/**
 * "Which station near me has a direct train to X?"
 *
 * Fetches one combined departure board for all stations around a point
 * (DB OpenBoards accepts up to 15 stop places per request) and keeps the
 * departures whose following stops contain the destination.
 */
import { UserFacingError } from "./errors";
import { buildJourney, estimateTravel, findEvent, indexByJourney, type Journey } from "./journeys";
import type { TransitProvider } from "./provider";
import { findTargetStop, type StationTarget } from "./stations";
import { addMinutes, formatClock } from "./time";
import type { Board, BoardEntry, Coordinates, StationWithDistance, StopRef, TransportType } from "./types";

export interface NearbyDirectOptions {
  center: Coordinates;
  /** A station the user named; always included. */
  anchor?: StationWithDistance;
  radiusKm: number;
  maxStations: number;
  destination: StationTarget;
  departureAfter: Date;
  windowMinutes: number;
  transportTypes?: TransportType[];
  perStationLimit: number;
}

export interface NearbyStationResult {
  station: StationWithDistance;
  journeys: Journey[];
}

export interface NearbyDirectResult {
  withDirect: NearbyStationResult[];
  withoutDirect: StationWithDistance[];
  notes: string[];
}

export async function findNearbyDirect(
  provider: TransitProvider,
  opts: NearbyDirectOptions,
): Promise<NearbyDirectResult> {
  if (!provider.findNearbyStations) {
    throw new UserFacingError(`Anbieter "${provider.name}" unterstützt keine Umkreissuche.`);
  }
  const maxStations = Math.min(opts.maxStations, provider.capabilities.maxStopsPerBoard);
  let stations = await provider.findNearbyStations(opts.center, opts.radiusKm, maxStations);
  if (opts.anchor && !stations.some((s) => s.id === opts.anchor?.id)) {
    stations = [opts.anchor, ...stations].slice(0, maxStations);
  }
  // Stations that are part of the destination itself are not interesting.
  stations = stations.filter((s) => !s.stopIds.some((id) => opts.destination.stopIds.has(id)));
  if (stations.length === 0) {
    throw new UserFacingError(
      `Keine Bahnhöfe im Umkreis von ${opts.radiusKm} km gefunden. Radius vergrößern (radius_km)?`,
    );
  }

  const notes: string[] = [];
  const windowEnd = addMinutes(opts.departureAfter, opts.windowMinutes);
  const board = await provider.getBoard({
    kind: "departures",
    stopIds: stations.map((s) => s.id),
    from: opts.departureAfter,
    until: windowEnd,
    transportTypes: opts.transportTypes,
    allStops: true,
    maxRequests: 3,
  });
  if (board.truncated) {
    notes.push(`Abfahrten nur bis ${formatClock(board.coveredUntil)} vollständig ausgewertet (viele Züge im Umkreis).`);
  }

  const stationOf = new Map<string, StationWithDistance>();
  for (const station of stations) for (const id of station.stopIds) stationOf.set(id, station);

  const candidates: Array<{ dep: BoardEntry; target: StopRef; station: StationWithDistance }> = [];
  for (const dep of board.entries) {
    const station = stationOf.get(dep.stop.id);
    if (!station) continue;
    const target = findTargetStop(dep, opts.destination);
    if (target) candidates.push({ dep, target, station });
  }

  // Arrival times at the destination for all candidate trains (one board request).
  let arrivals: Board | undefined;
  if (candidates.length > 0) {
    const times = candidates.map((c) => Date.parse(c.dep.time));
    const nearest = stations[0] as StationWithDistance;
    const travel = estimateTravel(nearest, opts.destination.station);
    try {
      arrivals = await provider.getBoard({
        kind: "arrivals",
        stopIds: [...new Set([...opts.destination.station.stopIds, ...candidates.map((c) => c.target.id)])].slice(
          0,
          provider.capabilities.maxStopsPerBoard,
        ),
        from: addMinutes(new Date(Math.min(...times)), travel.min),
        until: addMinutes(new Date(Math.max(...times)), travel.max),
        transportTypes: [...new Set(candidates.map((c) => c.dep.train.type))],
        maxRequests: 3,
      });
    } catch (error) {
      notes.push(`Ankunftszeiten am Ziel nicht abrufbar: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  const arrivalIndex = indexByJourney(arrivals?.entries ?? []);

  const byStation = new Map<string, NearbyStationResult>();
  for (const { dep, target, station } of candidates) {
    const arr = findEvent(arrivalIndex, dep, dep.time, target.id, opts.destination.station.stopIds);
    const result = byStation.get(station.id) ?? { station, journeys: [] };
    result.journeys.push(buildJourney([{ dep, to: target, arr }]));
    byStation.set(station.id, result);
  }

  const withDirect = [...byStation.values()]
    .map((r) => ({
      station: r.station,
      journeys: r.journeys
        .sort((a, b) => Date.parse(a.departureTime) - Date.parse(b.departureTime))
        .slice(0, opts.perStationLimit),
    }))
    .sort((a, b) => a.station.distanceKm - b.station.distanceKm);
  const withoutDirect = stations.filter((s) => !byStation.has(s.id));
  return { withDirect, withoutDirect, notes };
}
