/**
 * Mapping for the DB StaDa (Station Data) API and a cached station index used
 * for nearby search and offline name matching.
 * Schema: OpenAPI_Schemas/db/StaDa_-_Station_Data-2.11.1.json
 */
import { scoreStationName, queryTokens, tokenize } from "../../core/text";
import type { Station } from "../../core/types";
import type { components } from "./generated/stada-station-data";

type Schemas = components["schemas"];
export type StadaStation = Schemas["Station"];
export type StadaStationQuery = Schemas["StationQuery"];
type OpeningHours = Schemas["OpeningHours"];

export function stadaToStation(s: StadaStation): Station | undefined {
  const evas = (s.evaNumbers ?? []).filter((e) => typeof e.number === "number");
  const main = evas.find((e) => e.isMain) ?? evas[0];
  if (!main || !s.name) return undefined;
  const coords = main.geographicCoordinates?.coordinates;
  const ril = s.ril100Identifiers?.find((r) => r.isMain) ?? s.ril100Identifiers?.[0];
  const extra: Record<string, string | number> = {};
  if (s.number !== undefined) extra.stadaNumber = s.number;
  if (ril?.rilIdentifier) extra.ril100 = ril.rilIdentifier;
  return {
    id: String(main.number),
    name: s.name,
    stopIds: [...new Set([main, ...evas].map((e) => String(e.number)))],
    ...(coords && coords.length >= 2
      ? { coordinates: { longitude: coords[0] as number, latitude: coords[1] as number } }
      : {}),
    providerId: "db",
    ...(s.category !== undefined ? { category: s.category } : {}),
    extra,
  };
}

// ---------------------------------------------------------------------------
// Station details
// ---------------------------------------------------------------------------

const DAYS: Array<[string, string]> = [
  ["monday", "Mo"],
  ["tuesday", "Di"],
  ["wednesday", "Mi"],
  ["thursday", "Do"],
  ["friday", "Fr"],
  ["saturday", "Sa"],
  ["sunday", "So"],
  ["holiday", "Feiertag"],
];

function hours(h: OpeningHours | undefined): string | undefined {
  return h?.fromTime && h.toTime ? `${h.fromTime}–${h.toTime}` : undefined;
}

/** Formats a weekly schedule compactly, e.g. "Mo–Fr 06:00–22:00, Sa–So 08:00–20:00". */
export function formatWeeklySchedule(
  availability: Record<string, OpeningHours | undefined> | undefined,
  suffixes: string[] = [""],
): string | undefined {
  if (!availability) return undefined;
  const perDay = DAYS.map(([key, label]) => {
    const ranges = suffixes
      .map((suffix) => hours(availability[`${key}${suffix}`]))
      .filter((r): r is string => r !== undefined);
    return { label, value: ranges.join(", ") || "geschlossen" };
  });
  if (perDay.every((d) => d.value === "geschlossen")) return undefined;
  const groups: Array<{ from: string; to: string; value: string }> = [];
  for (const day of perDay) {
    const last = groups[groups.length - 1];
    if (last && last.value === day.value && day.label !== "Feiertag") last.to = day.label;
    else groups.push({ from: day.label, to: day.label, value: day.value });
  }
  return groups.map((g) => `${g.from === g.to ? g.from : `${g.from}–${g.to}`} ${g.value}`).join("; ");
}

const SERVICE_LABELS: Array<[keyof StadaStation, string]> = [
  ["hasParking", "Parkplatz"],
  ["hasBicycleParking", "Fahrradstellplätze"],
  ["hasLocalPublicTransport", "ÖPNV-Anschluss"],
  ["hasPublicFacilities", "Toiletten"],
  ["hasLockerSystem", "Schließfächer"],
  ["hasTaxiRank", "Taxistand"],
  ["hasTravelNecessities", "Reisebedarf"],
  ["hasTravelCenter", "Reisezentrum"],
  ["hasDBLounge", "DB Lounge"],
  ["hasWiFi", "WLAN"],
  ["hasRailwayMission", "Bahnhofsmission"],
  ["hasLostAndFound", "Fundservice"],
  ["hasCarRental", "Mietwagen/Carsharing"],
];

