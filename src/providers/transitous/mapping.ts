/**
 * Mapping between the MOTIS 2 API (as run by Transitous) and the domain model.
 * Schema: OpenAPI_Schemas/transitous/MOTIS-2.11.4.json
 */
import { distanceKm } from "../../core/geo";
import type { Journey, JourneyLeg, LegEvent } from "../../core/journeys";
import { tokenize } from "../../core/text";
import { minutesBetween } from "../../core/time";
import { isRegionalTransport, type BoardEntry, type Station, type StopRef, type TrainInfo, type TransportType } from "../../core/types";
import type { components, operations } from "./generated/motis";

type Schemas = components["schemas"];
export type Mode = Schemas["Mode"];
export type Place = Schemas["Place"];
export type Leg = Schemas["Leg"];
export type Itinerary = Schemas["Itinerary"];
export type StopTime = Schemas["StopTime"];
export type Match = Schemas["Match"];
export type Alert = Schemas["Alert"];
type Json<T extends { responses: { 200: { content: { "application/json": unknown } } } }> =
  T["responses"][200]["content"]["application/json"];
export type PlanResponse = Json<operations["plan"]>;
export type StoptimesResponse = Json<operations["stoptimes"]>;
export type StopInfoResponse = Json<operations["stopInfo"]>;
export type GeocodeResponse = Json<operations["geocode"]>;
export type MapStopsResponse = Json<operations["stops"]>;

// ---------------------------------------------------------------------------
// Transport modes
// ---------------------------------------------------------------------------

const MODE_TYPES: Partial<Record<Mode, TransportType>> = {
  HIGHSPEED_RAIL: "HIGH_SPEED_TRAIN",
  LONG_DISTANCE: "INTERCITY_TRAIN",
  NIGHT_RAIL: "INTERCITY_TRAIN",
  REGIONAL_FAST_RAIL: "INTER_REGIONAL_TRAIN",
  REGIONAL_RAIL: "REGIONAL_TRAIN",
  RAIL: "REGIONAL_TRAIN",
  SUBURBAN: "CITY_TRAIN",
  METRO: "CITY_TRAIN",
  SUBWAY: "SUBWAY",
  TRAM: "TRAM",
  BUS: "BUS",
  COACH: "COACH",
  FERRY: "FERRY",
  AIRPLANE: "FLIGHT",
  FUNICULAR: "CABLE_CAR",
  AERIAL_LIFT: "CABLE_CAR",
  AREAL_LIFT: "CABLE_CAR",
  CABLE_CAR: "CABLE_CAR",
  ODM: "SHUTTLE",
  FLEX: "SHUTTLE",
};

/** Modes sent as `transitModes`/`mode` filter for a transport type (empty = cannot be filtered upstream). */
const TYPE_MODES: Record<TransportType, Mode[]> = {
  HIGH_SPEED_TRAIN: ["HIGHSPEED_RAIL"],
  INTERCITY_TRAIN: ["LONG_DISTANCE", "NIGHT_RAIL"],
  INTER_REGIONAL_TRAIN: ["REGIONAL_RAIL"],
  REGIONAL_TRAIN: ["REGIONAL_RAIL"],
  CITY_TRAIN: ["SUBURBAN"],
  SUBWAY: ["SUBWAY"],
  TRAM: ["TRAM"],
  BUS: ["BUS"],
  COACH: ["COACH"],
  FERRY: ["FERRY"],
  // On-demand services (ODM) are a research project with its own backend: never request them explicitly.
  SHUTTLE: [],
  CABLE_CAR: ["FUNICULAR", "AERIAL_LIFT"],
  FLIGHT: ["AIRPLANE"],
  CHARTER_TRAIN: [],
  UNKNOWN: ["OTHER"],
};

