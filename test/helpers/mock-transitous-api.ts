/**
 * In-memory mock of the Transitous (MOTIS 2) API driven by a small timetable
 * and a few fixed itineraries. Every request's query parameters and every
 * response are validated against the saved OpenAPI spec
 * (OpenAPI_Schemas/transitous); violations are collected in `violations`, so
 * tests can assert that the provider only sends and receives spec-conformant data.
 */
import { Validator } from "@cfworker/json-schema";
import motisDoc from "../../OpenAPI_Schemas/transitous/MOTIS-2.11.4.json";
import { queryTokens, tokenize } from "../../src/core/text";
import { at } from "./mock-db-api";

export const TRANSITOUS_BASE_URL = "https://mock-transitous.test/api/";

type Mode = string;

export interface MockStop {
  id: string;
  name: string;
  lat: number;
  lon: number;
  modes: Mode[];
  area: string;
  importance?: number;
  parentId?: string;
}

export interface MockCall {
  stop: string;
  arr?: string;
  dep?: string;
  track?: string;
  cancelled?: boolean;
  /** No real-time data for this call (even if the trip has some). */
  noRealtime?: boolean;
}

export interface MockTrip {
  id: string;
  mode: Mode;
  displayName: string;
  routeShortName: string;
  tripShortName?: string;
  /** GTFS route_type. */
  routeType?: number;
  headsign: string;
  agency: string;
  delay?: number;
  realtime?: boolean;
  cancelled?: boolean;
  alert?: { header: string; description?: string };
  calls: MockCall[];
}

export type MockPart = { trip: string; from: string; to: string } | { walk: number; meters: number; from: string; to: string };

export interface MockPlace {
  type: "ADDRESS" | "PLACE";
  id: string;
  name: string;
  lat: number;
  lon: number;
  area: string;
  street?: string;
  houseNumber?: string;
  zip?: string;
}

const id = (n: string) => `de-DELFI_de:${n}`;

export const T = {
  wuppertalHbf: id("05124:11104"),
  doeppersberg: id("05124:11105"),
  sonnborn: id("05124:11300"),
  vohwinkel: id("05124:11200"),
  hochdahl: id("05158:20200"),
  mettmannJubi: id("05158:20101"),
  mettmannStadtwald: id("05158:20120"),
  gerresheim: id("05111:18100"),
  duesseldorfHbf: id("05111:18235"),
  duesseldorfHbfTrack: id("05111:18235:3:4"),
  /** The same station in a second (railway) dataset. */
  duesseldorfHbfRail: "at-Railway-Current-Reference-Data-2026_de:05111:18235:93:16",
  koelnHbf: id("05315:11201"),
  wuppertalHbfBay1: id("05124:11104:2:1"),
  wuppertalHbfBay2: id("05124:11104:2:2"),
};

export const STOPS: MockStop[] = [
  { id: T.wuppertalHbf, name: "Wuppertal Hbf", lat: 51.254362, lon: 7.149546, modes: ["HIGHSPEED_RAIL", "REGIONAL_RAIL", "SUBURBAN"], area: "Wuppertal", importance: 0.8 },
  { id: T.doeppersberg, name: "Wuppertal Döppersberg", lat: 51.25381, lon: 7.14862, modes: ["BUS"], area: "Wuppertal", importance: 0.5 },
  { id: T.sonnborn, name: "Wuppertal Sonnborner Str.", lat: 51.2421, lon: 7.1044, modes: ["BUS"], area: "Wuppertal", importance: 0.2 },
  { id: T.vohwinkel, name: "Wuppertal-Vohwinkel", lat: 51.2306, lon: 7.0745, modes: ["SUBURBAN", "BUS"], area: "Wuppertal", importance: 0.4 },
  { id: T.hochdahl, name: "Erkrath-Hochdahl", lat: 51.2183, lon: 6.9512, modes: ["SUBURBAN"], area: "Erkrath", importance: 0.3 },
  { id: T.mettmannJubi, name: "Mettmann Jubiläumsplatz", lat: 51.2508, lon: 6.9762, modes: ["BUS"], area: "Mettmann", importance: 0.3 },
  { id: T.mettmannStadtwald, name: "Mettmann Stadtwald", lat: 51.2522, lon: 6.969, modes: ["SUBURBAN"], area: "Mettmann", importance: 0.3 },
  { id: T.gerresheim, name: "Düsseldorf-Gerresheim", lat: 51.2373, lon: 6.8562, modes: ["SUBURBAN", "TRAM"], area: "Düsseldorf", importance: 0.4 },
  { id: T.duesseldorfHbf, name: "Düsseldorf Hbf", lat: 51.21996, lon: 6.794316, modes: ["HIGHSPEED_RAIL", "REGIONAL_RAIL", "SUBURBAN", "TRAM", "SUBWAY", "BUS"], area: "Düsseldorf", importance: 1 },
  { id: T.duesseldorfHbfTrack, name: "Düsseldorf Hbf", lat: 51.21985, lon: 6.79425, modes: ["SUBURBAN"], area: "Düsseldorf", parentId: T.duesseldorfHbf },
  { id: T.koelnHbf, name: "Köln Hbf", lat: 50.943029, lon: 6.958729, modes: ["HIGHSPEED_RAIL", "REGIONAL_RAIL", "SUBURBAN"], area: "Köln", importance: 1 },
  // Bus bays of Wuppertal Hbf without parentId, as /map/stops returns them.
  { id: T.wuppertalHbfBay1, name: "Wuppertal Hbf", lat: 51.25486, lon: 7.15104, modes: ["BUS"], area: "Wuppertal", importance: 0.01 },
  { id: T.wuppertalHbfBay2, name: "Wuppertal Hbf", lat: 51.255, lon: 7.15097, modes: ["BUS"], area: "Wuppertal", importance: 0.01 },
];