export function stadaFacts(s: StadaStation): Record<string, unknown> {
  const available: string[] = [];
  const notAvailable: string[] = [];
  for (const [key, label] of SERVICE_LABELS) {
    if (s[key] === true) available.push(label);
    else if (s[key] === false) notAvailable.push(label);
  }
  const address = s.mailingAddress
    ? [
        [s.mailingAddress.street, s.mailingAddress.houseNumber].filter(Boolean).join(" "),
        [s.mailingAddress.zipcode, s.mailingAddress.city].filter(Boolean).join(" "),
      ]
        .filter(Boolean)
        .join(", ")
    : undefined;
  const mobility = s.mobilityServiceStaff;
  const facts: Record<string, unknown> = {
    stadaNumber: s.number,
    evaNumbers: s.evaNumbers?.map((e) => e.number),
    ril100: s.ril100Identifiers?.map((r) => r.rilIdentifier),
    category: s.category,
    federalState: s.federalState,
    address,
    steplessAccess: s.hasSteplessAccess,
    mobilityService: s.hasMobilityService,
    mobilityServiceStaff: mobility
      ? {
          staffOnSite: mobility.staffOnSite,
          meetingPoint: mobility.meetingPoint,
          serviceOnBehalf: mobility.serviceOnBehalf,
          hours: formatWeeklySchedule(mobility.availability as Record<string, OpeningHours>, ["1", "2"]),
        }
      : undefined,
    services: { available, notAvailable },
    dbInformationHours: formatWeeklySchedule(s.DBinformation?.availability),
    localServiceStaffHours: formatWeeklySchedule(s.localServiceStaff?.availability),
    threeSCentre: s.szentrale
      ? { name: s.szentrale.name, phone: s.szentrale.publicPhoneNumber }
      : undefined,
    transportAuthority: s.aufgabentraeger?.name,
    wifi: s.wirelessLan ? { accessPoints: s.wirelessLan.amount } : undefined,
  };
  return Object.fromEntries(Object.entries(facts).filter(([, v]) => v !== undefined && v !== null));
}

// ---------------------------------------------------------------------------
// Station index (all stations with coordinates), cached in memory, the
// Cache API and – if bound – Workers KV.
// ---------------------------------------------------------------------------

/** [name, stopIds joined by ",", lat, lon, category, stadaNumber, ril100] */
type CompactStation = [string, string, number, number, number, number, string];

export interface IndexedStation {
  station: Station;
  tokens: string[];
}

export function encodeIndex(stations: Station[]): CompactStation[] {
  return stations
    .filter((s) => s.coordinates)
    .map((s) => [
      s.name,
      s.stopIds.join(","),
      Math.round((s.coordinates?.latitude ?? 0) * 1e5) / 1e5,
      Math.round((s.coordinates?.longitude ?? 0) * 1e5) / 1e5,
      s.category ?? 0,
      Number(s.extra?.stadaNumber ?? 0),
      String(s.extra?.ril100 ?? ""),
    ]);
}

export function decodeIndex(compact: CompactStation[]): IndexedStation[] {
  return compact.map(([name, ids, latitude, longitude, category, stadaNumber, ril100]) => {
    const stopIds = ids.split(",");
    const extra: Record<string, string | number> = {};
    if (stadaNumber) extra.stadaNumber = stadaNumber;
    if (ril100) extra.ril100 = ril100;
    return {
      station: {
        id: stopIds[0] ?? "",
        name,
        stopIds,
        coordinates: { latitude, longitude },
        providerId: "db",
        ...(category ? { category } : {}),
        extra,
      },
      tokens: tokenize(name),
    };
  });
}

/** Ranks stations for a query; only stations sharing at least one token prefix are kept. */
export function rankStations(stations: Station[], query: string, limit: number): Station[] {
  const tokens = queryTokens(query);
  return stations
    .map((station) => ({ station, tokens: tokenize(station.name) }))
    .filter((s) => sharesToken(s.tokens, tokens))
    .map((s) => ({ station: s.station, score: scoreStationName(s.station.name, query, s.station.category) }))
    .sort((a, b) => b.score - a.score || a.station.name.length - b.station.name.length)
    .slice(0, limit)
    .map((s) => s.station);
}

export function searchIndex(index: IndexedStation[], query: string, limit: number): Station[] {
  const tokens = queryTokens(query);
  const candidates = index.filter((s) => sharesToken(s.tokens, tokens)).map((s) => s.station);
  return rankStations(candidates, query, limit);
}

function sharesToken(nameTokens: string[], queryTokens: string[]): boolean {
  return queryTokens.some((q) => nameTokens.some((t) => t.startsWith(q) || (q.length >= 4 && t.includes(q))));
}
