/**
 * Mapping between the DB OpenBoards API (RIS family) and the domain model.
 * Schema: OpenAPI_Schemas/db/OpenBoards-1.0.3.json
 */
import { minutesBetween, toApiTime } from "../../core/time";
import type { BoardEntry, BoardQuery, StopRef, TransportType } from "../../core/types";
import { TRANSPORT_TYPES } from "../../core/types";
import type { components } from "./generated/openboards";

type Schemas = components["schemas"];
export type OpenBoardsRequest = Schemas["OpenDepartureBoardRequest"];
export type DepartureBoardResponse = Schemas["DepartureBoardResponse"];
export type ArrivalBoardResponse = Schemas["ArrivalBoardResponse"];
type Departure = Schemas["Departure"];
type Arrival = Schemas["Arrival"];
type MessagesMultiLanguage = Schemas["MessagesMultiLanguage"];

/** The API allows at most 50 entries per transport type and request. */
export const MAX_ENTRIES_PER_TRANSPORT_TYPE = 50;
/** The API allows at most 15 stop places per request. */
export const MAX_STOP_PLACES = 15;
/** The API allows a time window of at most 8 hours. */
export const MAX_WINDOW_MINUTES = 8 * 60;

export function buildBoardRequest(
  query: BoardQuery,
  stopIds: string[],
  from: Date,
  until: Date,
  maxViaStops: number,
  language: string,
): OpenBoardsRequest {
  return {
    stopPlaceOrStation: {
      evaNumbers: stopIds,
      boardConfigurations: query.includeWalkableStops ? ["DIRECT", "WALK"] : ["DIRECT"],
    },
    timeWindow: { timeStart: toApiTime(from), timeEnd: toApiTime(until) },
    maxEntriesPerTransportType: MAX_ENTRIES_PER_TRANSPORT_TYPE,
    maxViaStops,
    languages: [language],
    sortBy: "TIME",
    ...(query.transportTypes && query.transportTypes.length > 0
      ? { transportTypes: query.transportTypes }
      : {}),
  };
}

interface Lookup {
  stopNames: Map<string, string>;
  operators: Map<string, string>;
  messages: Map<number, string>;
}

function pick<T extends { language: string }>(items: T[] | undefined, language: string): T | undefined {
  return items?.find((i) => i.language === language) ?? items?.[0];
}

export function buildLookup(
  response: DepartureBoardResponse | ArrivalBoardResponse,
  language: string,
): Lookup {
  const stopNames = new Map<string, string>();
  for (const sp of response.stopPlaces ?? []) {
    const name = pick(sp.localizedNames, language);
    stopNames.set(sp.evaNumber, name?.name ?? sp.evaNumber);
  }
  const operators = new Map<string, string>();
  for (const a of response.administrations ?? []) operators.set(a.administrationId, a.operatorName);
  return { stopNames, operators, messages: buildMessages(response.messages, language) };
}

/**
 * Collects human readable texts for disruptions, notes, delay reasons and
 * quality deviations. Journey attributes (e.g. "Bordrestaurant") are skipped.
 */
function buildMessages(messages: MessagesMultiLanguage | undefined, language: string): Map<number, string> {
  const map = new Map<number, string>();
  if (!messages) return map;
  for (const d of messages.disruptions ?? []) {
    const text = pick(d.descriptions, language);
    if (text) map.set(d.messageID, text.textShort ?? text.text);
  }
  for (const n of messages.notes ?? []) {
    const text = pick(n.descriptions, language);
    if (text) map.set(n.messageID, text.textShort ?? text.text);
  }
  for (const c of messages.risCauseCodes ?? []) {
    const text = pick(c.descriptions, language);
    if (text) map.set(c.messageID, text.text);
  }
  for (const q of messages.risQualityDeviations ?? []) {
    const text = pick(q.descriptions, language);
    if (text) map.set(q.messageID, text.text);
  }
  return map;
}

function toTransportType(value: string | undefined): TransportType {
  return TRANSPORT_TYPES.includes(value as TransportType) ? (value as TransportType) : "UNKNOWN";
}

function stopRef(
  ref: { evaNumber: string; cancelled?: boolean; additional?: boolean; displayPriority?: number },
  lookup: Lookup,
): StopRef {
  return {
    id: ref.evaNumber,
    name: lookup.stopNames.get(ref.evaNumber) ?? ref.evaNumber,
    ...(ref.cancelled ? { cancelled: true } : {}),
    ...(ref.additional ? { additional: true } : {}),
    ...(ref.displayPriority !== undefined ? { priority: ref.displayPriority } : {}),
  };
}

export function mapBoardEntry(
  kind: "departure" | "arrival",
  entry: Departure | Arrival,
  lookup: Lookup,
): BoardEntry {
  const transport = entry.transport;
  const journey = entry.journeyInfo;
  const realtime = entry.timeType !== "SCHEDULE";
  const plannedDestination = stopRef(journey.destination, lookup);
  const differingDestination = journey.differingDestination
    ? stopRef(journey.differingDestination, lookup)
    : undefined;
  const destination = differingDestination ?? plannedDestination;
  const number = transport.journeyNumber !== undefined ? String(transport.journeyNumber) : undefined;
  const replaced = [...new Set((entry.replacementFor ?? []).map((t) => `${t.journeyDescription} (${t.journeyNumber})`))];

  const messages = [
    ...new Set(
      (entry.messages ?? [])
        .map((id) => lookup.messages.get(id))
        .filter((m): m is string => typeof m === "string" && m.length > 0),
    ),
  ];

  return {
    kind,
    journeyId: entry.journeyId,
    stop: stopRef({ evaNumber: entry.evaNumber }, lookup),
    plannedTime: entry.timeSchedule,
    time: entry.time,
    realtime,
    ...(realtime ? { delayMinutes: minutesBetween(entry.timeSchedule, entry.time) } : {}),
    ...(entry.platform?.name ? { platform: entry.platform.name } : {}),
    ...(entry.platformSchedule?.name ? { plannedPlatform: entry.platformSchedule.name } : {}),
    cancelled: Boolean(entry.cancelled) || Boolean(journey.journeyCancelled),
    additional: Boolean(entry.additional),
    train: {
      name: transport.journeyDescription || `${transport.category} ${transport.line?.name ?? number ?? ""}`.trim(),
      category: transport.category,
      ...(number ? { number } : {}),
      ...(transport.line?.name ? { line: transport.line.name } : {}),
      type: toTransportType(transport.type),
      ...(transport.label ? { label: transport.label } : {}),
      ...(lookup.operators.get(transport.administrationId)
        ? { operator: lookup.operators.get(transport.administrationId) }
        : {}),
      ...(transport.replacementTransport
        ? { replacementBy: toTransportType(transport.replacementTransport.realType) }
        : {}),
    },
    direction: transport.direction?.texts?.[0] ?? destination.name,
    origin: stopRef(journey.origin, lookup),
    destination,
    ...(differingDestination ? { plannedDestination } : {}),
    stops: (transport.via ?? []).map((v) => stopRef(v, lookup)),
    messages,
    ...(journey.journeyCancelled ? { journeyCancelled: true } : {}),
    ...(journey.type === "REPLACEMENT" || replaced.length > 0 ? { replacementFor: replaced } : {}),
  };
}

export function mapBoardMessages(
  response: DepartureBoardResponse | ArrivalBoardResponse,
  lookup: Lookup,
): string[] {
  return (response.disruptionCommunications ?? [])
    .map((id) => lookup.messages.get(id))
    .filter((m): m is string => typeof m === "string");
}
