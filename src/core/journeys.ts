/**
 * Board-based journey planner.
 *
 * Most open transit APIs (like DB OpenBoards) do not offer routing, only
 * departure/arrival boards. Because each board entry carries the stop
 * sequence of its journey, connections can be derived from boards:
 *
 * - Direct: departures at the origin whose following stops contain the
 *   destination; the arrival time comes from the destination's arrival board
 *   (same journey id).
 * - One transfer: stops reached by origin departures ∩ stops preceding
 *   destination arrivals = transfer candidates. For the best candidates the
 *   arrival and departure boards are fetched to check transfer times.
 */
import { distanceKm } from "./geo";
import type { TransitProvider } from "./provider";
import { findTargetStop, type StationTarget, stopMatchesTarget } from "./stations";
import { addMinutes, formatClock, minutesBetween } from "./time";
import {
  type Board,
  type BoardEntry,
  isRegionalTransport,
  type Station,
  type StopRef,
  type TrainInfo,
  type TransportType,
} from "./types";

export interface LegEvent {
  stop: StopRef;
  plannedTime: string;
  time: string;
  realtime: boolean;
  delayMinutes?: number;
  platform?: string;
  plannedPlatform?: string;
  cancelled: boolean;
}

export interface JourneyLeg {
  journeyId: string;
  /** For walking legs a pseudo entry named "Fußweg". */
  train: TrainInfo;
  /** Set for walking legs (transfers, first/last mile); only from providers with native routing. */
  walk?: { distanceMeters?: number };
  direction?: string;
  departure: LegEvent;
  /** Where the traveller leaves the train. */
  to: StopRef;
  /** Arrival details; undefined if the arrival board did not cover it. */
  arrival?: LegEvent;
  messages: string[];
  /** Notes such as cancelled stops or an early termination. */
  warnings: string[];
}

export interface Journey {
  legs: JourneyLeg[];
  transfers: number;
  departureTime: string;
  arrivalTime?: string;
  durationMinutes?: number;
  /** Waiting time at each transfer. */
  transferMinutes: number[];
  cancelled: boolean;
  /** Only regional transport (e.g. valid with the Deutschlandticket). */
  regionalOnly: boolean;
}

export interface PlanOptions {
  origin: Station;
  destination: StationTarget;
  departureAfter: Date;
  /** Departures from the origin are considered within this many minutes. */
  windowMinutes: number;
  /** 0 = direct only. */
  maxTransfers: 0 | 1;
  /** "auto": search transfers only if fewer than `limit` direct connections were found. */
  transferSearch: "auto" | "always";
  limit: number;
  transportTypes?: TransportType[];
  minTransferMinutes: number;
  includeWalkableStops: boolean;
  /** Upper bound for the travel time (default: estimated from the distance). */
  maxTravelMinutes?: number;
}

export interface PlanResult {
  journeys: Journey[];
  /** Origin departure board (all departures in the window). */
  departures: BoardEntry[];
  notes: string[];
  transferStationsChecked: string[];
}

const MAX_TRANSFER_HUBS = 2;

