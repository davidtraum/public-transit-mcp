/**
 * In-memory mock of the DB API Marketplace (OpenBoards, StaDa, FaSta) driven
 * by a small timetable. Every request and response is validated against the
 * OpenAPI schemas in OpenAPI_Schemas/db, so the provider is tested against
 * schema-conformant data.
 */
import { Validator } from "@cfworker/json-schema";
import fastaDoc from "../../OpenAPI_Schemas/db/FaSta_-_Station_Facilities_Status-2.1.423.json";
import openBoardsDoc from "../../OpenAPI_Schemas/db/OpenBoards-1.0.3.json";
import stadaDoc from "../../OpenAPI_Schemas/db/StaDa_-_Station_Data-2.11.1.json";
import { localToDate } from "../../src/core/time";

export const BASE_URL = "https://mock-db-api.test/apis";

export interface MockStation {
  eva: string;
  name: string;
  stada: number;
  lat: number;
  lon: number;
  category: number;
}

export interface MockStop {
  eva: string;
  arr?: string;
  dep?: string;
  platform?: string;
  cancelled?: boolean;
  /** Not part of the regular schedule [Zusatzhalt]. */
  additional?: boolean;
}

export interface MockTrain {
  id: string;
  category: string;
  number: number;
  line?: string;
  type: string;
  description: string;
  delay?: number;
  cancelled?: boolean;
  realtime?: boolean;
  note?: string;
  /** Replacement train [Ersatzzug] for this train number. */
  replacementFor?: number;
  stops: MockStop[];
}

/** Test day: Friday, 11 Dec 2026 (CET, UTC+1). */
export const DAY = { year: 2026, month: 12, day: 11 };

export function at(clock: string): Date {
  const [h, m] = clock.split(":").map(Number);
  return localToDate(DAY.year, DAY.month, DAY.day, h ?? 0, m ?? 0);
}

export const STATIONS: MockStation[] = [
  { eva: "8000085", name: "Düsseldorf Hbf", stada: 1401, lat: 51.21996, lon: 6.794316, category: 1 },
  { eva: "8000207", name: "Köln Hbf", stada: 3320, lat: 50.943029, lon: 6.958729, category: 1 },
  { eva: "8003368", name: "Köln Messe/Deutz", stada: 3318, lat: 50.940872, lon: 6.974881, category: 2 },
  { eva: "8000086", name: "Duisburg Hbf", stada: 1289, lat: 51.429785, lon: 6.775906, category: 2 },
  { eva: "8000098", name: "Essen Hbf", stada: 1690, lat: 51.451351, lon: 7.014795, category: 1 },
  { eva: "8000274", name: "Neuss Hbf", stada: 4472, lat: 51.204276, lon: 6.684019, category: 2 },
  { eva: "8001584", name: "Düsseldorf-Benrath", stada: 1406, lat: 51.162557, lon: 6.876437, category: 3 },
  { eva: "8006713", name: "Leverkusen Mitte", stada: 3615, lat: 51.030555, lon: 6.987411, category: 4 },
  { eva: "8001469", name: "Dormagen", stada: 1294, lat: 51.096174, lon: 6.840413, category: 4 },
  { eva: "8000266", name: "Wuppertal Hbf", stada: 6967, lat: 51.254362, lon: 7.149546, category: 2 },
  { eva: "8000087", name: "Solingen Hbf", stada: 5895, lat: 51.161493, lon: 7.004477, category: 3 },
  { eva: "8000105", name: "Frankfurt (Main) Hbf", stada: 1866, lat: 50.107145, lon: 8.663789, category: 1 },
];