/** Düsseldorf Hbf of a second dataset – only used by tests that add it. */
export const DUESSELDORF_HBF_RAIL: MockStop = {
  id: T.duesseldorfHbfRail,
  name: "Düsseldorf Hauptbahnhof",
  lat: 51.219597,
  lon: 6.7948656,
  modes: ["HIGHSPEED_RAIL", "REGIONAL_RAIL"],
  area: "Düsseldorf",
  importance: 1,
};

export const PLACES: MockPlace[] = [
  { type: "PLACE", id: "osm:relation:62478", name: "Wuppertal", lat: 51.2562, lon: 7.1508, area: "Wuppertal" },
  { type: "PLACE", id: "osm:relation:62539", name: "Düsseldorf", lat: 51.2254, lon: 6.7763, area: "Düsseldorf" },
  // The station building as an OSM object: a duplicate of the stop for the geocoder.
  { type: "PLACE", id: "osm:way:38968212", name: "Wuppertal Hauptbahnhof", lat: 51.2545, lon: 7.1497, area: "Wuppertal" },
  {
    type: "ADDRESS",
    id: "osm:node:4711",
    name: "Königsallee",
    street: "Königsallee",
    houseNumber: "1",
    zip: "40212",
    lat: 51.2255,
    lon: 6.7799,
    area: "Düsseldorf",
  },
  // Addresses may come without an id.
  { type: "ADDRESS", id: "", name: "Döppersberg", street: "Döppersberg", zip: "42103", lat: 51.2537, lon: 7.1491, area: "Wuppertal" },
];