/** Street modes: legs with these modes are walking/cycling legs, not transit. */
const STREET_MODE_LABELS: Partial<Record<Mode, string>> = {
  WALK: "Fußweg",
  BIKE: "Fahrrad",
  RENTAL: "Leihfahrzeug",
  CAR: "Auto",
  HGV: "Auto",
  CAR_PARKING: "Auto",
  CAR_DROPOFF: "Auto",
  DEBUG_BUS_ROUTE: "Fußweg",
  DEBUG_RAILWAY_ROUTE: "Fußweg",
  DEBUG_FERRY_ROUTE: "Fußweg",
};

const TYPE_LABELS: Record<TransportType, string> = {
  HIGH_SPEED_TRAIN: "Hochgeschwindigkeitszug",
  INTERCITY_TRAIN: "Fernzug",
  INTER_REGIONAL_TRAIN: "Regionalzug",
  REGIONAL_TRAIN: "Regionalzug",
  CITY_TRAIN: "S-Bahn",
  SUBWAY: "U-Bahn",
  TRAM: "Straßenbahn",
  BUS: "Bus",
  COACH: "Fernbus",
  FERRY: "Fähre",
  SHUTTLE: "Rufbus",
  CABLE_CAR: "Seilbahn",
  FLIGHT: "Flug",
  CHARTER_TRAIN: "Sonderzug",
  UNKNOWN: "Verkehrsmittel",
};

const RAIL_TYPES = new Set<TransportType>([
  "HIGH_SPEED_TRAIN",
  "INTERCITY_TRAIN",
  "INTER_REGIONAL_TRAIN",
  "REGIONAL_TRAIN",
  "CITY_TRAIN",
]);

/** Train categories by name prefix – GTFS route types are often coarser than DB categories. */
const RAIL_PREFIX_TYPES: Record<string, TransportType> = {
  ICE: "HIGH_SPEED_TRAIN",
  TGV: "HIGH_SPEED_TRAIN",
  RJX: "HIGH_SPEED_TRAIN",
  IC: "INTERCITY_TRAIN",
  EC: "INTERCITY_TRAIN",
  ECE: "INTERCITY_TRAIN",
  EN: "INTERCITY_TRAIN",
  NJ: "INTERCITY_TRAIN",
  RJ: "INTERCITY_TRAIN",
  FLX: "INTERCITY_TRAIN",
  IRE: "INTER_REGIONAL_TRAIN",
  RE: "REGIONAL_TRAIN",
  RB: "REGIONAL_TRAIN",
  MEX: "REGIONAL_TRAIN",
  R: "REGIONAL_TRAIN",
  S: "CITY_TRAIN",
};

export function isStreetMode(mode: Mode): boolean {
  return mode in STREET_MODE_LABELS;
}

export function toTransportType(mode: Mode, name = ""): TransportType {
  const type = MODE_TYPES[mode] ?? "UNKNOWN";
  if (!RAIL_TYPES.has(type)) return type;
  const prefix = /^([A-Za-z]+)/.exec(name.trim())?.[1]?.toUpperCase();
  return (prefix && RAIL_PREFIX_TYPES[prefix]) || type;
}

/** MOTIS modes for a transport type filter; undefined = no upstream filter. */
export function toModes(types: TransportType[] | undefined): Mode[] | undefined {
  if (!types || types.length === 0) return undefined;
  const modes = [...new Set(types.flatMap((t) => TYPE_MODES[t]))];
  return modes.length > 0 ? modes : undefined;
}

/** German labels of the modes served at a stop, e.g. "Bus, Straßenbahn". */
export function modeLabels(modes: Mode[] | undefined): string | undefined {
  if (!modes || modes.length === 0) return undefined;
  const types = modes.filter((m) => !isStreetMode(m)).map((m) => toTransportType(m));
  const labels = [...new Set(types.filter((t) => t !== "UNKNOWN").map((t) => TYPE_LABELS[t]))];
  return labels.length > 0 ? labels.join(", ") : undefined;
}

// ---------------------------------------------------------------------------
// Vehicles, stops, alerts
// ---------------------------------------------------------------------------