export const TRAINS: MockTrain[] = [
  {
    id: "ice945",
    category: "ICE",
    number: 945,
    type: "HIGH_SPEED_TRAIN",
    description: "ICE 945",
    delay: 5,
    note: "Verzögerungen im Betriebsablauf",
    stops: [
      { eva: "8000098", dep: "16:20", platform: "2" },
      { eva: "8000086", arr: "16:30", dep: "16:31", platform: "5" },
      { eva: "8000085", arr: "16:40", dep: "16:42", platform: "16" },
      { eva: "8000207", arr: "17:05", dep: "17:10", platform: "6" },
      { eva: "8000105", arr: "18:10", platform: "7" },
    ],
  },
  {
    id: "re1-10123",
    category: "RE",
    number: 10123,
    line: "RE1",
    type: "REGIONAL_TRAIN",
    description: "RE 1",
    delay: 0,
    stops: [
      { eva: "8000086", dep: "16:30", platform: "4" },
      { eva: "8000085", arr: "16:44", dep: "16:46", platform: "9" },
      { eva: "8001584", arr: "16:55", dep: "16:56", platform: "2" },
      { eva: "8006713", arr: "17:08", dep: "17:09", platform: "1" },
      { eva: "8003368", arr: "17:15", dep: "17:16", platform: "11" },
      { eva: "8000207", arr: "17:19", platform: "8" },
    ],
  },
  {
    id: "s11-31111",
    category: "S",
    number: 31111,
    line: "S11",
    type: "CITY_TRAIN",
    description: "S 11",
    delay: 3,
    stops: [
      { eva: "8000085", dep: "16:50", platform: "11" },
      { eva: "8000274", arr: "17:05", dep: "17:06", platform: "4" },
      { eva: "8001469", arr: "17:20", dep: "17:21", platform: "1" },
      { eva: "8000207", arr: "17:45", platform: "11" },
    ],
  },
  {
    id: "re5-28521",
    category: "RE",
    number: 28521,
    line: "RE5",
    type: "REGIONAL_TRAIN",
    description: "RE 5",
    cancelled: true,
    note: "Reparatur am Zug",
    stops: [
      { eva: "8000085", dep: "16:58", platform: "10" },
      { eva: "8000207", arr: "17:22", platform: "9" },
    ],
  },
  {
    id: "re4-10423",
    category: "RE",
    number: 10423,
    line: "RE4",
    type: "REGIONAL_TRAIN",
    description: "RE 4",
    delay: 0,
    stops: [
      { eva: "8000085", dep: "16:52", platform: "13" },
      { eva: "8000266", arr: "17:20", platform: "3" },
    ],
  },
  {
    id: "rb48-11535",
    category: "RB",
    number: 11535,
    line: "RB48",
    type: "REGIONAL_TRAIN",
    description: "RB 48",
    delay: 0,
    stops: [
      { eva: "8000266", dep: "17:35", platform: "2" },
      { eva: "8000087", arr: "17:50", dep: "17:51", platform: "1" },
      { eva: "8000207", arr: "18:25", platform: "10" },
    ],
  },
  {
    id: "rb48-11533",
    category: "RB",
    number: 11533,
    line: "RB48",
    type: "REGIONAL_TRAIN",
    description: "RB 48",
    delay: 0,
    stops: [
      { eva: "8000266", dep: "17:22", platform: "2" },
      { eva: "8000087", arr: "17:37", dep: "17:38", platform: "1" },
      { eva: "8000207", arr: "18:12", platform: "10" },
    ],
  },
];

// ---------------------------------------------------------------------------

type Doc = Record<string, unknown>;
const validators = new Map<string, Validator>();

export function assertSchema(doc: Doc, name: string, value: unknown): void {
  const key = `${(doc.info as { title: string }).title}#${name}`;
  let validator = validators.get(key);
  if (!validator) {
    validator = new Validator({ ...doc, $ref: `#/components/schemas/${name}` } as never, "2019-09", false);
    validators.set(key, validator);
  }
  const result = validator.validate(value);
  if (!result.valid) {
    const errors = result.errors
      .filter((e) => !e.error.startsWith("A subschema"))
      .slice(0, 5)
      .map((e) => `${e.instanceLocation}: ${e.error}`);
    throw new Error(`${name} does not match the OpenAPI schema:\n${errors.join("\n")}`);
  }
}

export interface MockApiOptions {
  stations?: MockStation[];
  trains?: MockTrain[];
  /** Respond with this status for FaSta requests (e.g. 403 = not subscribed). */
  fastaStatus?: number;
  /** Override for maxEntriesPerTransportType handling (tests paging). */
  maxEntriesOverride?: number;
}

