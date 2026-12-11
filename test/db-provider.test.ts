import { beforeEach, describe, expect, it } from "vitest";
import { clearMemoryCache } from "../src/core/cache";
import { DbApiClient } from "../src/providers/db/client";
import { DbProvider } from "../src/providers/db";
import { at, BASE_URL, createMockDbApi, type MockApiOptions } from "./helpers/mock-db-api";

function setup(options: MockApiOptions = {}, credentials = { clientId: "client", apiKey: "secret" }) {
  const api = createMockDbApi(options);
  const provider = new DbProvider({
    client: new DbApiClient({ ...credentials, baseUrl: BASE_URL, fetch: api.fetch }),
    ctx: { waitUntil: () => {} },
  });
  return { api, provider };
}

beforeEach(() => clearMemoryCache());

describe("DbProvider – stations", () => {
  it("searches stations via StaDa and ranks the main station first", async () => {
    const { api, provider } = setup();
    const stations = await provider.searchStations("Köln", 5);
    expect(stations.map((s) => s.name)).toEqual(["Köln Hbf", "Köln Messe/Deutz"]);
    expect(stations[0]).toMatchObject({ id: "8000207", stopIds: ["8000207"], category: 1, extra: { stadaNumber: 3320 } });
    expect(stations[0]?.coordinates?.latitude).toBeCloseTo(50.943, 2);

    const request = api.requests[0];
    expect(request?.path).toBe("/station-data/v2/stations");
    expect(request?.url).toContain("searchstring=*k%C3%B6ln*");
    expect(request?.headers.get("DB-Client-ID")).toBe("client");
    expect(request?.headers.get("DB-Api-Key")).toBe("secret");
  });

  it("falls back to the cached station index for spelling variants", async () => {
    const { api, provider } = setup();
    const stations = await provider.searchStations("Koeln Hbf", 3);
    expect(stations[0]?.name).toBe("Köln Hbf");
    expect(api.requests.some((r) => r.url.includes("limit=10000"))).toBe(true);
    // The index is now in memory: further searches need no request.
    const count = api.requests.length;
    expect((await provider.searchStations("Duesseldorf", 1))[0]?.name).toBe("Düsseldorf Hbf");
    expect(api.requests.length).toBe(count);
  });

  it("looks up stations by EVA and StaDa number", async () => {
    const { provider } = setup();
    expect((await provider.getStation("8000085"))?.name).toBe("Düsseldorf Hbf");
    expect((await provider.getStation("1401"))?.name).toBe("Düsseldorf Hbf");
    expect(await provider.getStation("8099999")).toBeUndefined();
  });

  it("finds nearby stations sorted by distance", async () => {
    const { provider } = setup();
    const nearby = await provider.findNearbyStations({ latitude: 51.204276, longitude: 6.684019 }, 10, 10);
    expect(nearby.map((s) => s.name)).toEqual(["Neuss Hbf", "Düsseldorf Hbf"]);
    expect(nearby[1]?.distanceKm).toBeGreaterThan(7);
  });

  it("combines StaDa facts and FaSta elevator status", async () => {
    const { provider } = setup();
    const station = (await provider.getStation("8000085"))!;
    const details = await provider.getStationDetails(station);
    expect(details.facts).toMatchObject({
      stadaNumber: 1401,
      address: "Bahnhofsplatz 1, 40210 Düsseldorf",
      steplessAccess: "yes",
      dbInformationHours: "Mo–Fr 06:00–22:00; Sa 08:00–20:00; So geschlossen; Feiertag geschlossen",
    });
    expect(details.facilities?.filter((f) => f.state === "INACTIVE")).toEqual([
      {
        type: "Aufzug",
        description: "zu Gleis 16",
        state: "INACTIVE",
        stateExplanation: "under maintenance",
        expectedBackInService: "2026-12-20",
      },
    ]);
    expect(details.warnings).toEqual([]);
  });

  it("reports a missing FaSta subscription as a warning instead of failing", async () => {
    const { provider } = setup({ fastaStatus: 403 });
    const station = (await provider.getStation("8000085"))!;
    const details = await provider.getStationDetails(station);
    expect(details.facts.stadaNumber).toBe(1401);
    expect(details.facilities).toBeUndefined();
    expect(details.warnings[0]).toMatch(/FaSta.*HTTP 403.*abonniert/);
  });

  it("explains authentication errors", async () => {
    const { provider } = setup({}, { clientId: "", apiKey: "" });
    await expect(provider.searchStations("Köln", 3)).rejects.toThrow(/DB_CLIENT_ID\/DB_API_KEY/);
  });
});

