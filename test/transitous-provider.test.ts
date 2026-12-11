import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { clearMemoryCache } from "../src/core/cache";
import { formatClock } from "../src/core/time";
import { TransitousClient } from "../src/providers/transitous/client";
import { TransitousProvider } from "../src/providers/transitous";
import { toModes, toTransportType } from "../src/providers/transitous/mapping";
import { SERVER_VERSION } from "../src/version";
import { at } from "./helpers/mock-db-api";
import {
  createMockTransitousApi,
  DUESSELDORF_HBF_RAIL,
  type MockTransitousOptions,
  type MockTrip,
  STOPS,
  T,
  TRANSITOUS_BASE_URL,
} from "./helpers/mock-transitous-api";

let api: ReturnType<typeof createMockTransitousApi>;

function setup(options: MockTransitousOptions = {}) {
  api = createMockTransitousApi(options);
  const provider = new TransitousProvider({
    client: new TransitousClient({
      contact: "ops@example.org",
      baseUrl: TRANSITOUS_BASE_URL,
      ctx: { waitUntil: () => {} },
      fetch: api.fetch,
    }),
  });
  return { api, provider };
}

const station = (id: string, name: string) => ({ id, name, stopIds: [id], providerId: "transitous" });

beforeEach(() => clearMemoryCache());
afterEach(() => expect(api.violations).toEqual([]));

describe("TransitousProvider – requests", () => {
  it("sends a User-Agent with app name, version and the configured contact", async () => {
    const { api, provider } = setup();
    await provider.searchStations("Wuppertal Hbf", 3);
    expect(api.requests[0]?.headers.get("User-Agent")).toBe(`public-transit-mcp/${SERVER_VERSION} (+ops@example.org)`);
    expect(api.requests[0]?.url).toMatch(/^https:\/\/mock-transitous\.test\/api\/v1\/geocode\?text=Wuppertal%20Hbf&language=de/);
  });

  it("uses the default public instance without a base URL", () => {
    const client = new TransitousClient({ contact: "x@example.org", ctx: { waitUntil: () => {} } });
    expect(client.baseUrl).toBe("https://api.transitous.org/api/");
    expect(new TransitousClient({ contact: "x", baseUrl: "http://localhost:8080/api", ctx: { waitUntil: () => {} } }).baseUrl).toBe(
      "http://localhost:8080/api/",
    );
  });

  it("caches identical requests", async () => {
    const { api, provider } = setup();
    await provider.searchStations("Wuppertal", 3);
    await provider.searchStations("Wuppertal", 3);
    expect(api.requests).toHaveLength(1);
  });

  it("maps HTTP errors and timeouts to upstream errors", async () => {
    const { provider } = setup({ fail: { geocode: 500, plan: "timeout" } });
    await expect(provider.searchStations("Wuppertal", 3)).rejects.toThrow(/Transitous ist gerade gestört \(HTTP 500\)/);
    await expect(
      provider.planJourneys({
        origin: station(T.wuppertalHbf, "Wuppertal Hbf"),
        destination: station(T.duesseldorfHbf, "Düsseldorf Hbf"),
        departureAfter: at("16:30"),
        windowMinutes: 60,
        limit: 5,
      }),
    ).rejects.toThrow(/Transitous nicht erreichbar: Zeitüberschreitung/);
  });
});

