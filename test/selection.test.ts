/**
 * Automatic provider selection, end to end through the MCP endpoint, with
 * both the DB API and the Transitous API mocked.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearMemoryCache } from "../src/core/cache";
import type { Env } from "../src/env";
import worker from "../src/index";
import { at, BASE_URL, createMockDbApi } from "./helpers/mock-db-api";
import { createMockTransitousApi, type MockTransitousOptions, T, TRANSITOUS_BASE_URL } from "./helpers/mock-transitous-api";

const ctx = { waitUntil: () => {}, passThroughOnException: () => {}, props: {} } as unknown as ExecutionContext;

const dbOnlyEnv: Env = { DB_CLIENT_ID: "client", DB_API_KEY: "secret", DB_API_BASE_URL: BASE_URL };
const env: Env = { ...dbOnlyEnv, TRANSITOUS_CONTACT: "ops@example.org", TRANSITOUS_BASE_URL };

let db: ReturnType<typeof createMockDbApi>;
let transitous: ReturnType<typeof createMockTransitousApi>;

function mockApis(options: MockTransitousOptions = {}) {
  db = createMockDbApi();
  transitous = createMockTransitousApi(options);
  vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new Request(input, init).url;
    return url.startsWith(TRANSITOUS_BASE_URL) ? transitous.fetch(input, init) : db.fetch(input, init);
  });
}

let rpcId = 0;

async function rpc(method: string, params: unknown, environment: Env) {
  const response = await worker.fetch(
    new Request("https://transit.example.workers.dev/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, params }),
    }),
    environment,
    ctx,
  );
  expect(response.status).toBe(200);
  return response.json() as Promise<{ result: Record<string, unknown> & { content: Array<{ text: string }>; isError?: boolean } }>;
}

async function callTool(name: string, args: Record<string, unknown>, environment: Env = env) {
  const { result } = await rpc("tools/call", { name, arguments: args }, environment);
  const text = result.content[0]?.text ?? "";
  return { isError: result.isError ?? false, text, data: result.isError ? undefined : JSON.parse(text) };
}

const legNames = (connection: { legs: Array<{ train?: string; walk?: string }> }) =>
  connection.legs.map((l) => l.train ?? "Fußweg").join(" > ");

beforeEach(() => {
  clearMemoryCache();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(at("16:30"));
  mockApis();
});

afterEach(() => {
  expect(transitous.violations).toEqual([]);
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("find_connections", () => {
  it("uses Transitous: bus, S-Bahn and tram options from Wuppertal Hbf to Düsseldorf Hbf", async () => {
    const { data } = await callTool("find_connections", { from: "Wuppertal Hbf", to: "Düsseldorf Hbf" });
    expect(data.provider).toBe("transitous");
    expect(data.source).toContain("https://transitous.org/sources/");
    expect(data.from).toEqual({ station: "Wuppertal Hbf" });
    expect(data.to).toEqual({ station: "Düsseldorf Hbf" });
    expect(data.connections.map(legNames)).toEqual([
      "Fußweg > Bus CE64 > Fußweg > S 28 > Tram 703",
      "S 8",
      "ICE 945",
      "S 8",
    ]);
    expect(data.connections[0]).toMatchObject({
      departure: "16:34",
      arrival: "17:42",
      duration: "1 h 8 min",
      transfers: 2,
      transferTime: ["6 min", "8 min"],
      regionalOnly: "nur Nahverkehr (z. B. Deutschlandticket)",
      legs: [
        { walk: "Fußweg 3 min (ca. 180 m)", from: "Wuppertal Hbf", to: "Wuppertal Döppersberg", departure: "16:34" },
        {
          train: "Bus CE64",
          operator: "WSW mobil GmbH",
          direction: "Mettmann Jubiläumsplatz",
          from: "Wuppertal Döppersberg",
          departure: { time: "16:37", planned: "16:35", delay: 2, platform: "3" },
          to: "Mettmann Jubiläumsplatz",
        },
        { walk: "Fußweg 4 min (ca. 320 m)" },
        { train: "S 28", from: "Mettmann Stadtwald", to: "Düsseldorf-Gerresheim" },
        { train: "Tram 703", to: "Düsseldorf Hbf", arrival: { time: "17:42", delay: 1 } },
      ],
    });
    expect(data.connections[1]).toMatchObject({
      departure: "16:41",
      arrival: "17:15",
      transfers: 0,
      legs: [{ train: "S 8", departure: { time: "16:41", planned: "16:38", delay: 3, platform: "1" }, arrival: { platform: "11" } }],
    });
    expect(data.connections[2].legs[0]).toMatchObject({ train: "ICE 945", messages: ["Verzögerungen im Betriebsablauf"] });
    // Neither stations nor boards were needed from DB.
    expect(db.requests).toHaveLength(0);
    expect(transitous.requests.filter((r) => r.endpoint === "plan")).toHaveLength(1);
  });

  it("passes regional_only and max_transfers to Transitous", async () => {
    const { data } = await callTool("find_connections", {
      from: "Wuppertal Hbf",
      to: "Düsseldorf Hbf",
      regional_only: true,
      max_transfers: 1,
    });
    expect(data.connections.map(legNames)).toEqual(["S 8", "S 8"]);
    const plan = transitous.requests.find((r) => r.endpoint === "plan");
    expect(plan?.params.get("transitModes")).toBe("REGIONAL_RAIL,SUBURBAN,SUBWAY,TRAM,BUS,FERRY");
    expect(plan?.params.get("maxTransfers")).toBe("1");
  });

  it("falls back to DB when Transitous fails and says so", async () => {
    mockApis({ fail: { plan: 500 } });
    const { data } = await callTool("find_connections", { from: "Düsseldorf Hbf", to: "Köln Hbf" });
    expect(data.provider).toBe("db");
    expect(data.notes[0]).toMatch(/^Transitous nicht verfügbar \(Transitous ist gerade gestört \(HTTP 500\).*\) – Ergebnis von Deutsche Bahn/);
    expect(data.connections[0]).toMatchObject({ departure: "16:46", legs: [{ train: "RE 1" }] });
    expect(data.source).toContain("Deutsche Bahn");
  });

  it("falls back to DB on a Transitous timeout", async () => {
    mockApis({ fail: { plan: "timeout" } });
    const { data } = await callTool("find_connections", { from: "Düsseldorf Hbf", to: "Köln Hbf" });
    expect(data.provider).toBe("db");
    expect(data.notes[0]).toMatch(/Transitous nicht erreichbar: Zeitüberschreitung/);
    expect(data.connections.length).toBeGreaterThan(0);
  });

  it("respects an explicit provider: no fallback, no Transitous request", async () => {
    const viaDb = await callTool("find_connections", { from: "Düsseldorf Hbf", to: "Köln Hbf", provider: "db" });
    expect(viaDb.data.provider).toBe("db");
    expect(transitous.requests).toHaveLength(0);

    mockApis({ fail: { plan: 500 } });
    const viaTransitous = await callTool("find_connections", { from: "Wuppertal Hbf", to: "Düsseldorf Hbf", provider: "transitous" });
    expect(viaTransitous.isError).toBe(true);
    expect(viaTransitous.text).toMatch(/HTTP 500/);
    expect(db.requests).toHaveLength(0);
  });

  it("sends EVA numbers to DB", async () => {
    const { data } = await callTool("find_connections", { from: "8000085", to: "Köln Hbf" });
    expect(data.provider).toBe("db");
    expect(data.notes[0]).toMatch(/EVA-Nummern kennt nur die DB/);
    expect(transitous.requests).toHaveLength(0);
  });
});

describe("find_alternatives", () => {
  it("shows the original train's status from Transitous and alternatives incl. the bus", async () => {
    const { data } = await callTool("find_alternatives", {
      from: "Wuppertal Hbf",
      to: "Düsseldorf Hbf",
      departure_time: "16:38",
      train: "S 8",
    });
    expect(data.provider).toBe("transitous");
    expect(data.original).toMatchObject({ found: true, train: "S 8", status: "+3 min Verspätung", arrival: "17:15", reachesDestinationDirectly: true });
    expect(data.alternatives.map((a: { legs: Array<{ train?: string }>; arrival: string }) => `${legNames(a)} ${a.arrival}`)).toEqual([
      "ICE 945 17:24",
      "Fußweg > Bus CE64 > Fußweg > S 28 > Tram 703 17:42",
      "S 8 17:42",
    ]);
    expect(transitous.requests.map((r) => r.endpoint).sort()).toEqual(["geocode", "geocode", "plan", "stoptimes"]);
  });
});

describe("get_departures / get_arrivals", () => {
  it("uses DB for a DB station", async () => {
    const { data } = await callTool("get_departures", { station: "Düsseldorf Hbf", duration_minutes: 30 });
    expect(data.provider).toBe("db");
    expect(data.departures[0]).toMatchObject({ train: "RE 1" });
    expect(transitous.requests).toHaveLength(0);
  });

  it("uses Transitous for a bus stop", async () => {
    const { data } = await callTool("get_departures", { station: "Wuppertal Döppersberg" });
    expect(data.provider).toBe("transitous");
    expect(data.station).toBe("Wuppertal Döppersberg");
    expect(data.departures).toEqual([
      { time: "16:37", planned: "16:35", delay: 2, train: "Bus CE64", operator: "WSW mobil GmbH", direction: "Mettmann Jubiläumsplatz", platform: "3" },
      { time: "16:41", realtime: "keine Echtzeitdaten", train: "Bus 640", operator: "WSW mobil GmbH", direction: "Wuppertal-Vohwinkel", platform: "5" },
      {
        time: "16:55",
        delay: 0,
        train: "Bus CE64",
        operator: "WSW mobil GmbH",
        direction: "Mettmann Jubiläumsplatz",
        platform: "3",
        cancelled: "fällt aus",
        messages: ["Fahrt fällt aus: Wegen Personalmangels entfällt diese Fahrt."],
      },
    ]);
    expect(data.source).toContain("https://transitous.org/sources/");
  });

  it("filters Transitous departures by direction", async () => {
    const { data } = await callTool("get_departures", { station: "Wuppertal Döppersberg", direction: "Mettmann" });
    expect(data.onlyTrainsStoppingAt.station).toBe("Mettmann Jubiläumsplatz");
    expect(data.departures.map((d: { train: string; time: string }) => `${d.train} ${d.time}`)).toEqual(["Bus CE64 16:37", "Bus CE64 16:55"]);
  });

  it("uses Transitous for a DB station when asked to", async () => {
    const { data } = await callTool("get_arrivals", { station: "Düsseldorf Hbf", provider: "transitous", time: "17:00" });
    expect(data.provider).toBe("transitous");
    expect(data.arrivals.map((a: { train: string; time: string }) => `${a.train} ${a.time}`)).toEqual([
      "S 8 17:15",
      "ICE 945 17:24",
      "S 8 17:42",
      "Tram 703 17:42",
    ]);
    expect(db.requests).toHaveLength(0);
  });
});

describe("DB-only tools", () => {
  it("get_station_info always uses DB", async () => {
    const { data } = await callTool("get_station_info", { station: "Düsseldorf Hbf" });
    expect(data).toMatchObject({ provider: "db", stadaNumber: 1401 });
    expect(transitous.requests).toHaveLength(0);
    const viaTransitous = await callTool("get_station_info", { station: "Düsseldorf Hbf", provider: "transitous" });
    expect(viaTransitous.text).toMatch(/liefert keine Stationsdetails/);
  });

  it("find_direct_connections_nearby uses DB", async () => {
    const { data } = await callTool("find_direct_connections_nearby", { near: "Neuss", to: "Wuppertal" });
    expect(data.provider).toBe("db");
    expect(data.stationsWithDirectConnection[0].station).toBe("Düsseldorf Hbf");
    expect(transitous.requests).toHaveLength(0);
    const viaTransitous = await callTool("find_direct_connections_nearby", { near: "Neuss", to: "Wuppertal", provider: "transitous" });
    expect(viaTransitous.text).toMatch(/nicht verfügbar/);
  });
});

describe("station search", () => {
  it("search_stations merges both providers and removes duplicates", async () => {
    const { data } = await callTool("search_stations", { query: "Wuppertal", limit: 10 });
    expect(data.providers).toEqual(["db", "transitous"]);
    expect(data.stations.map((s: { name: string; provider: string }) => `${s.name} (${s.provider})`)).toEqual([
      "Wuppertal Hbf (db)",
      "Wuppertal Döppersberg (transitous)",
      "Wuppertal-Vohwinkel (transitous)",
      "Wuppertal Sonnborner Str. (transitous)",
    ]);
    expect(data.stations[0]).toMatchObject({ id: "8000266", transitousId: T.wuppertalHbf });
    expect(data.stations[1]).toMatchObject({ id: T.doeppersberg, modes: "Bus" });
    expect(data.source).toHaveLength(2);
  });

  it("find_nearby_stations adds bus stops to the DB stations", async () => {
    const { data } = await callTool("find_nearby_stations", { near: "Wuppertal Hbf", radius_km: 1 });
    expect(data.center).toBe("Wuppertal Hbf");
    expect(data.stations).toEqual([
      expect.objectContaining({ name: "Wuppertal Hbf", provider: "db", distanceKm: 0, transitousId: T.wuppertalHbf }),
      expect.objectContaining({ name: "Wuppertal Döppersberg", provider: "transitous", distanceKm: 0.1, modes: "Bus" }),
    ]);
  });

  it("find_nearby_stations resolves a bus stop via Transitous", async () => {
    const { data } = await callTool("find_nearby_stations", { near: "Wuppertal Döppersberg", radius_km: 0.5 });
    expect(data.center).toBe("Wuppertal Döppersberg");
    expect(data.stations.map((s: { name: string }) => s.name)).toEqual(["Wuppertal Döppersberg", "Wuppertal Hbf"]);
  });
});

describe("list_providers and instructions", () => {
  it("shows both providers with their roles and the selection rules", async () => {
    const { data } = await callTool("list_providers", {});
    expect(data.selection).toMatch(/^automatisch je Tool/);
    expect(data.rules.find_connections).toMatch(/^transitous/);
    expect(data.rules.get_station_info).toBe("db");
    expect(data.providers.map((p: { id: string; configured: boolean; role: string }) => [p.id, p.configured, Boolean(p.role)])).toEqual([
      ["db", true, true],
      ["transitous", true, true],
    ]);
    expect(data.providers[1].attribution).toContain("https://transitous.org/sources/");
  });

  it("mentions automatic selection in the instructions", async () => {
    const { result } = await rpc(
      "initialize",
      { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1.0" } },
      env,
    );
    expect(result.instructions).toMatch(/buses, trams, subways/);
    expect(result.instructions).toMatch(/do not pass 'provider'/);
  });
});

describe("without TRANSITOUS_CONTACT", () => {
  it("behaves exactly as with DB alone and never calls Transitous", async () => {
    const reference = await callTool("find_connections", { from: "Düsseldorf", to: "Köln", provider: "db" }, dbOnlyEnv);
    const auto = await callTool("find_connections", { from: "Düsseldorf", to: "Köln" }, dbOnlyEnv);
    expect(auto.data).toEqual(reference.data);
    expect(auto.data.provider).toBe("db");

    const board = await callTool("get_departures", { station: "Wuppertal Döppersberg" }, dbOnlyEnv);
    expect(board.data.provider).toBe("db");
    const search = await callTool("search_stations", { query: "Wuppertal" }, dbOnlyEnv);
    expect(search.data).toMatchObject({ provider: "db", stations: [{ name: "Wuppertal Hbf", id: "8000266" }] });
    expect(transitous.requests).toHaveLength(0);
  });

  it("lists Transitous as not configured", async () => {
    const { data } = await callTool("list_providers", {}, dbOnlyEnv);
    expect(data.selection).toBe("automatisch – nur db ist konfiguriert");
    expect(data.rules).toBeUndefined();
    // compact() drops `configured: false`; missingConfig says why.
    expect(data.providers[1]).toEqual(expect.objectContaining({ id: "transitous", missingConfig: ["TRANSITOUS_CONTACT"] }));
    expect(data.providers[1].configured).toBeUndefined();
    expect(transitous.requests).toHaveLength(0);
  });

  it("DEFAULT_PROVIDER=db turns the automatic selection off", async () => {
    const { data } = await callTool("find_connections", { from: "Düsseldorf Hbf", to: "Köln Hbf" }, { ...env, DEFAULT_PROVIDER: "db" });
    expect(data.provider).toBe("db");
    expect(transitous.requests).toHaveLength(0);
  });
});