export const TRIPS: MockTrip[] = [
  {
    id: "s8-30837",
    mode: "SUBURBAN",
    displayName: "S8",
    routeShortName: "S8",
    tripShortName: "30837",
    headsign: "Düsseldorf Hbf",
    agency: "DB Regio AG NRW",
    delay: 3,
    calls: [
      { stop: T.wuppertalHbf, dep: "16:38", track: "1" },
      { stop: T.vohwinkel, arr: "16:45", dep: "16:46", track: "2" },
      { stop: T.hochdahl, arr: "16:55", dep: "16:56", track: "1" },
      { stop: T.gerresheim, arr: "17:02", dep: "17:03", track: "2" },
      { stop: T.duesseldorfHbf, arr: "17:12", track: "11" },
    ],
  },
  {
    id: "s8-30839",
    mode: "SUBURBAN",
    displayName: "S8",
    routeShortName: "S8",
    tripShortName: "30839",
    headsign: "Düsseldorf Hbf",
    agency: "DB Regio AG NRW",
    delay: 0,
    calls: [
      { stop: T.wuppertalHbf, dep: "17:08", track: "1" },
      { stop: T.vohwinkel, arr: "17:15", dep: "17:16", track: "2" },
      { stop: T.hochdahl, arr: "17:25", dep: "17:26", track: "1" },
      { stop: T.gerresheim, arr: "17:32", dep: "17:33", track: "2" },
      { stop: T.duesseldorfHbf, arr: "17:42", track: "11" },
    ],
  },
  {
    id: "ice-945",
    mode: "HIGHSPEED_RAIL",
    displayName: "ICE 945",
    routeShortName: "ICE",
    tripShortName: "945",
    headsign: "Düsseldorf Hbf",
    agency: "DB Fernverkehr AG",
    delay: 4,
    alert: { header: "Verzögerungen im Betriebsablauf" },
    calls: [
      { stop: T.wuppertalHbf, dep: "16:58", track: "3" },
      { stop: T.duesseldorfHbf, arr: "17:20", track: "16" },
    ],
  },
  {
    id: "ce64-1",
    mode: "BUS",
    displayName: "CE64",
    routeShortName: "CE64",
    headsign: "Mettmann Jubiläumsplatz",
    agency: "WSW mobil GmbH",
    delay: 2,
    calls: [
      { stop: T.doeppersberg, dep: "16:35", track: "3" },
      { stop: T.sonnborn, arr: "16:42", dep: "16:42" },
      { stop: T.mettmannJubi, arr: "17:00" },
    ],
  },
  {
    id: "640-1",
    mode: "BUS",
    displayName: "640",
    routeShortName: "640",
    headsign: "Wuppertal-Vohwinkel",
    agency: "WSW mobil GmbH",
    realtime: false,
    calls: [
      { stop: T.doeppersberg, dep: "16:41", track: "5" },
      { stop: T.sonnborn, arr: "16:49", dep: "16:49" },
      { stop: T.vohwinkel, arr: "16:58" },
    ],
  },
  {
    id: "ce64-2",
    mode: "BUS",
    displayName: "CE64",
    routeShortName: "CE64",
    headsign: "Mettmann Jubiläumsplatz",
    agency: "WSW mobil GmbH",
    cancelled: true,
    alert: { header: "Fahrt fällt aus", description: "Wegen Personalmangels entfällt diese Fahrt." },
    calls: [
      { stop: T.doeppersberg, dep: "16:55", track: "3" },
      { stop: T.sonnborn, arr: "17:02", dep: "17:02" },
      { stop: T.mettmannJubi, arr: "17:20" },
    ],
  },
  {
    id: "s28-1",
    mode: "SUBURBAN",
    displayName: "S28",
    routeShortName: "S28",
    tripShortName: "32811",
    headsign: "Düsseldorf-Gerresheim",
    agency: "Regiobahn GmbH",
    delay: 0,
    calls: [
      { stop: T.mettmannStadtwald, dep: "17:08", track: "1" },
      { stop: T.gerresheim, arr: "17:18", track: "3" },
    ],
  },
  {
    id: "703-1",
    mode: "TRAM",
    displayName: "703",
    routeShortName: "703",
    headsign: "Düsseldorf Hbf",
    agency: "Rheinbahn AG",
    delay: 1,
    calls: [
      { stop: T.gerresheim, dep: "17:25" },
      { stop: T.duesseldorfHbf, arr: "17:41" },
    ],
  },
];

/** Itineraries the mock "router" knows (realistic, but fixed). */
export const ITINERARIES: MockPart[][] = [
  // Bus + S-Bahn + tram with two transfers and walks.
  [
    { walk: 3, meters: 180, from: T.wuppertalHbf, to: T.doeppersberg },
    { trip: "ce64-1", from: T.doeppersberg, to: T.mettmannJubi },
    { walk: 4, meters: 320, from: T.mettmannJubi, to: T.mettmannStadtwald },
    { trip: "s28-1", from: T.mettmannStadtwald, to: T.gerresheim },
    { trip: "703-1", from: T.gerresheim, to: T.duesseldorfHbf },
  ],
  [{ trip: "s8-30837", from: T.wuppertalHbf, to: T.duesseldorfHbf }],
  [{ trip: "ice-945", from: T.wuppertalHbf, to: T.duesseldorfHbf }],
  [{ trip: "s8-30839", from: T.wuppertalHbf, to: T.duesseldorfHbf }],
];

// ---------------------------------------------------------------------------
// Spec validation
// ---------------------------------------------------------------------------

type Doc = Record<string, unknown> & { paths: Record<string, { get?: { parameters?: SpecParameter[] } }> };
interface SpecParameter {
  name: string;
  in: string;
  required?: boolean;
  explode?: boolean;
  schema: Record<string, unknown>;
}

const doc = motisDoc as unknown as Doc;
const validators = new Map<string, Validator>();