interface VehicleSource {
  mode: Mode;
  /** GTFS route_type, e.g. 12/405 = monorail. */
  routeType?: number;
  displayName?: string;
  routeShortName?: string;
  tripShortName?: string;
  agencyName?: string;
  category?: { shortName: string };
}

const SPACED = /^([A-Za-z]+)\s*(\d[\w/-]*)$/;

/** Human readable vehicle name in the style of DB boards: "S 8", "RE 4", "Bus 640", "Tram 709". */
function vehicleName(raw: string, type: TransportType): string {
  const label = TYPE_LABELS[type];
  if (!raw) return label;
  const spaced = raw.replace(SPACED, "$1 $2");
  switch (type) {
    case "BUS":
      return /^bus\b/i.test(raw) ? raw : `Bus ${raw}`;
    case "COACH":
      return /^(flx|flix|fernbus)/i.test(raw) ? raw : `Fernbus ${raw}`;
    case "TRAM":
      return /^(tram|str)\b/i.test(raw) ? raw : `Tram ${raw}`;
    case "SUBWAY":
      return /^\d/.test(raw) ? `U ${raw}` : spaced;
    case "FERRY":
      return /^f(ä|ae)hre\b/i.test(raw) ? raw : `Fähre ${raw}`;
    case "CABLE_CAR":
      return raw.toLowerCase().includes("bahn") ? raw : `${label} ${raw}`;
    default:
      return spaced;
  }
}

/** A rail line name such as "S8" or "RE 7" – on a bus it means rail replacement service [SEV]. */
const RAIL_LINE = /^(S|RE|RB|IRE|MEX|ICE|IC|EC)\s?\d/i;
/** GTFS route types of monorails (basic and extended); MOTIS reports them as mode OTHER. */
const MONORAIL_ROUTE_TYPES = new Set([12, 405]);

export function trainInfo(source: VehicleSource): TrainInfo {
  // displayName is e.g. "S 6", "RE7 (17435)" (line plus trip number) or "640".
  const display = source.displayName?.trim() ?? "";
  const withNumber = /^(.*\S)\s*\((\d+)\)$/.exec(display);
  const raw = (withNumber?.[1] || display || source.routeShortName || source.tripShortName || "").trim();
  const trip = withNumber?.[2] ?? source.tripShortName?.trim();
  const replacement = (source.mode === "BUS" || source.mode === "COACH") && RAIL_LINE.test(raw);
  // Suspension railways (Wuppertal, Dortmund, Düsseldorf airport) are local transport like trams.
  const monorail = source.mode === "OTHER" && source.routeType !== undefined && MONORAIL_ROUTE_TYPES.has(source.routeType);
  const type = replacement
    ? toTransportType("REGIONAL_RAIL", raw)
    : monorail
      ? "TRAM"
      : toTransportType(source.mode, raw || source.category?.shortName);
  const name = monorail ? (/bahn/i.test(raw) ? raw : `Schwebebahn ${raw}`.trim()) : vehicleName(raw, type);
  return {
    name,
    category: source.category?.shortName || /^([A-Za-zÄÖÜäöü]+)/.exec(name)?.[1] || TYPE_LABELS[type],
    ...(trip && /^\d+$/.test(trip) ? { number: String(Number(trip)) } : {}),
    ...(source.routeShortName ? { line: source.routeShortName } : {}),
    type,
    ...(source.agencyName ? { operator: source.agencyName } : {}),
    ...(replacement ? { replacementBy: "BUS" as const } : {}),
  };
}

/** IFOPT station code of a stop id, e.g. "de-DELFI_de:05111:18235:94:17" → "de:05111:18235". */
const IFOPT = /^([^_]*_)?([a-z]{2}:\d+:\d+)/;

function ifoptStation(id: string | undefined): string | undefined {
  return id ? IFOPT.exec(id)?.[2] : undefined;
}

/**
 * The station a stop id belongs to: platforms, bays and stop groups ("…_G")
 * of one station share it, e.g. "de-DELFI_de:05111:18235".
 */