export interface RecordedRequest {
  method: string;
  url: string;
  path: string;
  headers: Headers;
  body?: Record<string, unknown>;
}

export function createMockDbApi(options: MockApiOptions = {}) {
  const stations = options.stations ?? STATIONS;
  const trains = options.trains ?? TRAINS;
  const requests: RecordedRequest[] = [];
  const byEva = new Map(stations.map((s) => [s.eva, s]));

  const json = (body: unknown, status = 200, contentType = "application/json") =>
    new Response(JSON.stringify(body), { status, headers: { "Content-Type": contentType } });

  function stadaStation(s: MockStation) {
    const station = {
      number: s.stada,
      name: s.name,
      category: s.category,
      federalState: "Nordrhein-Westfalen",
      mailingAddress: { street: "Bahnhofsplatz", houseNumber: "1", zipcode: "40210", city: s.name.split(" ")[0] },
      evaNumbers: [
        { number: Number(s.eva), isMain: true, geographicCoordinates: { type: "Point", coordinates: [s.lon, s.lat] } },
      ],
      ril100Identifiers: [{ rilIdentifier: `K${s.stada}`, isMain: true }],
      hasParking: true,
      hasWiFi: s.category <= 2,
      hasLockerSystem: false,
      hasSteplessAccess: "yes",
      hasMobilityService: "Ja, um Voranmeldung unter 030 65 21 28 88 (Ortstarif) wird gebeten",
      DBinformation: {
        availability: {
          monday: { fromTime: "06:00", toTime: "22:00" },
          tuesday: { fromTime: "06:00", toTime: "22:00" },
          wednesday: { fromTime: "06:00", toTime: "22:00" },
          thursday: { fromTime: "06:00", toTime: "22:00" },
          friday: { fromTime: "06:00", toTime: "22:00" },
          saturday: { fromTime: "08:00", toTime: "20:00" },
        },
      },
    };
    return station;
  }

  function stationQuery(list: MockStation[]) {
    const body = { offset: 0, limit: list.length, total: list.length, result: list.map(stadaStation) };
    assertSchema(stadaDoc as Doc, "StationQuery", body);
    return body;
  }

  function wildcard(pattern: string): RegExp {
    const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".");
    return new RegExp(`^${escaped}$`, "i");
  }

  function handleStada(path: string, params: URLSearchParams): Response {
    const byNumber = /^\/stations\/(\d+)$/.exec(path);
    if (byNumber) {
      const s = stations.find((x) => x.stada === Number(byNumber[1]));
      return s ? json(stationQuery([s])) : json({ errNo: 404, errMsg: "station not found" }, 404);
    }
    if (path === "/stations") {
      let list = stations;
      const search = params.get("searchstring");
      if (search) {
        const patterns = search.split(",").map(wildcard);
        list = list.filter((s) => patterns.some((p) => p.test(s.name)));
      }
      const eva = params.get("eva");
      if (eva) list = list.filter((s) => s.eva === eva);
      if (list.length === 0) return json({ errNo: 404, errMsg: "no results" }, 404);
      return json(stationQuery(list));
    }
    return json({ errNo: 404, errMsg: "unknown path" }, 404);
  }

  function handleFasta(path: string): Response {
    if (options.fastaStatus) return json({ httpCode: options.fastaStatus, moreInformation: "Not subscribed" }, options.fastaStatus);
    const match = /^\/stations\/(\d+)$/.exec(path);
    const s = match ? stations.find((x) => x.stada === Number(match[1])) : undefined;
    if (!s) return new Response(null, { status: 404 });
    const body = {
      stationnumber: s.stada,
      name: s.name,
      facilities: [
        { equipmentnumber: 10001, type: "ELEVATOR", state: "ACTIVE", stationnumber: s.stada, description: "zu Gleis 1/2" },
        {
          equipmentnumber: 10002,
          type: "ELEVATOR",
          state: "INACTIVE",
          stationnumber: s.stada,
          description: "zu Gleis 16",
          stateExplanation: "under maintenance",
          operationalResumeDate: "2026-12-20",
        },
        { equipmentnumber: 10003, type: "ESCALATOR", state: "ACTIVE", stationnumber: s.stada, description: "Haupthalle" },
      ],
    };
    assertSchema(fastaDoc as Doc, "station", body);
    return json(body);
  }

  function iso(date: Date): string {
    return date.toISOString().replace(/\.\d{3}Z$/, "Z");
  }

  function handleBoard(kind: "departures" | "arrivals", body: Record<string, unknown>): Response {
    assertSchema(openBoardsDoc as Doc, kind === "departures" ? "OpenDepartureBoardRequest" : "OpenArrivalBoardRequest", body);
    const sp = body.stopPlaceOrStation as { evaNumbers: string[] };
    const evas = new Set(sp.evaNumbers);
    const unknown = [...evas].filter((e) => !byEva.has(e));
    if (unknown.length === evas.size) {
      return json({ title: "Not found", detail: "stop place not found" }, 404, "application/problem+json");
    }
    const window = body.timeWindow as { timeStart?: string; timeEnd?: string };
    const start = window.timeStart ? Date.parse(window.timeStart) : Date.now();
    const end = window.timeEnd ? Date.parse(window.timeEnd) : start + 30 * 60_000;
    const types = body.transportTypes as string[] | undefined;
    const maxVia = (body.maxViaStops as number | undefined) ?? 3;
    const maxEntries = options.maxEntriesOverride ?? (body.maxEntriesPerTransportType as number | undefined) ?? 25;

    const stopPlaceIds = new Set<string>();
    const messages: Array<{ messageID: number; code: string; descriptions: Array<{ language: string; text: string }> }> = [];
    const entries: Array<Record<string, unknown> & { _time: number; _type: string }> = [];

    trains.forEach((train, trainIndex) => {
      if (types && !types.includes(train.type)) return;
      const first = train.stops[0] as MockStop;
      const last = train.stops[train.stops.length - 1] as MockStop;
      train.stops.forEach((stop, i) => {
        if (!evas.has(stop.eva)) return;
        const clock = kind === "departures" ? stop.dep : stop.arr;
        if (!clock) return;
        const planned = at(clock);
        const delay = train.delay ?? 0;
        const time = new Date(planned.getTime() + delay * 60_000);
        if (time.getTime() < start || time.getTime() > end) return;

        const viaStops = (kind === "departures" ? train.stops.slice(i + 1, -1) : train.stops.slice(1, i)).slice(0, maxVia);
        for (const s of [first, last, stop, ...viaStops]) stopPlaceIds.add(s.eva);
        let messageIds: number[] | undefined;
        if (train.note) {
          const id = 1000 + trainIndex;
          if (!messages.some((m) => m.messageID === id)) {
            messages.push({ messageID: id, code: "43", descriptions: [{ language: "deu", text: train.note }] });
          }
          messageIds = [id];
        }
        const transport = {
          administrationId: train.type === "HIGH_SPEED_TRAIN" ? "80" : "800337",
          category: train.category,
          categoryInternal: train.category,
          journeyDescription: train.description,
          journeyNumber: train.number,
          operationalJourneyNumber: String(train.number),
          type: train.type,
          ...(train.line ? { line: { name: train.line } } : {}),
          direction: { texts: [byEva.get(last.eva)?.name ?? last.eva], stopPlaces: [{ evaNumber: last.eva }] },
          ...(viaStops.length > 0
            ? {
                via: viaStops.map((v, n) => ({
                  evaNumber: v.eva,
                  displayPriority: n + 1,
                  ...(v.cancelled || train.cancelled ? { cancelled: true } : {}),
                  ...(v.additional ? { additional: true } : {}),
                })),
              }
            : {}),
        };
        const realtime = train.realtime ?? true;
        entries.push({
          _time: time.getTime(),
          _type: train.type,
          [kind === "departures" ? "departureId" : "arrivalId"]: `${i}`,
          evaNumber: stop.eva,
          journeyId: `20261211-${train.id}`,
          time: iso(realtime ? time : planned),
          timeSchedule: iso(planned),
          timeType: realtime ? "PREVIEW" : "SCHEDULE",
          ...(stop.platform ? { platform: { name: stop.platform }, platformSchedule: { name: stop.platform } } : {}),
          ...(train.cancelled || stop.cancelled ? { cancelled: true } : {}),
          ...(stop.additional ? { additional: true } : {}),
          ...(train.replacementFor
            ? {
                replacementFor: [
                  {
                    administrationId: transport.administrationId,
                    category: train.category,
                    categoryInternal: train.category,
                    journeyDescription: train.description,
                    journeyID: `20261211-${train.replacementFor}`,
                    journeyNumber: train.replacementFor,
                    operationalJourneyNumber: String(train.replacementFor),
                    type: train.type,
                    ...(kind === "departures"
                      ? { destination: { evaNumber: last.eva } }
                      : { origin: { evaNumber: first.eva } }),
                  },
                ],
              }
            : {}),
          ...(messageIds ? { messages: messageIds } : {}),
          journeyInfo: {
            origin: { evaNumber: first.eva },
            destination: { evaNumber: last.eva },
            headerAdministrationId: transport.administrationId,
            headerJourneyNumber: train.number,
            scheduledStartTime: iso(at(first.dep ?? first.arr ?? "00:00")),
            transportAtStart: { ...transport, direction: undefined, via: undefined },
            type: train.replacementFor ? "REPLACEMENT" : "REGULAR",
            ...(train.cancelled ? { journeyCancelled: true } : {}),
          },
          transport,
        });
      });
    });

    entries.sort((a, b) => a._time - b._time);
    const perType = new Map<string, number>();
    const truncated = new Set<string>();
    const kept = entries.filter((e) => {
      const count = perType.get(e._type) ?? 0;
      if (count >= maxEntries) {
        truncated.add(e._type);
        return false;
      }
      perType.set(e._type, count + 1);
      return true;
    });
    for (const eva of evas) stopPlaceIds.add(eva);

    const response = {
      administrations: [
        { administrationId: "80", operatorCode: "DB", operatorName: "DB Fernverkehr AG" },
        { administrationId: "800337", operatorCode: "DB", operatorName: "DB Regio AG NRW" },
      ],
      [kind]: kept.map(({ _time, _type, ...rest }) => JSON.parse(JSON.stringify(rest))),
      meta: {
        consideredStopPlaces: [...evas],
        ...(truncated.size > 0 ? { truncatedTransportTypes: [...truncated] } : {}),
      },
      stopPlaces: [...stopPlaceIds].map((eva) => ({
        evaNumber: eva,
        localizedNames: [{ language: "deu", name: byEva.get(eva)?.name ?? eva }],
      })),
      ...(messages.length > 0 ? { messages: { risCauseCodes: messages } } : {}),
    };
    assertSchema(openBoardsDoc as Doc, kind === "departures" ? "DepartureBoardResponse" : "ArrivalBoardResponse", response);
    return json(response, 200, "application/vnd.de.db.ris+json");
  }

  const fetchMock = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    const body = request.method === "POST" ? ((await request.json()) as Record<string, unknown>) : undefined;
    const path = url.pathname.replace(/^\/apis/, "");
    requests.push({ method: request.method, url: request.url, path, headers: request.headers, body });

    if (url.origin !== new URL(BASE_URL).origin) throw new Error(`Unexpected request to ${request.url}`);
    if (!request.headers.get("DB-Client-ID") || !request.headers.get("DB-Api-Key")) {
      return json({ httpCode: "401", httpMessage: "Unauthorized" }, 401);
    }

    if (path.startsWith("/open-boards/v1/")) {
      const kind = path.endsWith("/departures") ? "departures" : "arrivals";
      return handleBoard(kind, body ?? {});
    }
    if (path.startsWith("/station-data/v2")) return handleStada(path.slice("/station-data/v2".length), url.searchParams);
    if (path.startsWith("/fasta/v2")) return handleFasta(path.slice("/fasta/v2".length));
    return json({ error: "unknown api" }, 404);
  };

  return { fetch: fetchMock, requests };
}