describe("TransitousProvider – stops", () => {
  it("prefers stops over towns and keeps addresses", async () => {
    const { provider } = setup();
    expect((await provider.searchStations("Wuppertal", 5)).map((s) => s.name)).toEqual([
      "Wuppertal Hbf",
      "Wuppertal Döppersberg",
      "Wuppertal-Vohwinkel",
      "Wuppertal Sonnborner Str.",
      "Wuppertal",
    ]);
    const [address] = await provider.searchStations("Königsallee 1 Düsseldorf", 3);
    expect(address).toMatchObject({ name: "Königsallee 1, 40212 Düsseldorf", kind: "address" });
  });

  it("recognises its stop ids and looks them up", async () => {
    const { provider } = setup();
    expect(provider.isStopId(T.doeppersberg)).toBe(true);
    expect(provider.isStopId("Wuppertal Hbf")).toBe(false);
    expect(provider.isStopId("8000266")).toBe(false);
    expect(await provider.getStation(T.doeppersberg)).toMatchObject({ name: "Wuppertal Döppersberg", extra: { modes: "Bus" } });
    expect(await provider.getStation("de-DELFI_unknown")).toBeUndefined();
  });

  it("finds nearby stops, one entry per station", async () => {
    const { provider } = setup();
    const nearby = await provider.findNearbyStations({ latitude: 51.21996, longitude: 6.794316 }, 1, 10);
    expect(nearby.map((s) => s.name)).toEqual(["Düsseldorf Hbf"]);
    expect(nearby[0]?.id).toBe(T.duesseldorfHbf);
    // Bus bays without parentId are merged into their station, with all modes.
    const wuppertal = await provider.findNearbyStations({ latitude: 51.254362, longitude: 7.149546 }, 0.3, 10);
    expect(wuppertal.map((s) => `${s.name}: ${s.extra?.modes}`)).toEqual([
      "Wuppertal Hbf: Hochgeschwindigkeitszug, Regionalzug, S-Bahn, Bus",
      "Wuppertal Döppersberg: Bus",
    ]);
    expect(wuppertal[0]?.id).toBe(T.wuppertalHbf);
  });

  it("drops geocoder duplicates of a station (other datasets, OSM objects)", async () => {
    const { provider } = setup();
    const [best, ...rest] = await provider.searchStations("Wuppertal Hbf", 5);
    expect(best).toMatchObject({ id: T.wuppertalHbf, stopIds: [T.wuppertalHbf] });
    expect(rest.map((s) => s.name)).toEqual([]);
  });
});

describe("TransitousProvider – boards", () => {
  it("returns departures at a bus stop with real-time data and cancellations", async () => {
    const { api, provider } = setup();
    const board = await provider.getBoard({
      kind: "departures",
      stopIds: [T.doeppersberg],
      from: at("16:30"),
      until: at("17:30"),
    });
    expect(board.entries.map((e) => `${e.train.name} ${formatClock(e.time)}`)).toEqual(["Bus CE64 16:37", "Bus 640 16:41", "Bus CE64 16:55"]);
    expect(board.entries[0]).toMatchObject({
      realtime: true,
      delayMinutes: 2,
      platform: "3",
      direction: "Mettmann Jubiläumsplatz",
      train: { type: "BUS", line: "CE64", operator: "WSW mobil GmbH" },
    });
    expect(board.entries[1]).toMatchObject({ realtime: false, train: { name: "Bus 640" } });
    expect(board.entries[2]).toMatchObject({
      cancelled: true,
      journeyCancelled: true,
      messages: ["Fahrt fällt aus: Wegen Personalmangels entfällt diese Fahrt."],
    });
    const params = api.requests[0]?.params;
    expect(params?.get("arriveBy")).toBe("false");
    expect(params?.get("direction")).toBe("LATER");
    expect(params?.get("window")).toBe("3600");
  });

  it("returns arrivals with previous stops and filters by transport type", async () => {
    const { api, provider } = setup();
    const board = await provider.getBoard({
      kind: "arrivals",
      stopIds: [T.duesseldorfHbf],
      from: at("17:00"),
      until: at("17:50"),
      allStops: true,
      transportTypes: ["CITY_TRAIN"],
    });
    expect(board.entries.map((e) => `${e.train.name} ${formatClock(e.time)}`)).toEqual(["S 8 17:15", "S 8 17:42"]);
    expect(board.entries[0]?.origin?.name).toBe("Wuppertal Hbf");
    expect(board.entries[0]?.stops.map((s) => s.name)).toEqual(["Wuppertal-Vohwinkel", "Erkrath-Hochdahl", "Düsseldorf-Gerresheim"]);
    expect(api.requests[0]?.params.get("mode")).toBe("SUBURBAN");
    expect(api.requests[0]?.params.get("fetchStops")).toBe("true");
  });
});

const journeyRequest = {
  origin: station(T.wuppertalHbf, "Wuppertal Hbf"),
  destination: station(T.duesseldorfHbf, "Düsseldorf Hbf"),
  departureAfter: at("16:30"),
  windowMinutes: 60,
  limit: 5,
};