export function stationKey(id: string): string {
  const match = IFOPT.exec(id);
  return match ? `${match[1] ?? ""}${match[2]}` : id;
}

/** Stop identity: the station, so platforms of one station compare equal. */
export function placeId(place: Place): string {
  const id = place.parentId || place.stopId;
  return id ? stationKey(id) : `${place.lat},${place.lon}`;
}

/** Station-level key of a stop name (umlauts, "Hauptbahnhof" = "Hbf"). */
export function nameKey(name: string): string {
  return tokenize(name).join(" ");
}

/**
 * True if two places are the same station: same IFOPT code (also across
 * datasets, e.g. DELFI and a railway dataset) or same name a few steps apart.
 */
export function sameStation(a: Place, b: Place): boolean {
  const ia = ifoptStation(a.parentId || a.stopId);
  const ib = ifoptStation(b.parentId || b.stopId);
  if (ia && ia === ib) return true;
  return nameKey(a.name) === nameKey(b.name) && distanceKm({ latitude: a.lat, longitude: a.lon }, { latitude: b.lat, longitude: b.lon }) < 0.4;
}

export function stopRef(place: Place): StopRef {
  return { id: placeId(place), name: place.name, ...(place.cancelled ? { cancelled: true } : {}) };
}

const MAX_ALERT_LENGTH = 300;

/** Short texts of alerts (header plus description if it adds information), deduplicated. */
export function alertTexts(...lists: Array<Alert[] | undefined>): string[] {
  const texts = new Set<string>();
  for (const alert of lists.flatMap((l) => l ?? [])) {
    const header = alert.headerText?.trim() ?? "";
    let description = alert.descriptionText?.trim() ?? "";
    if (description.length > MAX_ALERT_LENGTH) description = `${description.slice(0, MAX_ALERT_LENGTH - 1)}…`;
    let text: string;
    if (!header) text = description;
    else if (!description || header.includes(description)) text = header;
    else if (description.startsWith(header)) text = description;
    else text = `${header}: ${description}`;
    if (text) texts.add(text);
  }
  return [...texts];
}

function hasRealtime(reason: Place["departureTimestampReason"], fallback: boolean): boolean {
  if (!reason) return fallback;
  return reason !== "NO_RT_DATA" && reason !== "INCONSISTENT_RT";
}

// ---------------------------------------------------------------------------
// Stop times (boards)
// ---------------------------------------------------------------------------

export function mapStopTime(kind: "departure" | "arrival", stopTime: StopTime): BoardEntry {
  const place = stopTime.place;
  const departure = kind === "departure";
  const time = (departure ? place.departure : place.arrival) ?? place.departure ?? place.arrival ?? "";
  const plannedTime =
    (departure ? place.scheduledDeparture : place.scheduledArrival) ??
    place.scheduledDeparture ??
    place.scheduledArrival ??
    time;
  const realtime = hasRealtime(departure ? place.departureTimestampReason : place.arrivalTimestampReason, stopTime.realTime);
  const destination = stopRef(stopTime.tripTo);
  const origin = stopRef(stopTime.tripFrom);
  // Intermediate stops only: the trip's first/last stop are `origin`/`destination`.
  const stops = ((departure ? stopTime.nextStops : stopTime.previousStops) ?? []).map(stopRef);
  if (departure && stops.at(-1)?.id === destination.id) stops.pop();
  if (!departure && stops[0]?.id === origin.id) stops.shift();
  return {
    kind,
    journeyId: stopTime.tripId,
    stop: { id: placeId(place), name: place.name },
    plannedTime,
    time,
    realtime,
    ...(realtime ? { delayMinutes: minutesBetween(plannedTime, time) } : {}),
    ...(place.track ? { platform: place.track } : {}),
    ...(place.scheduledTrack ? { plannedPlatform: place.scheduledTrack } : {}),
    cancelled: stopTime.cancelled || stopTime.tripCancelled,
    additional: false,
    train: trainInfo(stopTime),
    direction: stopTime.headsign || destination.name,
    origin,
    destination,
    stops,
    messages: alertTexts(place.alerts),
    ...(stopTime.tripCancelled ? { journeyCancelled: true } : {}),
  };
}

