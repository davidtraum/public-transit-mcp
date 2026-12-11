import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { CfWorkerJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/cfworker";
import { z } from "zod";
import { UserFacingError } from "./core/errors";
import { roundKm } from "./core/geo";
import { planJourneys, type Journey } from "./core/journeys";
import { findNearbyDirect } from "./core/nearby";
import type { ProviderContext, TransitProvider } from "./core/provider";
import {
  findTargetStop,
  type ResolvedStation,
  resolveStation,
  resolveTarget,
  type StationTarget,
} from "./core/stations";
import { normalize, trainKey } from "./core/text";
import {
  addMinutes,
  describeNow,
  formatClock,
  formatDateTime,
  formatTimeRelative,
  parseTimeInput,
} from "./core/time";
import {
  type BoardEntry,
  REGIONAL_TRANSPORT_TYPES,
  TRANSPORT_TYPES,
  type TransportType,
} from "./core/types";
import type { Env } from "./env";
import { ProviderRegistry } from "./providers";
import { compact, formatBoardEntry, formatJourney, formatStation } from "./tools/format";

export const SERVER_NAME = "public-transit-mcp";
export const SERVER_VERSION = "0.1.0";

const INSTRUCTIONS = `Public transport information for Germany (currently Deutsche Bahn rail data: ICE/IC, RE/RB, S-Bahn – no buses, trams or subways).

Which tool to use:
- "When is the next train from A to B?" -> find_connections (direct trains first; one-transfer connections are added when there are few direct ones).
- "My train X at 16:42 from A to B is late/cancelled – alternatives?" -> find_alternatives.
- "Which station near X / near me has a direct train to Y?" -> find_direct_connections_nearby (accepts a station name or coordinates).
- Departure/arrival boards -> get_departures / get_arrivals (use 'direction' to filter trains that stop at a given station).
- Station facilities, accessibility, elevator status -> get_station_info. Station lookup -> search_stations / find_nearby_stations.

All times are German local time (Europe/Berlin). Station names may be given in plain language ("Köln", "Düsseldorf Hbf", "Frankfurt Flughafen"); responses state which station was used. A city name as destination matches all its stations (e.g. "Köln" also matches "Köln Messe/Deutz"). Answer in the user's language.`;

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: true } as const;

const transportTypeEnum = z.enum(TRANSPORT_TYPES as [TransportType, ...TransportType[]]);

const common = {
  provider: z
    .string()
    .optional()
    .describe("Data provider id (default: 'db' = Deutsche Bahn). See list_providers."),
  time: z
    .string()
    .optional()
    .describe(
      "Start time. 'now' (default), 'HH:mm' (today, German local time), '+30' (in 30 minutes), 'YYYY-MM-DDTHH:mm' (German local time) or ISO 8601 with offset.",
    ),
  transportTypes: z
    .array(transportTypeEnum)
    .optional()
    .describe("Only these transport types, e.g. ['HIGH_SPEED_TRAIN','INTERCITY_TRAIN'] for long-distance trains."),
  regionalOnly: z
    .boolean()
    .optional()
    .describe("Only regional trains (RE/RB/S-Bahn), e.g. for travellers with a Deutschlandticket."),
};

function transportTypes(args: { transport_types?: TransportType[]; regional_only?: boolean }): TransportType[] | undefined {
  if (args.regional_only) {
    const regional = REGIONAL_TRANSPORT_TYPES.filter((t) => !args.transport_types || args.transport_types.includes(t));
    return [...regional];
  }
  return args.transport_types && args.transport_types.length > 0 ? args.transport_types : undefined;
}

type ToolResult = { content: Array<{ type: "text"; text: string }>; isError?: boolean };

/** Runs a tool handler and converts the result/errors into an MCP tool result. */
async function run(handler: () => Promise<unknown>): Promise<ToolResult> {
  try {
    const data = compact(await handler());
    // Compact JSON: noticeably fewer tokens for the model than pretty-printed output.
    return { content: [{ type: "text", text: JSON.stringify(data) }] };
  } catch (error) {
    if (error instanceof UserFacingError) {
      return { isError: true, content: [{ type: "text", text: error.message }] };
    }
    console.error("tool error", error);
    const message = error instanceof Error ? error.message : String(error);
    return { isError: true, content: [{ type: "text", text: `Interner Fehler: ${message}` }] };
  }
}