describe("TransitousProvider – journeys", () => {
  const request = {
    origin: station(T.wuppertalHbf, "Wuppertal Hbf"),
    destination: station(T.duesseldorfHbf, "Düsseldorf Hbf"),
    departureAfter: at("16:30"),
    windowMinutes: 60,
    limit: 5,
  };

  it("plans a connection with a bus leg, two transfers and walks", async () => {
    const { api, provider } = setup();
    const { journeys } = await provider.planJourneys(request);
    expect(journeys.map((j) => j.legs.map((l) => l.train.name).join(" > "))).toEqual([
      "Fußweg > Bus CE64 > Fußweg > S 28 > Tram 703",
      "S 8",
      "ICE 945",
      "S 8",
    ]);
    const [bus] = journeys;
    expect(bus).toMatchObject({ transfers: 2, regionalOnly: true, durationMinutes: 68, transferMinutes: [6, 8] });
    expect(bus?.legs[0]).toMatchObject({ walk: { distanceMeters: 180 }, to: { name: "Wuppertal Döppersberg" } });
    expect(bus?.legs[1]).toMatchObject({
      train: { type: "BUS" },
      departure: { delayMinutes: 2, platform: "3" },
      to: { name: "Mettmann Jubiläumsplatz" },
    });
    expect(journeys[2]).toMatchObject({ regionalOnly: false, legs: [{ train: { type: "HIGH_SPEED_TRAIN" }, messages: ["Verzögerungen im Betriebsablauf"] }] });

    const params = api.requests[0]?.params;
    expect(params?.get("fromPlace")).toBe(T.wuppertalHbf);
    expect(params?.get("searchWindow")).toBe("3600");
    expect(params?.get("detailedLegs")).toBe("false");
    expect(params?.has("transitModes")).toBe(false);
    expect(params?.has("minTransferTime")).toBe(false);
  });

  it("passes filters and routes addresses by their coordinates", async () => {
    const { api, provider } = setup();
    const { journeys } = await provider.planJourneys({
      ...request,
      origin: { ...request.origin, kind: "place", coordinates: { latitude: 51.2543, longitude: 7.1495 } },
      transportTypes: ["REGIONAL_TRAIN", "CITY_TRAIN", "BUS", "TRAM"],
      maxTransfers: 1,
    });
    expect(journeys.map((j) => j.legs.map((l) => l.train.name).join(" > "))).toEqual(["S 8", "S 8"]);
    const params = api.requests[0]?.params;
    expect(params?.get("fromPlace")).toBe("51.2543,7.1495");
    expect(params?.get("transitModes")).toBe("REGIONAL_RAIL,SUBURBAN,BUS,TRAM");
    expect(params?.get("maxTransfers")).toBe("1");
  });
});