export async function planJourneys(provider: TransitProvider, opts: PlanOptions): Promise<PlanResult> {
  const notes: string[] = [];
  const t0 = opts.departureAfter;
  const windowEnd = addMinutes(t0, opts.windowMinutes);
  const maxStops = provider.capabilities.maxStopsPerBoard;
  const travel = estimateTravel(opts.origin, opts.destination.station, opts.maxTravelMinutes);

  // 1. Departures at the origin, with complete stop sequences.
  const depBoard = await provider.getBoard({
    kind: "departures",
    stopIds: opts.origin.stopIds.slice(0, maxStops),
    from: t0,
    until: windowEnd,
    transportTypes: opts.transportTypes,
    includeWalkableStops: opts.includeWalkableStops,
    allStops: true,
    maxRequests: 3,
  });
  if (depBoard.truncated) {
    notes.push(`Abfahrten am Startbahnhof nur bis ${formatClock(depBoard.coveredUntil)} vollständig ausgewertet.`);
  }
  const originIds = new Set([...opts.origin.stopIds, ...depBoard.stops.map((s) => s.id)]);

  // 2. Direct candidates: departures whose following stops contain the destination.
  const direct: Array<{ dep: BoardEntry; target: StopRef }> = [];
  for (const dep of depBoard.entries) {
    if (opts.destination.stopIds.has(dep.stop.id)) continue;
    const target = findTargetStop(dep, opts.destination);
    if (target) direct.push({ dep, target });
  }
  const reachableDirect = direct.filter((d) => !d.dep.cancelled && !d.target.cancelled);
  const wantTransfers =
    opts.maxTransfers >= 1 && (opts.transferSearch === "always" || reachableDirect.length < opts.limit);

  // 3. Arrivals at the destination (arrival times of direct trains; second legs of transfers).
  let arrBoard: Board | undefined;
  if (direct.length > 0 || wantTransfers) {
    const firstDep = direct.length > 0 && !wantTransfers ? earliest(direct.map((d) => d.dep.time)) : t0;
    const lastDep = direct.length > 0 && !wantTransfers ? latest(direct.map((d) => d.dep.time)) : windowEnd;
    const stopIds = unique([...opts.destination.station.stopIds, ...direct.map((d) => d.target.id)]).slice(0, maxStops);
    try {
      arrBoard = await provider.getBoard({
        kind: "arrivals",
        stopIds,
        from: addMinutes(firstDep, travel.min),
        until: addMinutes(lastDep, travel.max),
        transportTypes: wantTransfers ? opts.transportTypes : unique(direct.map((d) => d.dep.train.type)),
        allStops: wantTransfers,
        maxRequests: wantTransfers ? 4 : 3,
      });
    } catch (error) {
      notes.push(`Ankunftstafel am Ziel nicht abrufbar (${errorText(error)}) – Ankunftszeiten fehlen.`);
    }
  }
  const arrivals = indexByJourney(arrBoard?.entries ?? []);

  // 4. Direct journeys.
  const journeys: Journey[] = direct.map(({ dep, target }) =>
    buildJourney([{ dep, to: target, arr: findEvent(arrivals, dep, dep.time, target.id, opts.destination.station.stopIds) }]),
  );
  if (direct.some((d) => !findEvent(arrivals, d.dep, d.dep.time, d.target.id)) && arrBoard?.truncated) {
    notes.push("Für einige Direktverbindungen liegt die Ankunft außerhalb des ausgewerteten Zeitfensters.");
  }

  // 5. Connections with one transfer.
  const transferStationsChecked: string[] = [];
  if (wantTransfers && arrBoard) {
    const directIds = new Set(direct.map((d) => d.dep.journeyId));
    const firstLegs = depBoard.entries.filter((d) => !d.cancelled && !directIds.has(d.journeyId));
    const secondLegs = arrBoard.entries.filter(
      (a) => !a.cancelled && !directIds.has(a.journeyId) && Date.parse(a.time) > t0.getTime(),
    );
    const hubs = transferCandidates(firstLegs, secondLegs, originIds, opts.destination).slice(0, MAX_TRANSFER_HUBS);

    const results = await Promise.all(
      hubs.map(async (hub) => {
        transferStationsChecked.push(hub.stop.name);
        try {
          return await connectViaHub(provider, hub, opts, t0, windowEnd, travel.max);
        } catch (error) {
          notes.push(`Umstieg in ${hub.stop.name} nicht prüfbar: ${errorText(error)}`);
          return [];
        }
      }),
    );
    journeys.push(...results.flat());
  }

  return {
    journeys: selectJourneys(journeys, opts.limit),
    departures: depBoard.entries,
    notes,
    transferStationsChecked,
  };
}

// ---------------------------------------------------------------------------
// Transfers
// ---------------------------------------------------------------------------

interface Hub {
  stop: StopRef;
  firstLegs: BoardEntry[];
  secondLegs: BoardEntry[];
  score: number;
}