/** Mentions other candidates when a name was not matched exactly, so the model can correct a wrong guess. */
function resolution(input: string, resolved: ResolvedStation): Record<string, unknown> | undefined {
  if (/^\d+$/.test(input.trim())) return undefined;
  if (normalize(input) === normalize(resolved.station.name)) return undefined;
  return { otherMatches: resolved.alternatives.slice(0, 3).map((s) => s.name) };
}

function targetInfo(target: StationTarget): Record<string, unknown> {
  return {
    station: target.station.name,
    ...(resolution(target.query, target) ?? {}),
  };
}

export function createServer(env: Env, ctx: ProviderContext): McpServer {
  const registry = new ProviderRegistry(env, ctx);
  const server = new McpServer(
    { name: SERVER_NAME, version: SERVER_VERSION, title: "Public Transit (ÖPNV)" },
    { instructions: INSTRUCTIONS, jsonSchemaValidator: new CfWorkerJsonSchemaValidator() },
  );
  const provider = (id?: string): TransitProvider => registry.get(id);

  // -------------------------------------------------------------------------
  server.registerTool(
    "list_providers",
    {
      title: "List data providers",
      description:
        "Lists the configured public transport data providers, their coverage and limitations, and the current server time.",
      inputSchema: {},
      annotations: READ_ONLY,
    },
    () =>
      run(async () => ({
        now: describeNow(),
        defaultProvider: registry.defaultId,
        providers: registry.status().map((status) => {
          let details: Record<string, unknown> = {};
          if (status.configured) {
            const p = registry.get(status.id);
            details = { description: p.description, coverage: p.coverage, attribution: p.attribution, capabilities: p.capabilities };
          }
          return { ...status, ...details };
        }),
      })),
  );

  // -------------------------------------------------------------------------
  server.registerTool(
    "search_stations",
    {
      title: "Search stations",
      description:
        "Finds stations by name (fuzzy, umlaut-insensitive). Returns ids, coordinates and station category (1 = largest). Use the returned name or id in the other tools.",
      inputSchema: {
        query: z.string().min(2).describe("Station name or part of it, e.g. 'Köln', 'Düsseldorf Flughafen', 'Frankfurt Hbf'."),
        limit: z.number().int().min(1).max(20).optional().describe("Maximum number of results (default 5)."),
        provider: common.provider,
      },
      annotations: READ_ONLY,
    },
    (args) =>
      run(async () => {
        const stations = await provider(args.provider).searchStations(args.query, args.limit ?? 5);
        if (stations.length === 0) throw new UserFacingError(`Kein Bahnhof gefunden für "${args.query}".`);
        return { stations: stations.map(formatStation) };
      }),
  );

  // -------------------------------------------------------------------------
  server.registerTool(
    "find_nearby_stations",
    {
      title: "Find nearby stations",
      description:
        "Lists railway stations around a location, nearest first. Give either a station name ('near') or coordinates. For addresses or places that are not stations, pass approximate latitude/longitude.",
      inputSchema: {
        near: z.string().optional().describe("Station name or id to search around."),
        latitude: z.number().min(-90).max(90).optional(),
        longitude: z.number().min(-180).max(180).optional(),
        radius_km: z.number().min(0.5).max(50).optional().describe("Search radius in km (default 5)."),
        limit: z.number().int().min(1).max(50).optional().describe("Maximum number of stations (default 10)."),
        provider: common.provider,
      },
      annotations: READ_ONLY,
    },
    (args) =>
      run(async () => {
        const p = provider(args.provider);
        if (!p.findNearbyStations) throw new UserFacingError(`Anbieter "${p.name}" unterstützt keine Umkreissuche.`);
        const { center, label } = await resolveCenter(p, args);
        const stations = await p.findNearbyStations(center, args.radius_km ?? 5, args.limit ?? 10);
        return {
          center: label,
          radiusKm: args.radius_km ?? 5,
          stations: stations.map(formatStation),
          ...(stations.length === 0 ? { hint: "Keine Bahnhöfe im Umkreis – radius_km vergrößern." } : {}),
        };
      }),
  );

  // -------------------------------------------------------------------------
  const boardSchema = {
    station: z.string().describe("Station name or id, e.g. 'Düsseldorf Hbf' or '8000085'."),
    time: common.time,
    duration_minutes: z
      .number()
      .int()
      .min(5)
      .max(480)
      .optional()
      .describe("Length of the time window in minutes (default 60, max 480)."),
    limit: z.number().int().min(1).max(100).optional().describe("Maximum number of entries (default 20)."),
    transport_types: common.transportTypes,
    regional_only: common.regionalOnly,
    include_walkable_stops: z
      .boolean()
      .optional()
      .describe("Also include nearby stop places in walking distance that belong to the station area (default false)."),
    provider: common.provider,
  };

  async function board(
    kind: "departures" | "arrivals",
    args: {
      station: string;
      time?: string;
      duration_minutes?: number;
      limit?: number;
      transport_types?: TransportType[];
      regional_only?: boolean;
      include_walkable_stops?: boolean;
      provider?: string;
    },
    filter?: string,
  ) {
    const p = provider(args.provider);
    const now = new Date();
    const resolved = await resolveStation(p, args.station);
    const from = parseTimeInput(args.time, now);
    const until = addMinutes(from, args.duration_minutes ?? 60);
    const target = filter ? await resolveTarget(p, filter) : undefined;
    const result = await p.getBoard({
      kind,
      stopIds: resolved.station.stopIds,
      from,
      until,
      transportTypes: transportTypes(args),
      includeWalkableStops: args.include_walkable_stops ?? false,
      allStops: target !== undefined,
      maxRequests: 2,
    });
    let entries = result.entries;
    if (target) entries = entries.filter((e) => findTargetStop(e, target) !== undefined);
    const limit = args.limit ?? 20;
    const multiStation = new Set(entries.map((e) => e.stop.id)).size > 1;
    return {
      station: resolved.station.name,
      stationId: resolved.station.id,
      ...resolution(args.station, resolved),
      ...(target ? { [kind === "departures" ? "onlyTrainsStoppingAt" : "onlyTrainsComingFrom"]: targetInfo(target) } : {}),
      timeWindow: `${formatDateTime(from)} – ${formatClock(until)}`,
      now: describeNow(now),
      [kind]: entries.slice(0, limit).map((e) => formatBoardEntry(e, from, { showStation: multiStation, viaCount: 3 })),
      more: entries.length > limit ? `${entries.length - limit} weitere Einträge (limit erhöhen)` : undefined,
      ...(entries.length === 0 ? { hint: "Keine Züge im Zeitfenster – duration_minutes vergrößern oder Filter lockern." } : {}),
      stationMessages: result.messages,
      notes: result.truncated ? [`Tafel nur bis ${formatClock(result.coveredUntil)} vollständig.`] : [],
      source: p.attribution,
    };
  }

  server.registerTool(
    "get_departures",
    {
      title: "Departure board",
      description:
        "Real-time departure board of a station: time, delay, platform (incl. changes), direction, important via stops, cancellations and disruption messages. Use 'direction' to keep only trains that stop at a given station/city later on (e.g. 'Abfahrten in Düsseldorf Richtung Köln').",
      inputSchema: {
        ...boardSchema,
        direction: z
          .string()
          .optional()
          .describe("Only trains that later stop at this station or city, e.g. 'Köln' or 'Essen Hbf'."),
      },
      annotations: READ_ONLY,
    },
    (args) => run(() => board("departures", args, args.direction)),
  );

  server.registerTool(
    "get_arrivals",
    {
      title: "Arrival board",
      description:
        "Real-time arrival board of a station: time, delay, platform, origin, cancellations and disruption messages. Use 'coming_from' to keep only trains that previously stopped at a given station/city.",
      inputSchema: {
        ...boardSchema,
        coming_from: z.string().optional().describe("Only trains that previously stopped at this station or city."),
      },
      annotations: READ_ONLY,
    },
    (args) => run(() => board("arrivals", args, args.coming_from)),
  );

  // -------------------------------------------------------------------------
  server.registerTool(
    "find_connections",
    {
      title: "Find connections A → B",
      description:
        "Finds the next train connections from A to B with real-time data (departure, arrival, duration, platforms, delays, cancellations). Returns direct trains and – if there are few – connections with one transfer. Answers questions like 'Wann fährt der nächste Zug von Düsseldorf nach Köln?'.",
      inputSchema: {
        from: z.string().describe("Origin station name or id, e.g. 'Düsseldorf Hbf'."),
        to: z.string().describe("Destination station or city, e.g. 'Köln' (matches all Köln stations) or 'Köln Hbf'."),
        time: common.time,
        limit: z.number().int().min(1).max(10).optional().describe("Number of connections (default 5)."),
        max_transfers: z
          .union([z.literal(0), z.literal(1)])
          .optional()
          .describe("0 = direct trains only, 1 = also one transfer (default 1)."),
        window_minutes: z
          .number()
          .int()
          .min(15)
          .max(480)
          .optional()
          .describe("Consider departures within this many minutes after 'time' (default 120)."),
        min_transfer_minutes: z.number().int().min(0).max(60).optional().describe("Minimum transfer time (default 5)."),
        regional_only: common.regionalOnly,
        transport_types: common.transportTypes,
        include_walkable_stops: z
          .boolean()
          .optional()
          .describe("Also depart from stop places in walking distance of the origin (default false)."),
        provider: common.provider,
      },
      annotations: READ_ONLY,
    },
    (args) =>
      run(async () => {
        const p = provider(args.provider);
        const now = new Date();
        const [origin, target] = await Promise.all([resolveStation(p, args.from), resolveTarget(p, args.to)]);
        const departureAfter = parseTimeInput(args.time, now);
        const limit = args.limit ?? 5;
        const plan = await planJourneys(p, {
          origin: origin.station,
          destination: target,
          departureAfter,
          windowMinutes: args.window_minutes ?? 120,
          maxTransfers: args.max_transfers ?? 1,
          transferSearch: "auto",
          limit,
          transportTypes: transportTypes(args),
          minTransferMinutes: args.min_transfer_minutes ?? 5,
          includeWalkableStops: args.include_walkable_stops ?? false,
        });
        return {
          from: { station: origin.station.name, ...resolution(args.from, origin) },
          to: targetInfo(target),
          departureAfter: formatDateTime(departureAfter),
          now: describeNow(now),
          connections: plan.journeys.map((j) => formatJourney(j, departureAfter)),
          ...(plan.journeys.length === 0
            ? {
                hint:
                  args.max_transfers === 0
                    ? "Keine Direktverbindung im Zeitfenster. Mit max_transfers=1 oder größerem window_minutes erneut versuchen."
                    : "Keine Verbindung gefunden (max. 1 Umstieg, nur Schienenverkehr). Größeres window_minutes, anderen Zielbahnhof oder find_direct_connections_nearby versuchen.",
              }
            : {}),
          transferStationsChecked: plan.transferStationsChecked,
          notes: plan.notes,
          source: p.attribution,
        };
      }),
  );

  // -------------------------------------------------------------------------
  server.registerTool(
    "find_alternatives",
    {
      title: "Alternatives to a connection",
      description:
        "Shows the real-time status of a given train (delay, cancellation, platform) and alternative connections from A to B around its departure time – other direct trains and one-transfer connections, sorted by arrival time. Use when a train is delayed/cancelled or the user asks 'Was ist die Alternative zu …?'.",
      inputSchema: {
        from: z.string().describe("Origin station of the original connection."),
        to: z.string().describe("Destination station or city of the original connection."),
        departure_time: z
          .string()
          .describe("Scheduled departure of the original train: 'HH:mm' (today), 'YYYY-MM-DDTHH:mm' or ISO 8601."),
        train: z.string().optional().describe("Original train, e.g. 'ICE 945', 'RE 1', 'S 6' (recommended)."),
        window_before_minutes: z
          .number()
          .int()
          .min(0)
          .max(120)
          .optional()
          .describe("Also consider trains leaving up to this many minutes earlier (default 15)."),
        window_after_minutes: z
          .number()
          .int()
          .min(15)
          .max(360)
          .optional()
          .describe("Consider trains leaving up to this many minutes later (default 120)."),
        limit: z.number().int().min(1).max(10).optional().describe("Number of alternatives (default 5)."),
        max_transfers: z.union([z.literal(0), z.literal(1)]).optional().describe("Default 1."),
        min_transfer_minutes: z.number().int().min(0).max(60).optional().describe("Default 5."),
        regional_only: common.regionalOnly,
        include_walkable_stops: z
          .boolean()
          .optional()
          .describe("Also consider stop places in walking distance of the origin (default true)."),
        provider: common.provider,
      },
      annotations: READ_ONLY,
    },
    (args) =>
      run(async () => {
        const p = provider(args.provider);
        const now = new Date();
        const [origin, target] = await Promise.all([resolveStation(p, args.from), resolveTarget(p, args.to)]);
        const departure = parseTimeInput(args.departure_time, now);
        const before = args.window_before_minutes ?? 15;
        const plan = await planJourneys(p, {
          origin: origin.station,
          destination: target,
          departureAfter: addMinutes(departure, -before),
          windowMinutes: before + (args.window_after_minutes ?? 120),
          maxTransfers: args.max_transfers ?? 1,
          transferSearch: "always",
          limit: 30,
          transportTypes: transportTypes(args),
          minTransferMinutes: args.min_transfer_minutes ?? 5,
          includeWalkableStops: args.include_walkable_stops ?? true,
        });

        const original = findOriginal(plan.departures, departure, args.train, target);
        const originalJourney = original
          ? plan.journeys.find((j) => j.legs[0]?.journeyId === original.journeyId)
          : undefined;
        const earliestUseful = now.getTime() - 60_000;
        const alternatives = plan.journeys
          .filter((j) => j !== originalJourney && !j.cancelled && Date.parse(j.departureTime) >= earliestUseful)
          .filter((j) => !original || j.legs[0]?.journeyId !== original.journeyId)
          .sort(byArrival)
          .slice(0, args.limit ?? 5);

        return {
          from: { station: origin.station.name, ...resolution(args.from, origin) },
          to: targetInfo(target),
          now: describeNow(now),
          original: original
            ? describeOriginal(original, originalJourney, departure, target)
            : {
                found: false,
                hint: `Kein Zug${args.train ? ` "${args.train}"` : ""} mit Abfahrt um ${formatClock(departure)} in ${origin.station.name} gefunden – Alternativen werden trotzdem angezeigt.`,
              },
          alternatives: alternatives.map((j) => formatJourney(j, departure)),
          ...(alternatives.length === 0 ? { hint: "Keine Alternativen im Zeitfenster – window_after_minutes vergrößern." } : {}),
          transferStationsChecked: plan.transferStationsChecked,
          notes: plan.notes,
          source: p.attribution,
        };
      }),
  );

  // -------------------------------------------------------------------------
  server.registerTool(
    "find_direct_connections_nearby",
    {
      title: "Nearby stations with a direct train",
      description:
        "Checks all stations around a location for direct trains (no transfer) to a destination and lists them with distance, next departures and arrival times. Answers 'Welcher Bahnhof in der Nähe fährt ohne Umstieg nach XY?'. Give 'near' (station name) or latitude/longitude (for addresses/places, use approximate coordinates).",
      inputSchema: {
        to: z.string().describe("Destination station or city, e.g. 'Köln' or 'Frankfurt Flughafen'."),
        near: z.string().optional().describe("Station name or id to search around."),
        latitude: z.number().min(-90).max(90).optional(),
        longitude: z.number().min(-180).max(180).optional(),
        radius_km: z.number().min(1).max(50).optional().describe("Search radius in km (default 10)."),
        max_stations: z.number().int().min(1).max(15).optional().describe("Max. stations to check, nearest first (default 10)."),
        time: common.time,
        window_minutes: z.number().int().min(15).max(480).optional().describe("Departure window in minutes (default 120)."),
        per_station_limit: z.number().int().min(1).max(10).optional().describe("Connections shown per station (default 3)."),
        regional_only: common.regionalOnly,
        transport_types: common.transportTypes,
        provider: common.provider,
      },
      annotations: READ_ONLY,
    },
    (args) =>
      run(async () => {
        const p = provider(args.provider);
        const now = new Date();
        const [{ center, label, anchor }, target] = await Promise.all([resolveCenter(p, args), resolveTarget(p, args.to)]);
        const departureAfter = parseTimeInput(args.time, now);
        const windowMinutes = args.window_minutes ?? 120;
        const result = await findNearbyDirect(p, {
          center,
          anchor,
          radiusKm: args.radius_km ?? 10,
          maxStations: args.max_stations ?? 10,
          destination: target,
          departureAfter,
          windowMinutes,
          transportTypes: transportTypes(args),
          perStationLimit: args.per_station_limit ?? 3,
        });
        const all = result.withDirect.flatMap((r) => r.journeys.map((j) => ({ j, station: r.station })));
        const fastest = all
          .filter(({ j }) => !j.cancelled && j.arrivalTime)
          .sort((a, b) => Date.parse(a.j.arrivalTime as string) - Date.parse(b.j.arrivalTime as string))[0];
        return {
          to: targetInfo(target),
          around: label,
          radiusKm: args.radius_km ?? 10,
          timeWindow: `${formatDateTime(departureAfter)} – ${formatClock(addMinutes(departureAfter, windowMinutes))}`,
          now: describeNow(now),
          earliestArrival: fastest
            ? `${fastest.j.legs[0]?.train.name} ab ${fastest.station.name} (${roundKm(fastest.station.distanceKm)} km) um ${formatTimeRelative(fastest.j.departureTime, departureAfter)}, an ${formatTimeRelative(fastest.j.arrivalTime as string, departureAfter)}`
            : undefined,
          stationsWithDirectConnection: result.withDirect.map((r) => ({
            station: r.station.name,
            id: r.station.id,
            distanceKm: roundKm(r.station.distanceKm),
            connections: r.journeys.map((j) => directSummary(j, departureAfter)),
          })),
          stationsWithoutDirectConnection: result.withoutDirect.map((s) => `${s.name} (${roundKm(s.distanceKm)} km)`),
          ...(result.withDirect.length === 0
            ? { hint: "Kein Bahnhof im Umkreis mit Direktverbindung im Zeitfenster. radius_km oder window_minutes vergrößern, oder find_connections (mit Umstieg) nutzen." }
            : {}),
          notes: result.notes,
          source: p.attribution,
        };
      }),
  );

  // -------------------------------------------------------------------------
  server.registerTool(
    "get_station_info",
    {
      title: "Station information",
      description:
        "Station details: address, services (travel centre, lockers, toilets, parking, WiFi, DB Lounge …), opening hours, step-free access, mobility service, and the live status of elevators and escalators.",
      inputSchema: {
        station: z.string().describe("Station name or id."),
        provider: common.provider,
      },
      annotations: READ_ONLY,
    },
    (args) =>
      run(async () => {
        const p = provider(args.provider);
        if (!p.getStationDetails) throw new UserFacingError(`Anbieter "${p.name}" liefert keine Stationsdetails.`);
        const resolved = await resolveStation(p, args.station);
        const details = await p.getStationDetails(resolved.station);
        const facilities = details.facilities;
        return {
          name: resolved.station.name,
          id: resolved.station.id,
          latitude: resolved.station.coordinates?.latitude,
          longitude: resolved.station.coordinates?.longitude,
          ...resolution(args.station, resolved),
          ...details.facts,
          ...(facilities
            ? {
                elevatorsAndEscalators: {
                  total: facilities.length,
                  active: facilities.filter((f) => f.state === "ACTIVE").length,
                  outOfService: facilities.filter((f) => f.state === "INACTIVE"),
                  unknownState: facilities.filter((f) => f.state === "UNKNOWN").length,
                  all: facilities.map((f) => `${f.type}: ${f.description ?? "–"} (${f.state})`),
                },
              }
            : {}),
          warnings: details.warnings,
          source: p.attribution,
        };
      }),
  );

  return server;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

async function resolveCenter(
  provider: TransitProvider,
  args: { near?: string; latitude?: number; longitude?: number },
) {
  if (args.latitude !== undefined && args.longitude !== undefined) {
    return {
      center: { latitude: args.latitude, longitude: args.longitude },
      label: `${args.latitude.toFixed(4)}, ${args.longitude.toFixed(4)}`,
      anchor: undefined,
    };
  }
  if (args.near) {
    const { station } = await resolveStation(provider, args.near);
    if (!station.coordinates) {
      throw new UserFacingError(`Für "${station.name}" sind keine Koordinaten bekannt – bitte latitude/longitude angeben.`);
    }
    return { center: station.coordinates, label: station.name, anchor: { ...station, distanceKm: 0 } };
  }
  throw new UserFacingError("Bitte 'near' (Bahnhof) oder 'latitude' und 'longitude' angeben.");
}

function matchesTrain(entry: BoardEntry, train: string): boolean {
  const wanted = trainKey(train);
  if (!wanted) return false;
  const t = entry.train;
  const keys = [t.name, `${t.category}${t.number ?? ""}`, t.line ?? "", `${t.category}${t.line ?? ""}`].map(trainKey);
  if (keys.includes(wanted)) return true;
  return /^\d+$/.test(wanted) && t.number === wanted;
}

/** Finds the user's original train on the origin departure board. */
function findOriginal(
  departures: BoardEntry[],
  plannedDeparture: Date,
  train: string | undefined,
  target: StationTarget,
): BoardEntry | undefined {
  const diff = (e: BoardEntry) => Math.abs(Date.parse(e.plannedTime) - plannedDeparture.getTime());
  const candidates = train
    ? departures.filter((e) => matchesTrain(e, train) && diff(e) <= 90 * 60_000)
    : departures.filter((e) => diff(e) <= 2 * 60_000);
  return candidates.sort(
    (a, b) =>
      diff(a) - diff(b) ||
      Number(findTargetStop(b, target) !== undefined) - Number(findTargetStop(a, target) !== undefined),
  )[0];
}

function describeOriginal(entry: BoardEntry, journey: Journey | undefined, ref: Date, target: StationTarget) {
  const reaches = findTargetStop(entry, target);
  let status: string;
  if (entry.cancelled) status = "fällt aus";
  else if (reaches?.cancelled) status = `Halt in ${reaches.name} entfällt`;
  else if (!entry.realtime) status = "keine Echtzeitdaten";
  else if ((entry.delayMinutes ?? 0) > 0) status = `+${entry.delayMinutes} min Verspätung`;
  else status = "pünktlich";
  return {
    found: true,
    train: entry.train.name,
    status,
    departure: formatBoardEntry(entry, ref, { viaCount: 0 }),
    arrival: journey ? formatJourney(journey, ref).arrival : undefined,
    reachesDestinationDirectly: reaches ? !reaches.cancelled : "nein (Umstieg nötig oder fährt nicht dorthin)",
  };
}

function byArrival(a: Journey, b: Journey): number {
  const aa = a.arrivalTime ? Date.parse(a.arrivalTime) : Infinity;
  const bb = b.arrivalTime ? Date.parse(b.arrivalTime) : Infinity;
  return aa - bb || Date.parse(a.departureTime) - Date.parse(b.departureTime);
}

/** Single-leg journey in one compact object. */
function directSummary(journey: Journey, ref: Date): Record<string, unknown> {
  const leg = journey.legs[0];
  if (!leg) return {};
  const formatted = formatJourney(journey, ref);
  const delay = leg.departure.realtime ? leg.departure.delayMinutes ?? 0 : undefined;
  return compact({
    train: leg.train.name,
    direction: leg.direction,
    departure: formatted.departure,
    departureDelay: delay,
    platform: leg.departure.platform ?? leg.departure.plannedPlatform,
    arrival: formatted.arrival,
    arrivalAt: leg.to.name,
    duration: formatted.duration,
    status: journey.cancelled ? "fällt aus / Halt entfällt" : undefined,
    warnings: leg.warnings,
    messages: leg.messages,
    regionalOnly: journey.regionalOnly ? "Nahverkehr" : undefined,
  });
}