// ---------------------------------------------------------------------------
// Itineraries (journeys)
// ---------------------------------------------------------------------------

function legEvent(place: Place, time: string, plannedTime: string, realtime: boolean, cancelled: boolean): LegEvent {
  return {
    stop: stopRef(place),
    plannedTime,
    time,
    realtime,
    ...(realtime ? { delayMinutes: minutesBetween(plannedTime, time) } : {}),
    ...(place.track ? { platform: place.track } : {}),
    ...(place.scheduledTrack ? { plannedPlatform: place.scheduledTrack } : {}),
    cancelled,
  };
}

const MAX_LISTED_STOPS = 5;

function mapLeg(leg: Leg, index: number): JourneyLeg {
  const streetLabel = STREET_MODE_LABELS[leg.mode];
  if (streetLabel) {
    // A walk within one station is a change of platform.
    const label = leg.mode === "WALK" && sameStation(leg.from, leg.to) ? "Umstieg" : streetLabel;
    return {
      journeyId: `walk:${index}`,
      train: { name: label, category: label, type: "UNKNOWN" },
      walk: leg.distance !== undefined ? { distanceMeters: Math.round(leg.distance) } : {},
      departure: legEvent(leg.from, leg.startTime, leg.scheduledStartTime, false, false),
      to: stopRef(leg.to),
      arrival: legEvent(leg.to, leg.endTime, leg.scheduledEndTime, false, false),
      messages: [],
      warnings: [],
    };
  }

  const warnings: string[] = [];
  if (leg.cancelled) warnings.push("Fahrt fällt aus");
  if (leg.to.cancelled) warnings.push(`Halt ${leg.to.name} entfällt`);
  const skipped = [...new Set((leg.intermediateStops ?? []).filter((s) => s.cancelled).map((s) => s.name))];
  if (skipped.length > 0) {
    const more = skipped.length - MAX_LISTED_STOPS;
    warnings.push(
      `Entfallende Zwischenhalte: ${skipped.slice(0, MAX_LISTED_STOPS).join(", ")}${more > 0 ? ` und ${more} weitere` : ""}`,
    );
  }
  if (leg.scheduled === false) warnings.push("Zusätzliche Fahrt (nicht im Regelfahrplan)");
  if (leg.reservation === "COMPULSORY") warnings.push("Reservierung erforderlich");
  const train = trainInfo(leg);
  if (train.replacementBy) warnings.push(`Schienenersatzverkehr mit Bus (${train.name})`);

  const departure = legEvent(
    leg.from,
    leg.startTime,
    leg.scheduledStartTime,
    hasRealtime(leg.from.departureTimestampReason, leg.realTime),
    Boolean(leg.cancelled || leg.from.cancelled),
  );
  const arrival = legEvent(
    leg.to,
    leg.endTime,
    leg.scheduledEndTime,
    hasRealtime(leg.to.arrivalTimestampReason, leg.realTime),
    Boolean(leg.cancelled || leg.to.cancelled),
  );
  // Real-time data for the departure only: a large delay probably carries over to the arrival.
  if (departure.realtime && (departure.delayMinutes ?? 0) >= 5 && !arrival.realtime) {
    warnings.push(
      `Echtzeit nur für die Abfahrt (+${departure.delayMinutes} min) – Ankunft und Anschlüsse können sich verschieben`,
    );
  } else if (leg.from.departureTimestampReason === "INCONSISTENT_RT" || leg.to.arrivalTimestampReason === "INCONSISTENT_RT") {
    warnings.push("Echtzeitdaten widersprüchlich – Zeiten unsicher");
  }

  return {
    journeyId: leg.tripId ?? `leg:${index}`,
    train,
    ...(leg.headsign ? { direction: leg.headsign } : {}),
    departure,
    to: stopRef(leg.to),
    arrival,
    messages: alertTexts(leg.alerts, leg.from.alerts, leg.to.alerts),
    warnings,
  };
}

