import { beforeEach, describe, expect, it } from "vitest";
import { clearMemoryCache } from "../src/core/cache";
import { planJourneys, type PlanOptions } from "../src/core/journeys";
import { findNearbyDirect } from "../src/core/nearby";
import { resolveStation, resolveTarget } from "../src/core/stations";
import { formatClock } from "../src/core/time";
import { DbApiClient } from "../src/providers/db/client";
import { DbProvider } from "../src/providers/db";
import { at, BASE_URL, createMockDbApi, type MockApiOptions, type MockTrain } from "./helpers/mock-db-api";

function setup(options: MockApiOptions = {}) {
  const api = createMockDbApi(options);
  const provider = new DbProvider({
    client: new DbApiClient({ clientId: "c", apiKey: "k", baseUrl: BASE_URL, fetch: api.fetch }),
    ctx: { waitUntil: () => {} },
  });
  return { api, provider };
}

async function plan(from: string, to: string, overrides: Partial<PlanOptions> = {}, apiOptions: MockApiOptions = {}) {
  const { api, provider } = setup(apiOptions);
  const origin = await resolveStation(provider, from);
  const destination = await resolveTarget(provider, to);
  const result = await planJourneys(provider, {
    origin: origin.station,
    destination,
    departureAfter: at("16:30"),
    windowMinutes: 120,
    maxTransfers: 1,
    transferSearch: "auto",
    limit: 5,
    minTransferMinutes: 5,
    includeWalkableStops: false,
    ...overrides,
  });
  return { api, result };
}

const summary = (j: { legs: Array<{ train: { name: string } }>; departureTime: string; arrivalTime?: string; cancelled: boolean }) =>
  `${j.legs.map((l) => l.train.name).join(" > ")} ${formatClock(j.departureTime)}-${j.arrivalTime ? formatClock(j.arrivalTime) : "?"}${j.cancelled ? " X" : ""}`;

beforeEach(() => clearMemoryCache());

describe("planJourneys", () => {
  it("finds direct trains to all stations of a city, with real-time arrival", async () => {
    const { result } = await plan("Düsseldorf Hbf", "Köln");
    expect(result.journeys.map(summary)).toEqual([
      "RE 1 16:46-17:19",
      "ICE 945 16:47-17:10",
      "S 11 16:53-17:48",
      "RE 5 16:58-17:22 X",
    ]);
    const ice = result.journeys[1]!;
    expect(ice).toMatchObject({ transfers: 0, durationMinutes: 23, regionalOnly: false });
    expect(ice.legs[0]).toMatchObject({
      departure: { platform: "16", delayMinutes: 5 },
      to: { name: "Köln Hbf" },
      arrival: { platform: "6", delayMinutes: 5 },
      messages: ["Verzögerungen im Betriebsablauf"],
    });
    expect(result.journeys[0]?.regionalOnly).toBe(true);
    // Transfer search ran (fewer than 5 direct trains) but found nothing better.
    expect(result.transferStationsChecked).toEqual(["Wuppertal Hbf"]);
  });

  it("only uses the named station when a specific station is requested", async () => {
    const { result } = await plan("Düsseldorf Hbf", "Köln Messe/Deutz", { maxTransfers: 0 });
    expect(result.journeys.map(summary)).toEqual(["RE 1 16:46-17:15"]);
  });

  it("finds connections with one transfer and respects the minimum transfer time", async () => {
    const { result } = await plan("Düsseldorf Hbf", "Solingen Hbf");
    expect(result.journeys.map(summary)).toEqual(["RE 4 > RB 48 16:52-17:50"]);
    const journey = result.journeys[0]!;
    expect(journey.transfers).toBe(1);
    expect(journey.transferMinutes).toEqual([15]);
    expect(journey.legs[0]?.to.name).toBe("Wuppertal Hbf");
  });

  it("does not search transfers when enough direct trains exist or transfers are disabled", async () => {
    const { api, result } = await plan("Düsseldorf Hbf", "Köln", { limit: 2 });
    expect(result.journeys).toHaveLength(2);
    expect(result.transferStationsChecked).toEqual([]);
    const boardRequests = api.requests.filter((r) => r.path.startsWith("/open-boards"));
    expect(boardRequests).toHaveLength(2); // departures + arrivals

    const none = await plan("Düsseldorf Hbf", "Solingen Hbf", { maxTransfers: 0 });
    expect(none.result.journeys).toEqual([]);
  });
});

