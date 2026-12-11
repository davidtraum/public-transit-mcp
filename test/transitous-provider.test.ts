import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { clearMemoryCache } from "../src/core/cache";
import { formatClock } from "../src/core/time";
import { TransitousClient } from "../src/providers/transitous/client";
import { TransitousProvider } from "../src/providers/transitous";
import { toModes, toTransportType } from "../src/providers/transitous/mapping";
import { SERVER_VERSION } from "../src/version";
import { at } from "./helpers/mock-db-api";
import { createMockTransitousApi, type MockTransitousOptions, T, TRANSITOUS_BASE_URL } from "./helpers/mock-transitous-api";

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