/** Stops reachable from the origin AND preceding arrivals at the destination, best first. */
export function transferCandidates(
  firstLegs: BoardEntry[],
  secondLegs: BoardEntry[],
  originIds: Set<string>,
  destination: StationTarget,
): Hub[] {
  const reach = new Map<string, { stop: StopRef; legs: BoardEntry[] }>();
  for (const dep of firstLegs) {
    for (const stop of downstream(dep)) {
      if (stop.cancelled || originIds.has(stop.id) || stopMatchesTarget(stop, destination)) continue;
      const item = reach.get(stop.id) ?? { stop, legs: [] };
      if (!item.legs.includes(dep)) item.legs.push(dep);
      reach.set(stop.id, item);
    }
  }
  const hubs = new Map<string, Hub>();
  for (const arr of secondLegs) {
    for (const stop of upstream(arr)) {
      const first = reach.get(stop.id);
      if (!first || stop.cancelled) continue;
      const hub = hubs.get(stop.id) ?? { stop: first.stop, firstLegs: first.legs, secondLegs: [], score: 0 };
      if (!hub.secondLegs.includes(arr)) hub.secondLegs.push(arr);
      hubs.set(stop.id, hub);
    }
  }
  for (const hub of hubs.values()) {
    hub.score = hub.firstLegs.length * hub.secondLegs.length * (/\bHbf\b/.test(hub.stop.name) ? 1.5 : 1);
  }
  return [...hubs.values()].sort((a, b) => b.score - a.score);
}

async function connectViaHub(
  provider: TransitProvider,
  hub: Hub,
  opts: PlanOptions,
  t0: Date,
  windowEnd: Date,
  maxTravel: number,
): Promise<Journey[]> {
  const until = addMinutes(windowEnd, maxTravel);
  const [hubArrivals, hubDepartures] = await Promise.all([
    provider.getBoard({
      kind: "arrivals",
      stopIds: [hub.stop.id],
      from: t0,
      until,
      transportTypes: unique(hub.firstLegs.map((l) => l.train.type)),
      maxRequests: 2,
    }),
    provider.getBoard({
      kind: "departures",
      stopIds: [hub.stop.id],
      from: addMinutes(t0, opts.minTransferMinutes),
      until,
      transportTypes: unique(hub.secondLegs.map((l) => l.train.type)),
      maxRequests: 2,
    }),
  ]);
  const arrivalsAtHub = indexByJourney(hubArrivals.entries);
  const departuresAtHub = indexByJourney(hubDepartures.entries);

  // For every second leg keep only the latest feasible first leg (shortest wait).
  const bySecondLeg = new Map<string, Journey>();
  for (const first of hub.firstLegs) {
    const arrivalAtHub = findEvent(arrivalsAtHub, first, first.time, hub.stop.id);
    if (!arrivalAtHub || arrivalAtHub.cancelled) continue;
    const earliestDeparture = Date.parse(arrivalAtHub.time) + opts.minTransferMinutes * 60_000;

    let best: { dep: BoardEntry; arr: BoardEntry } | undefined;
    for (const second of hub.secondLegs) {
      const depAtHub = eventsOf(departuresAtHub, second).find(
        (d) => !d.cancelled && Date.parse(d.time) >= earliestDeparture && Date.parse(d.time) < Date.parse(second.time),
      );
      if (!depAtHub) continue;
      if (
        !best ||
        Date.parse(second.time) < Date.parse(best.arr.time) ||
        (second.time === best.arr.time && Date.parse(depAtHub.time) > Date.parse(best.dep.time))
      ) {
        best = { dep: depAtHub, arr: second };
      }
    }
    if (!best) continue;
    const journey = buildJourney([
      { dep: first, to: arrivalAtHub.stop, arr: arrivalAtHub },
      { dep: best.dep, to: best.arr.stop, arr: best.arr },
    ]);
    const key = best.arr.journeyId;
    const existing = bySecondLeg.get(key);
    if (!existing || Date.parse(journey.departureTime) > Date.parse(existing.departureTime)) {
      bySecondLeg.set(key, journey);
    }
  }
  return [...bySecondLeg.values()];
}

function downstream(entry: BoardEntry): StopRef[] {
  return entry.destination ? [...entry.stops, entry.destination] : entry.stops;
}

function upstream(entry: BoardEntry): StopRef[] {
  return entry.origin ? [entry.origin, ...entry.stops] : entry.stops;
}

// ---------------------------------------------------------------------------
// Building and selecting journeys
// ---------------------------------------------------------------------------