describe("diversions and replacement trains", () => {
  const re7 = (id: string, number: number, stops: MockTrain["stops"], extra: Partial<MockTrain> = {}): MockTrain => ({
    id,
    category: "RE",
    number,
    line: "RE7",
    type: "REGIONAL_TRAIN",
    description: "RE 7",
    delay: 0,
    stops,
    ...extra,
  });
  /** Regular route: Wuppertal – Solingen – Köln – Neuss, not via Düsseldorf. */
  const regular = re7("re7-17431", 17431, [
    { eva: "8000266", dep: "16:40" },
    { eva: "8000087", arr: "16:50", dep: "16:51" },
    { eva: "8000207", arr: "17:14", dep: "17:20" },
    { eva: "8000274", arr: "17:50" },
  ]);
  const diverted = re7("re7-17433", 17433, [
    { eva: "8000266", dep: "17:04" },
    { eva: "8000087", arr: "17:14", dep: "17:15", cancelled: true },
    { eva: "8000207", arr: "17:38", dep: "17:44", cancelled: true },
    { eva: "8000085", arr: "17:25", dep: "17:27", additional: true },
    { eva: "8000274", arr: "17:42" },
  ]);
  const direct = { maxTransfers: 0 } as const;
  const DIVERSION = "Umleitung: Zug hält außerplanmäßig in Düsseldorf Hbf; entfallende Halte: Solingen Hbf, Köln Hbf";

  it("returns only the diverted train and explains the diversion", async () => {
    const { result } = await plan("Wuppertal Hbf", "Düsseldorf", direct, { trains: [regular, diverted] });
    expect(result.journeys.map(summary)).toEqual(["RE 7 17:04-17:25"]);
    expect(result.journeys[0]?.legs[0]?.warnings).toEqual([DIVERSION]);
  });

  it("explains the diversion when boarding at the additional stop", async () => {
    const { result } = await plan("Düsseldorf Hbf", "Neuss", direct, { trains: [regular, diverted] });
    expect(result.journeys.map(summary)).toEqual(["RE 7 17:27-17:42"]);
    expect(result.journeys[0]?.legs[0]?.warnings).toEqual(["Zusatzhalt: Zug hält außerplanmäßig in Düsseldorf Hbf"]);
  });

  it("explains a diversion on the first leg of a transfer connection", async () => {
    const s11: MockTrain = {
      id: "s11",
      category: "S",
      number: 31113,
      line: "S11",
      type: "CITY_TRAIN",
      description: "S 11",
      stops: [
        { eva: "8000085", dep: "17:35" },
        { eva: "8001469", arr: "18:05" },
      ],
    };
    const { result } = await plan("Wuppertal Hbf", "Dormagen", {}, { trains: [diverted, s11] });
    expect(result.journeys.map(summary)).toEqual(["RE 7 > S 11 17:04-18:05"]);
    expect(result.journeys[0]?.legs.map((l) => l.warnings)).toEqual([[DIVERSION], []]);
  });

  it("does not warn when the diversion does not affect the requested stops", async () => {
    const { result } = await plan("Wuppertal Hbf", "Neuss", direct, { trains: [regular, diverted] });
    expect(result.journeys.map(summary)).toEqual(["RE 7 16:40-17:50", "RE 7 17:04-17:42"]);
    expect(result.journeys.map((j) => j.legs[0]?.warnings)).toEqual([[], []]);
  });

  it("does not announce an additional stop that was withdrawn again", async () => {
    const withdrawn = {
      ...diverted,
      stops: diverted.stops.map((s) => (s.additional ? { ...s, cancelled: true } : s)),
    };
    const { result } = await plan("Wuppertal Hbf", "Düsseldorf", direct, { trains: [withdrawn] });
    expect(result.journeys.map(summary)).toEqual(["RE 7 17:04-17:25 X"]);
    expect(result.journeys[0]?.legs[0]?.warnings).toEqual(["Halt Düsseldorf Hbf entfällt"]);
  });

  it("marks replacement trains", async () => {
    const replacement = re7(
      "re7-28544",
      28544,
      [
        { eva: "8000266", dep: "17:05", additional: true },
        { eva: "8000085", arr: "17:26", dep: "17:27", additional: true },
        { eva: "8000274", arr: "17:42", additional: true },
      ],
      { replacementFor: 17429 },
    );
    const { result } = await plan("Wuppertal Hbf", "Düsseldorf", direct, { trains: [replacement] });
    expect(result.journeys.map(summary)).toEqual(["RE 7 17:05-17:26"]);
    expect(result.journeys[0]?.legs[0]?.warnings).toEqual(["Ersatzzug für RE 7 (17429)"]);
  });
});

describe("findNearbyDirect", () => {
  it("lists nearby stations with a direct train to the destination", async () => {
    const { provider } = setup();
    const anchor = await resolveStation(provider, "Neuss Hbf");
    const destination = await resolveTarget(provider, "Wuppertal");
    const result = await findNearbyDirect(provider, {
      center: anchor.station.coordinates!,
      anchor: { ...anchor.station, distanceKm: 0 },
      radiusKm: 10,
      maxStations: 10,
      destination,
      departureAfter: at("16:30"),
      windowMinutes: 120,
      perStationLimit: 3,
    });
    expect(result.withDirect.map((r) => r.station.name)).toEqual(["Düsseldorf Hbf"]);
    expect(result.withDirect[0]?.journeys.map(summary)).toEqual(["RE 4 16:52-17:20"]);
    expect(result.withoutDirect.map((s) => s.name)).toEqual(["Neuss Hbf"]);
  });
});
