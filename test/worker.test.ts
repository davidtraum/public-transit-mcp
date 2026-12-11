import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearMemoryCache } from "../src/core/cache";
import type { Env } from "../src/env";
import worker from "../src/index";
import { at, BASE_URL, createMockDbApi } from "./helpers/mock-db-api";

const ctx = { waitUntil: () => {}, passThroughOnException: () => {}, props: {} } as unknown as ExecutionContext;

const baseEnv: Env = {
  DB_CLIENT_ID: "client",
  DB_API_KEY: "secret",
  DB_API_BASE_URL: BASE_URL,
  DEFAULT_PROVIDER: "db",
};

let rpcId = 0;

async function rpc(method: string, params: unknown = {}, env: Env = baseEnv, init: RequestInit = {}, path = "/mcp") {
  const response = await worker.fetch(
    new Request(`https://transit.example.workers.dev${path}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        ...(init.headers as Record<string, string> | undefined),
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, params }),
    }),
    env,
    ctx,
  );
  return response;
}

async function callTool(name: string, args: Record<string, unknown>, env: Env = baseEnv) {
  const response = await rpc("tools/call", { name, arguments: args }, env);
  expect(response.status).toBe(200);
  const body = (await response.json()) as {
    result: { content: Array<{ text: string }>; isError?: boolean };
  };
  const text = body.result.content[0]?.text ?? "";
  return { isError: body.result.isError ?? false, text, data: body.result.isError ? undefined : JSON.parse(text) };
}

beforeEach(() => {
  clearMemoryCache();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(at("16:30"));
  vi.stubGlobal("fetch", createMockDbApi().fetch);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("MCP endpoint", () => {
  it("initializes and lists all tools", async () => {
    const init = await rpc("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "test", version: "1.0" },
    });
    expect(init.status).toBe(200);
    expect(init.headers.get("Access-Control-Allow-Origin")).toBe("*");
    const initBody = (await init.json()) as { result: { serverInfo: { name: string }; instructions: string } };
    expect(initBody.result.serverInfo.name).toBe("public-transit-mcp");
    expect(initBody.result.instructions).toContain("find_connections");

    const list = await rpc("tools/list");
    const tools = ((await list.json()) as { result: { tools: Array<{ name: string; annotations?: { readOnlyHint?: boolean } }> } })
      .result.tools;
    expect(tools.map((t) => t.name).sort()).toEqual([
      "find_alternatives",
      "find_connections",
      "find_direct_connections_nearby",
      "find_nearby_stations",
      "get_arrivals",
      "get_departures",
      "get_station_info",
      "list_providers",
      "search_stations",
    ]);
    expect(tools.every((t) => t.annotations?.readOnlyHint)).toBe(true);
  });

  it("answers 'next train from Düsseldorf to Köln'", async () => {
    const { data } = await callTool("find_connections", { from: "Düsseldorf", to: "Köln" });
    expect(data.from).toEqual({ station: "Düsseldorf Hbf", otherMatches: ["Düsseldorf-Benrath"] });
    expect(data.to.station).toBe("Köln Hbf");
    expect(data.connections[0]).toMatchObject({
      departure: "16:46",
      arrival: "17:19",
      duration: "33 min",
      transfers: 0,
      regionalOnly: "nur Nahverkehr (z. B. Deutschlandticket)",
      legs: [{ train: "RE 1", from: "Düsseldorf Hbf", to: "Köln Hbf", departure: { time: "16:46", platform: "9", delay: 0 } }],
    });
    expect(data.connections[1]).toMatchObject({
      departure: "16:47",
      arrival: "17:10",
      legs: [{ train: "ICE 945", departure: { time: "16:47", planned: "16:42", delay: 5 } }],
    });
    expect(data.connections.at(-1)).toMatchObject({ departure: "16:58", status: "fällt aus / nicht fahrbar" });
  });

  it("find_connections explains why a diverted train stops at the destination", async () => {
    const trains = [
      {
        id: "re7",
        category: "RE",
        number: 17433,
        line: "RE7",
        type: "REGIONAL_TRAIN",
        description: "RE 7",
        stops: [
          { eva: "8000266", dep: "17:04" },
          { eva: "8000207", arr: "17:38", dep: "17:44", cancelled: true },
          { eva: "8000085", arr: "17:25", dep: "17:27", additional: true },
          { eva: "8000274", arr: "17:42" },
        ],
      },
    ];
    vi.stubGlobal("fetch", createMockDbApi({ trains }).fetch);
    const { data } = await callTool("find_connections", { from: "Wuppertal Hbf", to: "Düsseldorf Hbf" });
    expect(data.connections).toHaveLength(1);
    expect(data.connections[0].legs[0]).toMatchObject({
      train: "RE 7",
      to: "Düsseldorf Hbf",
      warnings: ["Umleitung: Zug hält außerplanmäßig in Düsseldorf Hbf; entfallende Halte: Köln Hbf"],
    });
  });

  it("shows the status of a cancelled train and alternatives sorted by arrival", async () => {
    const { data } = await callTool("find_alternatives", {
      from: "Düsseldorf Hbf",
      to: "Köln Hbf",
      departure_time: "16:58",
      train: "RE 5",
    });
    expect(data.original).toMatchObject({ found: true, train: "RE 5", status: "fällt aus" });
    expect(data.original.departure.messages).toEqual(["Reparatur am Zug"]);
    expect(data.alternatives.map((a: { legs: Array<{ train: string }>; arrival: string }) => `${a.legs[0]?.train} ${a.arrival}`)).toEqual([
      "ICE 945 17:10",
      "RE 1 17:19",
      "S 11 17:48",
    ]);
  });

  it("finds nearby stations with a direct train", async () => {
    const { data } = await callTool("find_direct_connections_nearby", { near: "Neuss", to: "Wuppertal" });
    expect(data.around).toBe("Neuss Hbf");
    expect(data.stationsWithDirectConnection).toEqual([
      {
        station: "Düsseldorf Hbf",
        id: "8000085",
        distanceKm: 7.9,
        connections: [
          {
            train: "RE 4",
            direction: "Wuppertal Hbf",
            departure: "16:52",
            departureDelay: 0,
            platform: "13",
            arrival: "17:20",
            arrivalAt: "Wuppertal Hbf",
            duration: "28 min",
            regionalOnly: "Nahverkehr",
          },
        ],
      },
    ]);
    expect(data.stationsWithoutDirectConnection).toEqual(["Neuss Hbf (0 km)"]);
    expect(data.earliestArrival).toBe("RE 4 ab Düsseldorf Hbf (7.9 km) um 16:52, an 17:20");
  });

  it("returns a filtered departure board", async () => {
    const { data } = await callTool("get_departures", { station: "Düsseldorf Hbf", direction: "Köln", duration_minutes: 45 });
    expect(data.onlyTrainsStoppingAt).toEqual({ station: "Köln Hbf", otherMatches: ["Köln Messe/Deutz"] });
    expect(data.departures.map((d: { train: string }) => d.train)).toEqual(["RE 1", "ICE 945", "S 11", "RE 5"]);
    expect(data.departures[1]).toMatchObject({ direction: "Frankfurt (Main) Hbf", via: ["Köln Hbf"], delay: 5 });
    expect(data.departures[3]).toMatchObject({ cancelled: "fällt aus", messages: ["Reparatur am Zug"] });
  });

  it("does not list other matches when only the spelling of Hbf/Hauptbahnhof differs", async () => {
    const { data } = await callTool("get_departures", { station: "Düsseldorf Hauptbahnhof", duration_minutes: 30 });
    expect(data.station).toBe("Düsseldorf Hbf");
    expect(data.otherMatches).toBeUndefined();
  });

  it("returns station info with elevator status", async () => {
    const { data } = await callTool("get_station_info", { station: "Düsseldorf Hbf" });
    expect(data).toMatchObject({ name: "Düsseldorf Hbf", id: "8000085", stadaNumber: 1401, steplessAccess: "yes" });
    expect(data.elevatorsAndEscalators).toMatchObject({ total: 3, active: 2 });
    expect(data.elevatorsAndEscalators.outOfService[0]).toMatchObject({ description: "zu Gleis 16", expectedBackInService: "2026-12-20" });
  });

  it("reports user errors as tool errors", async () => {
    const unknown = await callTool("find_connections", { from: "Atlantis", to: "Köln" });
    expect(unknown.isError).toBe(true);
    expect(unknown.text).toMatch(/Kein Bahnhof gefunden für "Atlantis"/);

    const unconfigured = await callTool("search_stations", { query: "Köln" }, { DB_API_BASE_URL: BASE_URL });
    expect(unconfigured.isError).toBe(true);
    expect(unconfigured.text).toMatch(/DB_CLIENT_ID, DB_API_KEY/);
  });

  it("rejects GET on the stateless endpoint", async () => {
    const response = await worker.fetch(new Request("https://x.dev/mcp"), baseEnv, ctx);
    expect(response.status).toBe(405);
  });
});

describe("authentication", () => {
  const env = { ...baseEnv, MCP_AUTH_TOKEN: "s3cret-token" };

  it("requires the token when configured", async () => {
    expect((await rpc("tools/list", {}, env)).status).toBe(401);
    expect((await rpc("tools/list", {}, env, { headers: { Authorization: "Bearer wrong" } })).status).toBe(401);
  });

  it("accepts the token as bearer header, query parameter or path segment", async () => {
    expect((await rpc("tools/list", {}, env, { headers: { Authorization: "Bearer s3cret-token" } })).status).toBe(200);
    expect((await rpc("tools/list", {}, env, {}, "/mcp?token=s3cret-token")).status).toBe(200);
    expect((await rpc("tools/list", {}, env, {}, "/mcp/s3cret-token")).status).toBe(200);
  });

  it("serves an info page and health check without token", async () => {
    const info = await worker.fetch(new Request("https://x.dev/"), env, ctx);
    expect(await info.json()).toMatchObject({
      mcpEndpoint: "https://x.dev/mcp",
      authentication: "Bearer token required",
      providers: [
        { id: "db", configured: true },
        { id: "transitous", configured: false },
      ],
    });
    expect((await worker.fetch(new Request("https://x.dev/health"), env, ctx)).status).toBe(200);
  });
});