/**
 * Drops a walk at the start or end that only leads to another stop of the
 * same station – e.g. when the geocoder picked the station of a second
 * dataset, which MOTIS connects with a footpath.
 */
function trimStationWalks(legs: Leg[]): Leg[] {
  let start = 0;
  let end = legs.length;
  const isStationWalk = (leg: Leg | undefined) => leg?.mode === "WALK" && sameStation(leg.from, leg.to);
  if (end - start > 1 && isStationWalk(legs[start])) start += 1;
  if (end - start > 1 && isStationWalk(legs[end - 1])) end -= 1;
  return legs.slice(start, end);
}

export function mapItinerary(itinerary: Itinerary): Journey {
  const kept = trimStationWalks(itinerary.legs);
  const legs = kept.map(mapLeg);
  const transit = legs.filter((l) => !l.walk);
  const transferMinutes: number[] = [];
  for (let i = 1; i < transit.length; i++) {
    const previous = transit[i - 1]?.arrival?.time;
    const next = transit[i]?.departure.time;
    if (previous && next) transferMinutes.push(minutesBetween(previous, next));
  }
  const departureTime = kept[0]?.startTime ?? itinerary.startTime;
  const arrivalTime = kept[kept.length - 1]?.endTime ?? itinerary.endTime;
  return {
    legs,
    transfers: itinerary.transfers,
    departureTime,
    arrivalTime,
    durationMinutes: minutesBetween(departureTime, arrivalTime),
    transferMinutes,
    cancelled: transit.some((l) => l.departure.cancelled || l.arrival?.cancelled || l.to.cancelled),
    regionalOnly: transit.length > 0 && transit.every((l) => isRegionalTransport(l.train.type)),
  };
}

// ---------------------------------------------------------------------------
// Geocoding
// ---------------------------------------------------------------------------

/** The area shown with a match by default (usually the town). */
export function defaultArea(match: Match): string | undefined {
  return (match.areas.find((a) => a.default) ?? match.areas.find((a) => a.adminLevel === 8))?.name;
}

export function matchToStation(match: Match, providerId: string): Station {
  const area = defaultArea(match);
  const isStop = match.type === "STOP";
  // Addresses may come without an id: their coordinates identify them.
  const id = match.id || `${match.lat},${match.lon}`;
  let name = match.name;
  if (match.type === "ADDRESS") {
    const street = [match.street ?? match.name, match.houseNumber].filter(Boolean).join(" ");
    const town = [match.zip, area].filter(Boolean).join(" ");
    name = [street, town].filter(Boolean).join(", ");
  } else if (!isStop && area && !name.includes(area)) {
    name = `${name}, ${area}`;
  }
  const modes = modeLabels(match.modes);
  return {
    id,
    name,
    // The station key lets stops of the same station (platforms, other datasets) match by id.
    stopIds: isStop ? unique([id, stationKey(id)]) : [id],
    coordinates: { latitude: match.lat, longitude: match.lon },
    providerId,
    ...(isStop ? {} : { kind: match.type === "ADDRESS" ? ("address" as const) : ("place" as const) }),
    extra: {
      ...(isStop && area && !name.toLowerCase().includes(area.toLowerCase()) ? { area } : {}),
      ...(match.country && match.country !== "DE" ? { country: match.country } : {}),
      ...(modes ? { modes } : {}),
    },
  };
}

export function placeToStation(place: Place, providerId: string): Station {
  const id = place.stopId || `${place.lat},${place.lon}`;
  const modes = modeLabels(place.modes);
  return {
    id,
    name: place.name,
    stopIds: unique([id, placeId(place)]),
    coordinates: { latitude: place.lat, longitude: place.lon },
    providerId,
    ...(modes ? { extra: { modes } } : {}),
  };
}

function unique<T>(items: T[]): T[] {
  return [...new Set(items)];
}