function toEvent(entry: BoardEntry): LegEvent {
  return {
    stop: entry.stop,
    plannedTime: entry.plannedTime,
    time: entry.time,
    realtime: entry.realtime,
    ...(entry.delayMinutes !== undefined ? { delayMinutes: entry.delayMinutes } : {}),
    ...(entry.platform ? { platform: entry.platform } : {}),
    ...(entry.plannedPlatform ? { plannedPlatform: entry.plannedPlatform } : {}),
    cancelled: entry.cancelled,
  };
}

/** Cancelled stops listed by name in a diversion warning. */
const MAX_LISTED_STOPS = 5;

/**
 * Explains why a train serves a stop that is not on its regular route, e.g. a
 * diverted RE 7 Wuppertal – Köln that stops in Düsseldorf today.
 */
function describeDiversion(dep: BoardEntry, to: StopRef, arr: BoardEntry | undefined): string | undefined {
  // The arrival may be at another stop of the same city than `to`.
  const atTarget = arr === undefined || arr.stop.id === to.id;
  const targetCancelled = (atTarget && to.cancelled) || arr?.cancelled;
  const targetAdditional = (atTarget && to.additional) || arr?.additional;
  const additional = unique([
    ...(dep.additional && !dep.cancelled ? [dep.stop.name] : []),
    ...(targetAdditional && !targetCancelled ? [(arr?.stop ?? to).name] : []),
  ]);
  if (additional.length === 0) return undefined;

  const text = `Zug hält außerplanmäßig in ${additional.join(" und ")}`;
  const skipped = unique(dep.stops.filter((s) => s.cancelled).map((s) => s.name));
  // For replacement trains every stop may be flagged as additional; "Ersatzzug" already says it all.
  if (skipped.length === 0) return dep.replacementFor ? undefined : `Zusatzhalt: ${text}`;
  const more = skipped.length - MAX_LISTED_STOPS;
  const listed = skipped.slice(0, MAX_LISTED_STOPS).join(", ");
  return `Umleitung: ${text}; entfallende Halte: ${listed}${more > 0 ? ` und ${more} weitere` : ""}`;
}

export function buildJourney(parts: Array<{ dep: BoardEntry; to: StopRef; arr?: BoardEntry }>): Journey {
  const legs: JourneyLeg[] = parts.map(({ dep, to, arr }) => {
    const warnings: string[] = [];
    if (to.cancelled) warnings.push(`Halt ${to.name} entfällt`);
    if (dep.plannedDestination && dep.destination) {
      warnings.push(`Zug endet vorzeitig in ${dep.destination.name} (statt ${dep.plannedDestination.name})`);
    }
    if (dep.train.replacementBy) warnings.push(`Ersatzverkehr (${dep.train.replacementBy})`);
    else if (dep.replacementFor) {
      warnings.push(dep.replacementFor.length > 0 ? `Ersatzzug für ${dep.replacementFor.join(", ")}` : "Ersatzzug");
    }
    const diversion = describeDiversion(dep, to, arr);
    if (diversion) warnings.push(diversion);
    return {
      journeyId: dep.journeyId,
      train: dep.train,
      ...(dep.direction ? { direction: dep.direction } : {}),
      departure: toEvent(dep),
      to: arr?.stop ?? to,
      ...(arr ? { arrival: toEvent(arr) } : {}),
      messages: unique([...dep.messages, ...(arr?.messages ?? [])]),
      warnings,
    };
  });
  const first = legs[0] as JourneyLeg;
  const last = legs[legs.length - 1] as JourneyLeg;
  const transferMinutes: number[] = [];
  for (let i = 1; i < legs.length; i++) {
    const prevArrival = legs[i - 1]?.arrival?.time;
    const next = legs[i]?.departure.time;
    if (prevArrival && next) transferMinutes.push(minutesBetween(prevArrival, next));
  }
  const arrivalTime = last.arrival?.time;
  return {
    legs,
    transfers: legs.length - 1,
    departureTime: first.departure.time,
    ...(arrivalTime ? { arrivalTime, durationMinutes: minutesBetween(first.departure.time, arrivalTime) } : {}),
    transferMinutes,
    cancelled: legs.some((l) => l.departure.cancelled || l.arrival?.cancelled || l.to.cancelled),
    regionalOnly: legs.every((l) => isRegionalTransport(l.train.type)),
  };
}