describe("DbProvider – boards", () => {
  it("drops transport types OpenBoards does not know (long-distance buses, cable cars)", async () => {
    const { api, provider } = setup();
    const query = { kind: "departures" as const, stopIds: ["8000085"], from: at("16:30"), until: at("17:30") };
    const none = await provider.getBoard({ ...query, transportTypes: ["COACH", "CABLE_CAR"] });
    expect(none.entries).toEqual([]);
    expect(api.requests).toHaveLength(0);
    const regional = await provider.getBoard({ ...query, transportTypes: ["COACH", "REGIONAL_TRAIN"] });
    expect(api.requests[0]?.body?.transportTypes).toEqual(["REGIONAL_TRAIN"]);
    expect(regional.entries.map((e) => e.train.name)).toEqual(["RE 1", "RE 4", "RE 5"]);
  });

  it("maps departures including delay, platform, stops and messages", async () => {
    const { api, provider } = setup();
    const board = await provider.getBoard({
      kind: "departures",
      stopIds: ["8000085"],
      from: at("16:30"),
      until: at("17:30"),
      allStops: true,
    });
    expect(board.truncated).toBe(false);
    expect(board.entries.map((e) => e.train.name)).toEqual(["RE 1", "ICE 945", "RE 4", "S 11", "RE 5"]);

    const ice = board.entries.find((e) => e.train.name === "ICE 945")!;
    expect(ice).toMatchObject({
      kind: "departure",
      journeyId: "20261211-ice945",
      stop: { id: "8000085", name: "Düsseldorf Hbf" },
      plannedTime: "2026-12-11T15:42:00Z",
      time: "2026-12-11T15:47:00Z",
      realtime: true,
      delayMinutes: 5,
      platform: "16",
      cancelled: false,
      direction: "Frankfurt (Main) Hbf",
      destination: { id: "8000105", name: "Frankfurt (Main) Hbf" },
      origin: { id: "8000098", name: "Essen Hbf" },
      messages: ["Verzögerungen im Betriebsablauf"],
      train: { category: "ICE", number: "945", type: "HIGH_SPEED_TRAIN", operator: "DB Fernverkehr AG" },
    });
    expect(ice.stops.map((s) => s.name)).toEqual(["Köln Hbf"]);
    expect(board.entries.find((e) => e.train.name === "RE 5")?.cancelled).toBe(true);

    const body = api.requests.at(-1)?.body as Record<string, unknown>;
    expect(body).toMatchObject({
      stopPlaceOrStation: { evaNumbers: ["8000085"], boardConfigurations: ["DIRECT"] },
      timeWindow: { timeStart: "2026-12-11T15:30:00Z", timeEnd: "2026-12-11T16:30:00Z" },
      maxEntriesPerTransportType: 50,
      maxViaStops: 100,
    });
    expect(api.requests.at(-1)?.headers.get("Accept")).toContain("application/vnd.de.db.ris+json");
  });

  it("pages through truncated transport types", async () => {
    const { api, provider } = setup({ maxEntriesOverride: 2 });
    const board = await provider.getBoard({
      kind: "departures",
      stopIds: ["8000085"],
      from: at("16:30"),
      until: at("17:30"),
      transportTypes: ["REGIONAL_TRAIN"],
      maxRequests: 10,
    });
    expect(board.entries.map((e) => e.train.name)).toEqual(["RE 1", "RE 4", "RE 5"]);
    expect(board.truncated).toBe(false);
    const starts = api.requests.map((r) => (r.body?.timeWindow as { timeStart: string }).timeStart);
    expect(starts[0]).toBe("2026-12-11T15:30:00Z");
    expect(starts[1]).toBe("2026-12-11T15:52:00Z");
    expect(starts).toHaveLength(2);
  });

  it("flags an incomplete board when the request budget is exhausted", async () => {
    const { provider } = setup({ maxEntriesOverride: 2 });
    const board = await provider.getBoard({
      kind: "departures",
      stopIds: ["8000085"],
      from: at("16:30"),
      until: at("17:30"),
      transportTypes: ["REGIONAL_TRAIN"],
      maxRequests: 1,
    });
    expect(board.truncated).toBe(true);
    expect(board.coveredUntil).toBe("2026-12-11T15:52:00.000Z");
    expect(board.entries.map((e) => e.train.name)).toEqual(["RE 1", "RE 4"]);
  });

  it("maps arrivals with previous stops", async () => {
    const { provider } = setup();
    const board = await provider.getBoard({
      kind: "arrivals",
      stopIds: ["8000207"],
      from: at("17:00"),
      until: at("17:30"),
      allStops: true,
    });
    const re1 = board.entries.find((e) => e.train.name === "RE 1")!;
    expect(re1.origin?.name).toBe("Duisburg Hbf");
    expect(re1.stops.map((s) => s.name)).toEqual(["Düsseldorf Hbf", "Düsseldorf-Benrath", "Leverkusen Mitte", "Köln Messe/Deutz"]);
  });

  it("explains unknown stop places", async () => {
    const { provider } = setup();
    await expect(
      provider.getBoard({ kind: "departures", stopIds: ["1234567"], from: at("16:30"), until: at("17:00") }),
    ).rejects.toThrow(/kennt die Haltestelle/);
  });
});
