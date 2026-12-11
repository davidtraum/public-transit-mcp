/**
 * Turns domain objects into compact, LLM-friendly JSON: local German times
 * ("16:42"), delays in minutes, and no empty fields.
 */
import type { Journey, JourneyLeg, LegEvent } from "../core/journeys";
import { formatDuration, formatTimeRelative, minutesBetween } from "../core/time";
import type { BoardEntry, Station, StationWithDistance, StopRef } from "../core/types";
import { roundKm } from "../core/geo";

type Json = Record<string, unknown>;

/** Removes undefined, null, false and empty arrays/objects (recursively). */
export function compact<T>(value: T): T {
  if (Array.isArray(value)) return value.map(compact) as T;
  if (value && typeof value === "object") {
    const out: Json = {};
    for (const [key, v] of Object.entries(value as Json)) {
      const c = compact(v);
      if (c === undefined || c === null || c === false) continue;
      if (Array.isArray(c) && c.length === 0) continue;
      if (typeof c === "object" && !Array.isArray(c) && Object.keys(c as Json).length === 0) continue;
      out[key] = c;
    }
    return out as T;
  }
  return value;
}

/** Picks the most important via stops (lowest display priority) in route order. */
function viaNames(stops: StopRef[], count: number): string[] {
  if (count <= 0) return [];
  const withPriority = stops.map((s, i) => ({ s, i, p: s.priority ?? i + 1 }));
  return withPriority
    .sort((a, b) => a.p - b.p)
    .slice(0, count)
    .sort((a, b) => a.i - b.i)
    .map(({ s }) => (s.cancelled ? `${s.name} (Halt entfällt)` : s.name));
}

function platformInfo(platform?: string, planned?: string): Json {
  if (!platform && !planned) return {};
  if (platform && planned && platform !== planned) return { platform, platformChange: `statt Gleis ${planned}` };
  return { platform: platform ?? planned };
}

function timing(event: { time: string; plannedTime: string; realtime: boolean; delayMinutes?: number }, ref: Date): Json {
  return {
    time: formatTimeRelative(event.time, ref),
    planned: event.time !== event.plannedTime ? formatTimeRelative(event.plannedTime, ref) : undefined,
    delay: event.realtime ? (event.delayMinutes ?? 0) : undefined,
    realtime: event.realtime ? undefined : "keine Echtzeitdaten",
  };
}

export function formatBoardEntry(
  entry: BoardEntry,
  ref: Date,
  opts: { showStation?: boolean; viaCount?: number } = {},
): Json {
  const cancelledStops = entry.stops.filter((s) => s.cancelled).map((s) => s.name);
  return compact({
    ...timing(entry, ref),
    train: entry.train.name,
    line: entry.train.line && !entry.train.name.replace(/\s/g, "").includes(entry.train.line.replace(/\s/g, "")) ? entry.train.line : undefined,
    operator: entry.train.operator,
    ...(entry.kind === "departure"
      ? { direction: entry.direction ?? entry.destination?.name }
      : { from: entry.origin?.name }),
    via: viaNames(entry.stops.filter((s) => !s.cancelled), opts.viaCount ?? 3),
    ...platformInfo(entry.platform, entry.plannedPlatform),
    station: opts.showStation ? entry.stop.name : undefined,
    cancelled: entry.cancelled ? "fällt aus" : undefined,
    additional: entry.additional ? "Zusatzhalt" : undefined,
    replacement: entry.train.replacementBy ? `Ersatzverkehr (${entry.train.replacementBy})` : undefined,
    endsEarly:
      entry.plannedDestination && entry.destination
        ? `endet in ${entry.destination.name} statt ${entry.plannedDestination.name}`
        : undefined,
    cancelledStops,
    messages: entry.messages,
  });
}

function formatEvent(event: LegEvent | undefined, ref: Date): Json | undefined {
  if (!event) return undefined;
  return compact({
    ...timing(event, ref),
    ...platformInfo(event.platform, event.plannedPlatform),
    cancelled: event.cancelled ? "fällt aus" : undefined,
  });
}

function formatWalk(leg: JourneyLeg, ref: Date): Json {
  const minutes = leg.arrival ? minutesBetween(leg.departure.time, leg.arrival.time) : undefined;
  const meters = leg.walk?.distanceMeters;
  return compact({
    walk: `${leg.train.name}${minutes !== undefined ? ` ${formatDuration(minutes)}` : ""}${meters ? ` (ca. ${meters} m)` : ""}`,
    from: leg.departure.stop.name,
    to: leg.to.name,
    departure: formatTimeRelative(leg.departure.time, ref),
  });
}

function formatLeg(leg: JourneyLeg, ref: Date): Json {
  if (leg.walk) return formatWalk(leg, ref);
  return compact({
    train: leg.train.name,
    operator: leg.train.operator,
    direction: leg.direction,
    from: leg.departure.stop.name,
    departure: formatEvent(leg.departure, ref),
    to: leg.to.name,
    arrival: formatEvent(leg.arrival, ref) ?? "Ankunftszeit nicht ermittelt",
    warnings: leg.warnings,
    messages: leg.messages,
  });
}

export function formatJourney(journey: Journey, ref: Date): Json {
  const first = journey.legs[0];
  const last = journey.legs[journey.legs.length - 1];
  return compact({
    departure: first ? formatTimeRelative(first.departure.time, ref) : undefined,
    arrival: journey.arrivalTime ? formatTimeRelative(journey.arrivalTime, ref) : "unbekannt",
    duration: journey.durationMinutes !== undefined ? formatDuration(journey.durationMinutes) : undefined,
    transfers: journey.transfers,
    transferTime: journey.transferMinutes.length > 0 ? journey.transferMinutes.map((m) => `${m} min`) : undefined,
    from: first?.departure.stop.name,
    to: last?.to.name,
    status: journey.cancelled ? "fällt aus / nicht fahrbar" : undefined,
    regionalOnly: journey.regionalOnly ? "nur Nahverkehr (z. B. Deutschlandticket)" : undefined,
    legs: journey.legs.map((leg) => formatLeg(leg, ref)),
  });
}

const KIND_LABELS = { address: "Adresse", place: "Ort" } as const;

export function formatStation(station: Station | StationWithDistance, opts: { showProvider?: boolean } = {}): Json {
  return compact({
    name: station.name,
    id: station.id,
    type: station.kind ? KIND_LABELS[station.kind] : undefined,
    provider: opts.showProvider ? station.providerId : undefined,
    // Ids that are a prefix of the main id (e.g. a station key of a platform) add nothing.
    otherIds: station.stopIds.length > 1 ? station.stopIds.filter((id) => !station.id.startsWith(id)) : undefined,
    distanceKm: "distanceKm" in station ? roundKm(station.distanceKm) : undefined,
    category: station.category,
    latitude: station.coordinates?.latitude,
    longitude: station.coordinates?.longitude,
    ...station.extra,
  });
}