/**
 * Sorts by departure, drops transfer connections that are dominated by
 * another connection (leaves later, arrives earlier, fewer transfers) and
 * returns `limit` usable journeys plus cancelled ones in between.
 */
export function selectJourneys(journeys: Journey[], limit: number): Journey[] {
  const usable = journeys.filter((j) => !j.cancelled);
  const filtered = journeys.filter((j) => j.transfers === 0 || j.cancelled || !usable.some((o) => dominates(o, j)));
  const sorted = filtered.sort(
    (a, b) =>
      Date.parse(a.departureTime) - Date.parse(b.departureTime) ||
      (Date.parse(a.arrivalTime ?? "") || Infinity) - (Date.parse(b.arrivalTime ?? "") || Infinity),
  );
  const result: Journey[] = [];
  let count = 0;
  for (const journey of sorted) {
    if (count >= limit) break;
    result.push(journey);
    if (!journey.cancelled) count += 1;
  }
  return result;
}

function dominates(a: Journey, b: Journey): boolean {
  if (a === b || !a.arrivalTime || !b.arrivalTime) return false;
  const aDep = Date.parse(a.departureTime);
  const bDep = Date.parse(b.departureTime);
  const aArr = Date.parse(a.arrivalTime);
  const bArr = Date.parse(b.arrivalTime);
  const notWorse = aDep >= bDep && aArr <= bArr && a.transfers <= b.transfers;
  const better = aDep > bDep || aArr < bArr || a.transfers < b.transfers;
  return notWorse && better;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

export function indexByJourney(entries: BoardEntry[]): Map<string, BoardEntry[]> {
  const map = new Map<string, BoardEntry[]>();
  for (const entry of entries) {
    for (const key of [entry.journeyId, fallbackKey(entry)]) {
      if (!key) continue;
      const list = map.get(key) ?? [];
      list.push(entry);
      map.set(key, list);
    }
  }
  return map;
}

/** Secondary key in case journey ids differ between boards: train number + journey origin. */
function fallbackKey(entry: BoardEntry): string | undefined {
  return entry.train.number && entry.origin ? `#${entry.train.category}|${entry.train.number}|${entry.origin.id}` : undefined;
}

/**
 * Finds the arrival/departure of the same journey on another board after a
 * given time, preferring a specific stop (and then any of `preferredStopIds`).
 */
export function findEvent(
  index: Map<string, BoardEntry[]>,
  journey: BoardEntry,
  afterIso: string,
  preferredStopId?: string,
  preferredStopIds: string[] = [],
): BoardEntry | undefined {
  const after = Date.parse(afterIso);
  const candidates = eventsOf(index, journey).filter((e) => Date.parse(e.time) > after);
  return (
    candidates.find((e) => e.stop.id === preferredStopId) ??
    candidates.find((e) => preferredStopIds.includes(e.stop.id)) ??
    candidates[0]
  );
}

/** Entries of the same journey on another board. */
function eventsOf(index: Map<string, BoardEntry[]>, journey: BoardEntry): BoardEntry[] {
  return index.get(journey.journeyId) ?? index.get(fallbackKey(journey) ?? "") ?? [];
}

/** Bounds for the travel time between two stations in minutes. */
export function estimateTravel(
  origin: Station,
  destination: Station,
  override?: number,
): { min: number; max: number } {
  if (!origin.coordinates || !destination.coordinates) return { min: 0, max: override ?? 300 };
  const km = distanceKm(origin.coordinates, destination.coordinates);
  // Fastest: ~250 km/h as the crow flies; slowest: ~45 km/h plus buffer.
  const min = Math.floor((km / 250) * 60);
  const max = override ?? Math.min(8 * 60, Math.max(60, Math.round((km / 45) * 60 + 45)));
  return { min, max: Math.max(max, min + 30) };
}

function unique<T>(items: T[]): T[] {
  return [...new Set(items)];
}

function earliest(times: string[]): Date {
  return new Date(Math.min(...times.map((t) => Date.parse(t))));
}

function latest(times: string[]): Date {
  return new Date(Math.max(...times.map((t) => Date.parse(t))));
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