describe("TransitousProvider – real-world data quirks", () => {
  const trip = (overrides: Partial<MockTrip> & Pick<MockTrip, "id" | "calls">): MockTrip => ({
    mode: "REGIONAL_RAIL",
    displayName: "RE7 (17435)",
    routeShortName: "RE7",
    tripShortName: "017435",
    headsign: "Düsseldorf Hbf",
    agency: "National Express",
    ...overrides,
  });

  it("names trains like DB, flags rail replacement buses and departure-only real-time data", async () => {
    const trips = [
      trip({
        id: "re7",
        delay: 12,
        calls: [
          { stop: T.wuppertalHbf, dep: "16:40", track: "1" },
          { stop: T.duesseldorfHbf, arr: "17:10", track: "10", noRealtime: true },
        ],
      }),
      trip({
        id: "sev",
        mode: "BUS",
        displayName: "S8",
        routeShortName: "S8",
        tripShortName: "008162",
        agency: "Nahreisezug",
        realtime: false,
        calls: [
          { stop: T.doeppersberg, dep: "16:45" },
          { stop: T.duesseldorfHbf, arr: "17:20" },
        ],
      }),
      trip({
        id: "schwebebahn",
        mode: "OTHER",
        routeType: 405,
        displayName: "60",
        routeShortName: "60",
        tripShortName: "",
        agency: "Schwebebahn",
        calls: [
          { stop: T.vohwinkel, dep: "16:50" },
          { stop: T.wuppertalHbf, arr: "17:20" },
        ],
      }),
    ];
    const { provider } = setup({
      trips,
      itineraries: [
        [{ trip: "re7", from: T.wuppertalHbf, to: T.duesseldorfHbf }],
        [{ walk: 3, meters: 180, from: T.wuppertalHbf, to: T.doeppersberg }, { trip: "sev", from: T.doeppersberg, to: T.duesseldorfHbf }],
        [{ trip: "schwebebahn", from: T.vohwinkel, to: T.wuppertalHbf }],
      ],
    });
    const { journeys } = await provider.planJourneys({ ...journeyRequest, windowMinutes: 30 });
    const re7 = journeys.find((j) => j.legs[0]?.train.name === "RE 7");
    const sev = journeys.find((j) => j.legs[1]?.train.name === "S 8");
    expect(re7?.legs[0]).toMatchObject({
      train: { name: "RE 7", category: "RE", number: "17435", line: "RE7", type: "REGIONAL_TRAIN" },
      departure: { delayMinutes: 12 },
      arrival: { realtime: false },
      warnings: ["Echtzeit nur für die Abfahrt (+12 min) – Ankunft und Anschlüsse können sich verschieben"],
    });
    expect(sev?.legs[1]).toMatchObject({
      train: { name: "S 8", type: "CITY_TRAIN", replacementBy: "BUS", number: "8162" },
      warnings: ["Schienenersatzverkehr mit Bus (S 8)"],
    });
    expect(sev?.regionalOnly).toBe(true);

    const monorail = await provider.planJourneys({
      ...journeyRequest,
      origin: station(T.vohwinkel, "Wuppertal-Vohwinkel"),
      destination: station(T.wuppertalHbf, "Wuppertal Hbf"),
    });
    expect(monorail.journeys[0]).toMatchObject({ regionalOnly: true, legs: [{ train: { name: "Schwebebahn 60", type: "TRAM" } }] });
  });

  it("drops a walk to the same station of another dataset and calls platform changes 'Umstieg'", async () => {
    const { provider } = setup({
      stops: [...STOPS, DUESSELDORF_HBF_RAIL],
      itineraries: [
        [
          { trip: "s8-30837", from: T.wuppertalHbf, to: T.gerresheim },
          { walk: 2, meters: 0, from: T.gerresheim, to: T.gerresheim },
          { trip: "703-1", from: T.gerresheim, to: T.duesseldorfHbf },
          { walk: 6, meters: 382, from: T.duesseldorfHbf, to: T.duesseldorfHbfRail },
        ],
      ],
    });
    const { journeys } = await provider.planJourneys({ ...journeyRequest, destination: station(T.duesseldorfHbfRail, "Düsseldorf Hauptbahnhof") });
    const [journey] = journeys;
    expect(journey?.legs.map((l) => l.train.name)).toEqual(["S 8", "Umstieg", "Tram 703"]);
    expect(journey?.legs.at(-1)?.to.name).toBe("Düsseldorf Hbf");
    expect(formatClock(journey?.arrivalTime ?? "")).toBe("17:42");
    expect(journey?.durationMinutes).toBe(61);
  });

  it("gives addresses without an id their coordinates and finds departures around them", async () => {
    const { api, provider } = setup();
    const [address] = await provider.searchStations("Döppersberg", 1);
    expect(address).toMatchObject({ id: "51.2537,7.1491", kind: "address", name: "Döppersberg, 42103 Wuppertal" });
    const board = await provider.getBoard({ kind: "departures", stopIds: [address?.id ?? ""], from: at("16:30"), until: at("17:30") });
    // All stops within the radius: the bus stop and Wuppertal Hbf.
    expect(board.entries.map((e) => `${e.train.name} ${e.stop.name}`)).toEqual([
      "Bus CE64 Wuppertal Döppersberg",
      "S 8 Wuppertal Hbf",
      "Bus 640 Wuppertal Döppersberg",
      "Bus CE64 Wuppertal Döppersberg",
      "ICE 945 Wuppertal Hbf",
      "S 8 Wuppertal Hbf",
    ]);
    expect(api.requests.at(-1)?.params.get("center")).toBe("51.2537,7.1491");
    expect(api.requests.at(-1)?.params.get("radius")).toBe("300");
  });
});

describe("Transitous mode mapping", () => {
  it("maps MOTIS modes and refines rail categories by name", () => {
    expect(toTransportType("REGIONAL_RAIL", "S 6")).toBe("CITY_TRAIN");
    expect(toTransportType("LONG_DISTANCE", "ICE 945")).toBe("HIGH_SPEED_TRAIN");
    expect(toTransportType("REGIONAL_RAIL", "RE 4")).toBe("REGIONAL_TRAIN");
    expect(toTransportType("BUS", "S 6")).toBe("BUS");
    expect(toTransportType("COACH")).toBe("COACH");
    expect(toTransportType("AERIAL_LIFT")).toBe("CABLE_CAR");
    expect(toModes(["SHUTTLE"])).toBeUndefined();
    expect(toModes(["INTERCITY_TRAIN", "HIGH_SPEED_TRAIN"])).toEqual(["LONG_DISTANCE", "NIGHT_RAIL", "HIGHSPEED_RAIL"]);
  });
});