function escapePointer(segment: string): string {
  return segment.replace(/~/g, "~0").replace(/\//g, "~1");
}

/**
 * Validates against a schema of the spec. `schema` is for schemas the validator
 * cannot address by pointer (it does not index `parameters` arrays): they are
 * attached under an extra key, so their own $refs still resolve.
 */
function validate(pointer: string, value: unknown, schema?: Record<string, unknown>): string[] {
  let validator = validators.get(pointer);
  if (!validator) {
    const root = schema ? { ...doc, "x-schema": schema, $ref: "#/x-schema" } : { ...doc, $ref: pointer };
    validator = new Validator(root as never, "2020-12", false);
    validators.set(pointer, validator);
  }
  const result = validator.validate(value);
  if (result.valid) return [];
  return result.errors
    .filter((e) => !e.error.startsWith("A subschema"))
    .slice(0, 5)
    .map((e) => `${e.instanceLocation}: ${e.error}`);
}

function resolveSchema(schema: Record<string, unknown>): Record<string, unknown> {
  const ref = schema.$ref;
  if (typeof ref !== "string") return schema;
  let node: unknown = doc;
  for (const part of ref.replace(/^#\//, "").split("/")) node = (node as Record<string, unknown>)[part];
  return node as Record<string, unknown>;
}

function coerce(raw: string, schema: Record<string, unknown>): unknown {
  const type = resolveSchema(schema).type;
  if (type === "integer") return /^-?\d+$/.test(raw) ? Number(raw) : raw;
  if (type === "number") return raw !== "" && !Number.isNaN(Number(raw)) ? Number(raw) : raw;
  if (type === "boolean") return raw === "true" ? true : raw === "false" ? false : raw;
  return raw;
}

/** Checks query parameters against the operation's parameter list in the spec. */
function validateQuery(path: string, params: URLSearchParams): string[] {
  const operation = doc.paths[path]?.get;
  if (!operation) return [`unknown endpoint GET ${path}`];
  const specParams = operation.parameters ?? [];
  const problems: string[] = [];
  for (const p of specParams) {
    if (p.in === "query" && p.required && !params.has(p.name)) problems.push(`${path}: missing required parameter ${p.name}`);
  }
  for (const key of new Set(params.keys())) {
    const index = specParams.findIndex((p) => p.name === key && p.in === "query");
    const param = specParams[index];
    if (!param) {
      problems.push(`${path}: unknown parameter ${key}`);
      continue;
    }
    const schema = resolveSchema(param.schema);
    let value: unknown;
    if (schema.type === "array") {
      const values = param.explode === false ? (params.get(key) ?? "").split(",") : params.getAll(key);
      value = values.map((v) => coerce(v, schema.items as Record<string, unknown>));
    } else {
      if (params.getAll(key).length > 1) problems.push(`${path}: parameter ${key} given more than once`);
      value = coerce(params.get(key) ?? "", param.schema);
    }
    const pointer = `#/paths/${escapePointer(path)}/get/parameters/${index}/schema`;
    for (const e of validate(pointer, value, param.schema)) problems.push(`${path}?${key}=${params.get(key)}: ${e}`);
  }
  return problems;
}

function validateResponse(path: string, status: number, body: unknown): string[] {
  const pointer =
    status === 200
      ? `#/paths/${escapePointer(path)}/get/responses/200/content/application~1json/schema`
      : "#/components/schemas/Error";
  return validate(pointer, body).map((e) => `response of ${path} (${status}): ${e}`);
}

// ---------------------------------------------------------------------------
// Mock
// ---------------------------------------------------------------------------

export type MockEndpoint = "plan" | "stoptimes" | "geocode" | "stops" | "stop";

export interface MockTransitousOptions {
  stops?: MockStop[];
  trips?: MockTrip[];
  itineraries?: MockPart[][];
  /** Make an endpoint fail with an HTTP status or a timeout. */
  fail?: Partial<Record<MockEndpoint, number | "timeout">>;
}

export interface RecordedTransitousRequest {
  endpoint: string;
  url: string;
  params: URLSearchParams;
  headers: Headers;
}

const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
const MINUTE = 60_000;

export function createMockTransitousApi(options: MockTransitousOptions = {}) {
  const stops = options.stops ?? STOPS;
  const trips = options.trips ?? TRIPS;
  const itineraries = options.itineraries ?? ITINERARIES;
  const requests: RecordedTransitousRequest[] = [];
  const violations: string[] = [];
  const byId = new Map(stops.map((s) => [s.id, s]));
  const stop = (stopId: string) => {
    const s = byId.get(stopId);
    if (!s) throw new Error(`mock: unknown stop ${stopId}`);
    return s;
  };

  function basePlace(s: MockStop): Record<string, unknown> {
    return {
      name: s.name,
      stopId: s.id,
      ...(s.parentId ? { parentId: s.parentId } : {}),
      lat: s.lat,
      lon: s.lon,
      tz: "Europe/Berlin",
      vertexType: "TRANSIT",
      ...(s.importance !== undefined ? { importance: s.importance } : {}),
    };
  }

  /** Realtime/planned times of a call. */
  function times(trip: MockTrip, call: MockCall) {
    const realtime = (trip.realtime ?? true) && !call.noRealtime;
    const delay = realtime ? (trip.delay ?? 0) * MINUTE : 0;
    const arrPlanned = call.arr ? at(call.arr).getTime() : undefined;
    const depPlanned = call.dep ? at(call.dep).getTime() : undefined;
    return {
      realtime,
      arrPlanned,
      depPlanned,
      arr: arrPlanned !== undefined ? arrPlanned + delay : undefined,
      dep: depPlanned !== undefined ? depPlanned + delay : undefined,
    };
  }

  function callPlace(trip: MockTrip, call: MockCall, with_: { arrival?: boolean; departure?: boolean } = { arrival: true, departure: true }) {
    const t = times(trip, call);
    const reason = t.realtime ? "PREDICTED" : "NO_RT_DATA";
    return {
      ...basePlace(stop(call.stop)),
      ...(with_.arrival && t.arr !== undefined
        ? { arrival: iso(t.arr), scheduledArrival: iso(t.arrPlanned as number), arrivalTimestampReason: reason }
        : {}),
      ...(with_.departure && t.dep !== undefined
        ? { departure: iso(t.dep), scheduledDeparture: iso(t.depPlanned as number), departureTimestampReason: reason }
        : {}),
      ...(call.track ? { track: call.track, scheduledTrack: call.track } : {}),
      ...(call.cancelled || trip.cancelled ? { cancelled: true } : {}),
    };
  }

  function alerts(trip: MockTrip) {
    return trip.alert ? [{ headerText: trip.alert.header, descriptionText: trip.alert.description ?? "" }] : undefined;
  }

  function vehicle(trip: MockTrip) {
    return {
      mode: trip.mode,
      headsign: trip.headsign,
      agencyId: trip.agency.replace(/\W/g, "").toLowerCase(),
      agencyName: trip.agency,
      agencyUrl: "https://example.org",
      routeId: `route-${trip.routeShortName}`,
      tripId: `20261211_${trip.id}`,
      ...(trip.routeType !== undefined ? { routeType: trip.routeType } : {}),
      routeShortName: trip.routeShortName,
      routeLongName: "",
      tripShortName: trip.tripShortName ?? "",
      displayName: trip.displayName,
      source: "mock.gtfs:1",
    };
  }

  // -- /plan ----------------------------------------------------------------

  const MODE_GROUPS: Record<string, string[]> = {
    TRANSIT: ["TRAM", "FERRY", "AIRPLANE", "BUS", "COACH", "HIGHSPEED_RAIL", "LONG_DISTANCE", "NIGHT_RAIL", "REGIONAL_RAIL", "SUBURBAN", "SUBWAY", "ODM", "FUNICULAR", "AERIAL_LIFT", "OTHER"],
    RAIL: ["HIGHSPEED_RAIL", "LONG_DISTANCE", "NIGHT_RAIL", "REGIONAL_RAIL", "SUBURBAN", "SUBWAY"],
  };

  function transitLeg(part: { trip: string; from: string; to: string }) {
    const trip = trips.find((t) => t.id === part.trip);
    if (!trip) throw new Error(`mock: unknown trip ${part.trip}`);
    const fromIndex = trip.calls.findIndex((c) => c.stop === part.from);
    const toIndex = trip.calls.findIndex((c, i) => i > fromIndex && c.stop === part.to);
    const fromCall = trip.calls[fromIndex] as MockCall;
    const toCall = trip.calls[toIndex] as MockCall;
    const from = times(trip, fromCall);
    const to = times(trip, toCall);
    const first = trip.calls[0] as MockCall;
    const last = trip.calls[trip.calls.length - 1] as MockCall;
    return {
      ...vehicle(trip),
      from: callPlace(trip, fromCall, { departure: true }),
      to: callPlace(trip, toCall, { arrival: true }),
      duration: ((to.arr as number) - (from.dep as number)) / 1000,
      startTime: iso(from.dep as number),
      endTime: iso(to.arr as number),
      scheduledStartTime: iso(from.depPlanned as number),
      scheduledEndTime: iso(to.arrPlanned as number),
      realTime: from.realtime,
      scheduled: true,
      tripFrom: basePlace(stop(first.stop)),
      tripTo: basePlace(stop(last.stop)),
      intermediateStops: trip.calls.slice(fromIndex + 1, toIndex).map((c) => callPlace(trip, c)),
      legGeometry: { points: "", precision: 6, length: 0 },
      ...(alerts(trip) ? { alerts: alerts(trip) } : {}),
      ...(trip.cancelled ? { cancelled: true } : {}),
    };
  }

  function walkLeg(part: { walk: number; meters: number; from: string; to: string }, start: number) {
    const end = start + part.walk * MINUTE;
    return {
      mode: "WALK",
      from: { ...basePlace(stop(part.from)), departure: iso(start), scheduledDeparture: iso(start) },
      to: { ...basePlace(stop(part.to)), arrival: iso(end), scheduledArrival: iso(end) },
      duration: part.walk * 60,
      startTime: iso(start),
      endTime: iso(end),
      scheduledStartTime: iso(start),
      scheduledEndTime: iso(end),
      realTime: false,
      scheduled: true,
      distance: part.meters,
      legGeometry: { points: "", precision: 6, length: 0 },
    };
  }

  function buildItinerary(parts: MockPart[], index: number) {
    const legs: Array<Record<string, unknown>> = [];
    parts.forEach((part, i) => {
      if ("trip" in part) {
        legs.push(transitLeg(part));
        return;
      }
      const previous = legs[i - 1];
      if (previous) {
        legs.push(walkLeg(part, Date.parse(previous.endTime as string)));
      } else {
        // Leading walk: arrive just in time for the first vehicle.
        const next = transitLeg(parts[i + 1] as { trip: string; from: string; to: string });
        legs.push(walkLeg(part, Date.parse(next.startTime) - part.walk * MINUTE));
      }
    });
    const start = Date.parse(legs[0]?.startTime as string);
    const end = Date.parse(legs[legs.length - 1]?.endTime as string);
    const transit = legs.filter((l) => l.mode !== "WALK");
    return {
      duration: (end - start) / 1000,
      startTime: iso(start),
      endTime: iso(end),
      transfers: Math.max(0, transit.length - 1),
      id: `mock-itinerary-${index}`,
      legs,
    };
  }

  /** A place parameter is a stop id or "lat,lon" (matched to the nearest stop). */
  function placeOf(value: string): MockStop | undefined {
    if (byId.has(value)) return byId.get(value);
    const coords = /^(-?[\d.]+),(-?[\d.]+)/.exec(value);
    if (!coords) return undefined;
    const [lat, lon] = [Number(coords[1]), Number(coords[2])];
    return [...stops].sort((a, b) => Math.hypot(a.lat - lat, a.lon - lon) - Math.hypot(b.lat - lat, b.lon - lon))[0];
  }

  function handlePlan(params: URLSearchParams) {
    const from = placeOf(params.get("fromPlace") ?? "");
    const to = placeOf(params.get("toPlace") ?? "");
    if (!from || !to) return { status: 404, body: { error: "unknown stop" } };
    const time = params.has("time") ? Date.parse(params.get("time") as string) : Date.now();
    const window = Number(params.get("searchWindow") ?? 900) * 1000;
    const wanted = Number(params.get("numItineraries") ?? 5);
    const maxTransfers = params.has("maxTransfers") ? Number(params.get("maxTransfers")) : Infinity;
    const modes = (params.get("transitModes") ?? "TRANSIT").split(",").flatMap((m) => MODE_GROUPS[m] ?? [m]);

    const routeOf = (parts: MockPart[]) => [parts[0]?.from, parts[parts.length - 1]?.to];
    const candidates = itineraries
      .map((parts, i) => ({ parts, i }))
      .filter(({ parts }) => {
        const [a, b] = routeOf(parts);
        return a === from.id && b === to.id;
      })
      .filter(({ parts }) =>
        parts.every((p) => !("trip" in p) || modes.includes(trips.find((t) => t.id === p.trip)?.mode ?? "")),
      )
      .map(({ parts, i }) => buildItinerary(parts, i))
      .filter((it) => it.transfers <= maxTransfers && Date.parse(it.startTime) >= time)
      .sort((a, b) => Date.parse(a.startTime) - Date.parse(b.startTime));
    // Within the window, plus later ones until `numItineraries` are reached (as MOTIS does).
    const result = candidates.filter((it, i) => Date.parse(it.startTime) <= time + window || i < wanted);
    return {
      status: 200,
      body: {
        requestParameters: {},
        debugOutput: {},
        from: basePlace(from),
        to: basePlace(to),
        direct: [],
        itineraries: result,
        previousPageCursor: "prev",
        nextPageCursor: "next",
      },
    };
  }

  // -- /stoptimes -------------------------------------------------------------

  function handleStoptimes(params: URLSearchParams) {
    const stopId = params.get("stopId") ?? "";
    const center = params.get("center")?.split(",").map(Number);
    const radius = Number(params.get("radius") ?? 0);
    const inRadius = (s: MockStop) =>
      center !== undefined && Math.hypot((s.lat - (center[0] ?? 0)) * 111_320, (s.lon - (center[1] ?? 0)) * 69_700) <= radius;
    const requested: MockStop | undefined =
      byId.get(stopId) ?? (center && radius > 0 ? { id: "", name: "center", lat: center[0] ?? 0, lon: center[1] ?? 0, modes: [], area: "" } : undefined);
    if (!requested) return { status: 404, body: { error: "stop not found" } };
    const arriveBy = params.get("arriveBy") === "true";
    const time = params.has("time") ? Date.parse(params.get("time") as string) : Date.now();
    const window = Number(params.get("window") ?? 0) * 1000;
    const n = Number(params.get("n") ?? 0);
    const modes = params.has("mode") ? (params.get("mode") as string).split(",").flatMap((m) => MODE_GROUPS[m] ?? [m]) : undefined;
    const fetchStops = params.get("fetchStops") === "true";
    const ids = new Set(
      stops.filter((s) => (stopId && (s.id === stopId || s.parentId === stopId)) || (!byId.has(stopId) && inRadius(s))).map((s) => s.id),
    );

    const events: Array<{ time: number; body: Record<string, unknown> }> = [];
    for (const trip of trips) {
      if (modes && !modes.includes(trip.mode)) continue;
      trip.calls.forEach((call, i) => {
        if (!ids.has(call.stop)) return;
        const t = times(trip, call);
        const eventTime = arriveBy ? t.arr : t.dep;
        if (eventTime === undefined || eventTime < time) return;
        const first = trip.calls[0] as MockCall;
        const last = trip.calls[trip.calls.length - 1] as MockCall;
        const cancelled = Boolean(trip.cancelled || call.cancelled);
        events.push({
          time: eventTime,
          body: {
            ...vehicle(trip),
            place: { ...callPlace(trip, call), ...(trip.alert ? { alerts: alerts(trip) } : {}) },
            realTime: t.realtime,
            tripFrom: basePlace(stop(first.stop)),
            tripTo: basePlace(stop(last.stop)),
            directionId: "0",
            pickupDropoffType: cancelled ? "NOT_ALLOWED" : "NORMAL",
            cancelled,
            tripCancelled: Boolean(trip.cancelled),
            bikesAllowed: false,
            wheelchairAccessible: "ACCESSIBLE",
            reservation: "NONE",
            ...(fetchStops
              ? arriveBy
                ? { previousStops: trip.calls.slice(0, i).map((c) => callPlace(trip, c)) }
                : { nextStops: trip.calls.slice(i + 1).map((c) => callPlace(trip, c)) }
              : {}),
          },
        });
      });
    }
    events.sort((a, b) => a.time - b.time);
    const kept = events.filter((e, i) => e.time <= time + window || i < n);
    return {
      status: 200,
      body: {
        stopTimes: kept.map((e) => e.body),
        place: requested.id ? basePlace(requested) : { name: requested.name, lat: requested.lat, lon: requested.lon },
        previousPageCursor: "prev",
        nextPageCursor: "next",
      },
    };
  }

  // -- /geocode, /map/stops, /stop ---------------------------------------------

  function handleGeocode(params: URLSearchParams) {
    const text = params.get("text") ?? "";
    const tokens = queryTokens(text);
    const types = params.get("type")?.split(",");
    const limit = Number(params.get("numResults") ?? 10);
    const candidates = [
      ...stops.filter((s) => !s.parentId).map((s) => ({ kind: "STOP" as const, s })),
      ...PLACES.map((p) => ({ kind: p.type, p })),
    ];
    const matches = candidates
      .map((c) => {
        const name = "s" in c ? c.s.name : `${c.p.name} ${c.p.houseNumber ?? ""}`;
        const area = "s" in c ? c.s.area : c.p.area;
        const words = tokenize(`${area} ${name}`);
        const matched = tokens.filter((t) => words.some((w) => w.startsWith(t)));
        return { c, score: matched.length / Math.max(1, tokens.length) };
      })
      .filter((m) => m.score === 1 && (!types || types.includes(m.c.kind)))
      .slice(0, limit)
      .map(({ c, score }) => {
        const common = { tokens: [[0, text.length]], score: score * 10, country: "DE", tz: "Europe/Berlin" };
        if ("s" in c) {
          return {
            ...common,
            type: "STOP",
            id: c.s.id,
            name: c.s.name,
            lat: c.s.lat,
            lon: c.s.lon,
            areas: [{ name: c.s.area, adminLevel: 8, matched: true, default: true }],
            modes: c.s.modes,
            importance: c.s.importance ?? 0.1,
          };
        }
        return {
          ...common,
          type: c.p.type,
          id: c.p.id,
          name: c.p.name,
          lat: c.p.lat,
          lon: c.p.lon,
          areas: [{ name: c.p.area, adminLevel: 8, matched: true, default: true }],
          ...(c.p.street ? { street: c.p.street, houseNumber: c.p.houseNumber, zip: c.p.zip } : {}),
        };
      });
    return { status: 200, body: matches };
  }

  function handleMapStops(params: URLSearchParams) {
    const [minLat, minLon] = (params.get("min") ?? "").split(",").map(Number) as [number, number];
    const [maxLat, maxLon] = (params.get("max") ?? "").split(",").map(Number) as [number, number];
    const inside = stops.filter((s) => s.lat >= minLat && s.lat <= maxLat && s.lon >= minLon && s.lon <= maxLon);
    return { status: 200, body: inside.map((s) => ({ ...basePlace(s), modes: s.modes })) };
  }

  function handleStop(params: URLSearchParams) {
    const s = byId.get(params.get("stopId") ?? "");
    if (!s) return { status: 404, body: { error: "stop not found" } };
    return { status: 200, body: { place: { ...basePlace(s), modes: s.modes }, routes: [] } };
  }

  const ENDPOINTS: Record<string, { name: MockEndpoint; handle: (p: URLSearchParams) => { status: number; body: unknown } }> = {
    "/api/v6/plan": { name: "plan", handle: handlePlan },
    "/api/v6/stoptimes": { name: "stoptimes", handle: handleStoptimes },
    "/api/v1/geocode": { name: "geocode", handle: handleGeocode },
    "/api/v6/map/stops": { name: "stops", handle: handleMapStops },
    "/api/v6/stop": { name: "stop", handle: handleStop },
  };

  const fetchMock = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.origin !== new URL(TRANSITOUS_BASE_URL).origin) throw new Error(`Unexpected request to ${request.url}`);
    const endpoint = ENDPOINTS[url.pathname];
    requests.push({ endpoint: endpoint?.name ?? url.pathname, url: request.url, params: url.searchParams, headers: request.headers });

    const userAgent = request.headers.get("User-Agent") ?? "";
    if (!/^public-transit-mcp\/\d+\.\d+\.\d+ \(.+\)$/.test(userAgent)) {
      violations.push(`User-Agent without app name, version and contact: "${userAgent}"`);
    }
    violations.push(...validateQuery(url.pathname, url.searchParams));
    if (!endpoint) return Response.json({ error: "not found" }, { status: 404 });

    const failure = options.fail?.[endpoint.name];
    if (failure === "timeout") throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
    const result = typeof failure === "number" ? { status: failure, body: { error: "internal error" } } : endpoint.handle(url.searchParams);
    // Validate what goes over the wire (undefined properties disappear).
    const body: unknown = JSON.parse(JSON.stringify(result.body));
    violations.push(...validateResponse(url.pathname, result.status, body));
    return Response.json(body, { status: result.status });
  };

  return { fetch: fetchMock, requests, violations };
}
