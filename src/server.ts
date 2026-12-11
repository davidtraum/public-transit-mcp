import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { CfWorkerJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/cfworker";
import { z } from "zod";
import { type ConnectionResult, firstTransitLeg, searchConnections } from "./core/connections";
import { UserFacingError } from "./core/errors";
import { distanceKm, roundKm } from "./core/geo";
import type { Journey } from "./core/journeys";
import { findNearbyDirect } from "./core/nearby";
import type { ProviderContext, TransitProvider } from "./core/provider";
import {
  findTargetStop,
  type ResolvedStation,
  resolveStation,
  resolveTarget,
  type StationTarget,
} from "./core/stations";
import { scoreStationName, tokenize, trainKey } from "./core/text";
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
  type Coordinates,
  REGIONAL_TRANSPORT_TYPES,
  type Station,
  type StationWithDistance,
  TRANSPORT_TYPES,
  type TransportType,
} from "./core/types";
import type { Env } from "./env";
import { ProviderRegistry } from "./providers";
import { type JourneyChoice, PROVIDER_ROLES, ProviderSelector, SELECTION_RULES } from "./providers/selection";
import { compact, formatBoardEntry, formatJourney, formatStation } from "./tools/format";

export { SERVER_NAME, SERVER_VERSION } from "./version";
import { SERVER_NAME, SERVER_VERSION } from "./version";

function instructions(withTransitous: boolean): string {
  const coverage = withTransitous
    ? "Public transport information for Germany (and many other countries): door-to-door journeys with any number of transfers incl. buses, trams, subways and walking (Transitous), plus Deutsche Bahn real-time boards, station facilities and elevator status."
    : "Public transport information for Germany (currently Deutsche Bahn rail data: ICE/IC, RE/RB, S-Bahn – no buses, trams or subways).";
  const connections = withTransitous
    ? 'find_connections (door-to-door; origin/destination may be stations, bus stops or addresses)'
    : "find_connections (direct trains first; one-transfer connections are added when there are few direct ones)";
  return `${coverage}

Which tool to use:
- "When is the next train/bus from A to B?" -> ${connections}.
- "My train X at 16:42 from A to B is late/cancelled – alternatives?" -> find_alternatives.
- "Which station near X / near me has a direct train to Y?" -> find_direct_connections_nearby (accepts a station name or coordinates).
- Departure/arrival boards -> get_departures / get_arrivals (use 'direction' to filter trains that stop at a given station).
- Station facilities, accessibility, elevator status -> get_station_info. Station lookup -> search_stations / find_nearby_stations.

The server picks the data provider per tool automatically; do not pass 'provider' unless the user asks for a specific one. Every response names the provider that answered ('provider') and its data sources ('source') – mention the source when presenting results.

All times are German local time (Europe/Berlin). Station names may be given in plain language ("Köln", "Düsseldorf Hbf", "Frankfurt Flughafen"); responses state which station was used. A city name as destination matches all its stations (e.g. "Köln" also matches "Köln Messe/Deutz"). Answer in the user's language.`;
}

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: true } as const;

const transportTypeEnum = z.enum(TRANSPORT_TYPES as [TransportType, ...TransportType[]]);

const common = {
  provider: z
    .string()
    .optional()
    .describe(
      "Optional override of the data provider ('db' = Deutsche Bahn, 'transitous' = Transitous). Normally omit it: the server picks the right provider per tool (see list_providers).",
    ),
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
    .describe("Only local/regional transport (RE/RB/S-Bahn, U-Bahn, tram, bus), e.g. for travellers with a Deutschlandticket."),
  maxTransfers: z
    .number()
    .int()
    .min(0)
    .max(8)
    .optional()
    .describe("Maximum number of transfers. 0 = direct only. Default: no limit with Transitous routing; the DB fallback supports at most 1."),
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
  // Tokens treat spelling variants as equal, e.g. "Düsseldorf Hbf" = "Düsseldorf Hauptbahnhof".
  if (tokenize(input).join(" ") === tokenize(resolved.station.name).join(" ")) return undefined;
  return { otherMatches: resolved.alternatives.slice(0, 3).map((s) => s.name) };
}

function targetInfo(target: StationTarget): Record<string, unknown> {
  return {
    station: target.station.name,
    ...(resolution(target.query, target) ?? {}),
  };
}

/** Runs a task with the chosen provider and – if it fails – with the fallback provider. */
async function withFallback<T>(
  choice: JourneyChoice,
  task: (provider: TransitProvider) => Promise<T>,
): Promise<{ value: T; provider: TransitProvider; notes: string[] }> {
  try {
    return { value: await task(choice.primary), provider: choice.primary, notes: choice.notes };
  } catch (error) {
    if (!choice.fallback) throw error;
    if (!(error instanceof UserFacingError)) console.error(`${choice.primary.id} failed`, error);
    const reason = error instanceof Error ? error.message : String(error);
    const value = await task(choice.fallback);
    return {
      value,
      provider: choice.fallback,
      notes: [
        ...choice.notes,
        `${choice.primary.name} nicht verfügbar (${reason}) – Ergebnis von ${choice.fallback.name} (aus Abfahrtstafeln: nur Bahn, max. 1 Umstieg).`,
      ],
    };
  }
}

/** Stop ids for a board request; addresses/places are passed as coordinates. */
function boardStopIds(station: Station): string[] {
  const c = station.coordinates;
  return station.kind && c ? [`${c.latitude},${c.longitude}`] : station.stopIds;
}

export function createServer(env: Env, ctx: ProviderContext): McpServer {
  const registry = new ProviderRegistry(env, ctx);
  const select = new ProviderSelector(registry);
  const server = new McpServer(
    { name: SERVER_NAME, version: SERVER_VERSION, title: "Public Transit (ÖPNV)" },
    { instructions: instructions(select.withTransitous), jsonSchemaValidator: new CfWorkerJsonSchemaValidator() },
  );

  // -------------------------------------------------------------------------
  server.registerTool(
    "list_providers",
    {
      title: "List data providers",
      description:
        "Lists the public transport data providers, their roles, coverage and limitations, which provider answers which tool, and the current server time.",
      inputSchema: {},
      annotations: READ_ONLY,
    },
    () =>
      run(async () => ({
        now: describeNow(),
        selection: select.withTransitous
          ? "automatisch je Tool (der Parameter 'provider' überschreibt die Auswahl)"
          : registry.automatic
            ? `automatisch – nur ${registry.defaultId} ist konfiguriert`
            : `fest: ${registry.defaultId} (DEFAULT_PROVIDER)`,
        defaultProvider: registry.defaultId,
        rules: select.withTransitous ? SELECTION_RULES : undefined,
        providers: registry.status().map((status) => {
          let details: Record<string, unknown> = {};
          if (status.configured) {
            const p = registry.get(status.id);
            details = { description: p.description, coverage: p.coverage, attribution: p.attribution, capabilities: p.capabilities };
          }
          return { ...status, role: PROVIDER_ROLES[status.id], ...details };
        }),
      })),
  );

  // -------------------------------------------------------------------------
  server.registerTool(
    "search_stations",
    {
      title: "Search stations",
      description:
        "Finds stations and stops by name (fuzzy, umlaut-insensitive): railway stations and – with Transitous – bus, tram and subway stops. Returns ids, coordinates and station category (1 = largest). Use the returned name in the other tools (an id only together with its provider).",
      inputSchema: {
        query: z.string().min(2).describe("Station name or part of it, e.g. 'Köln', 'Düsseldorf Flughafen', 'Frankfurt Hbf'."),
        limit: z.number().int().min(1).max(20).optional().describe("Maximum number of results (default 5)."),
        provider: common.provider,
      },
      annotations: READ_ONLY,
    },
    (args) =>
      run(async () => {
        const providers = select.stationSearch(args.provider);
        const limit = args.limit ?? 5;
        const results = await Promise.allSettled(providers.map((p) => p.searchStations(args.query, limit)));
        const lists = collect(providers, results);
        // Merged lists show stops only (addresses are for the journey tools), ranked across providers.
        const merged = mergeStations(lists, providers.length > 1);
        if (providers.length > 1) {
          merged.stations.sort(
            (a, b) => scoreStationName(b.name, args.query, b.category) - scoreStationName(a.name, args.query, a.category),
          );
        }
        const stations = merged.stations.slice(0, limit);
        if (stations.length === 0) throw new UserFacingError(`Kein Bahnhof gefunden für "${args.query}".`);
        return {
          stations: stations.map((s) => formatStation(s, { showProvider: providers.length > 1 })),
          ...providerInfo(providers, lists),
          notes: merged.notes,
        };
      }),
  );

  // -------------------------------------------------------------------------
  server.registerTool(
    "find_nearby_stations",
    {
      title: "Find nearby stations",
      description:
        "Lists stations and stops around a location, nearest first: railway stations and – with Transitous – bus, tram and subway stops. Give either a station name ('near') or coordinates. For addresses or places that are not stations, pass approximate latitude/longitude.",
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
        const providers = select.stationSearch(args.provider).filter((p) => p.findNearbyStations);
        if (providers.length === 0) {
          const p = registry.get(args.provider);
          throw new UserFacingError(`Anbieter "${p.name}" unterstützt keine Umkreissuche.`);
        }
        const { center, label } = await resolveCenter(providers, args);
        const radiusKm = args.radius_km ?? 5;
        const limit = args.limit ?? 10;
        const results = await Promise.allSettled(
          providers.map((p) => (p.findNearbyStations as NonNullable<TransitProvider["findNearbyStations"]>)(center, radiusKm, limit)),
        );
        const lists = collect(providers, results);
        const merged = mergeStations(lists, providers.length > 1);
        const stations = (merged.stations as StationWithDistance[]).sort((a, b) => a.distanceKm - b.distanceKm).slice(0, limit);
        return {
          center: label,
          radiusKm,
          stations: stations.map((s) => formatStation(s, { showProvider: providers.length > 1 })),
          ...(stations.length === 0 ? { hint: "Keine Bahnhöfe im Umkreis – radius_km vergrößern." } : {}),
          ...providerInfo(providers, lists),
          notes: merged.notes,
        };
      }),
  );

  // -------------------------------------------------------------------------
  const boardSchema = {
    station: z.string().describe("Station or stop name or id, e.g. 'Düsseldorf Hbf', '8000085' or a bus stop like 'Wuppertal Döppersberg'."),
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
    const choice = await select.board(args.provider, args.station);
    const p = choice.provider;
    const now = new Date();
    const resolved = choice.resolved ?? (await resolveStation(p, args.station));
    const from = parseTimeInput(args.time, now);
    const until = addMinutes(from, args.duration_minutes ?? 60);
    const target = filter ? await resolveTarget(p, filter) : undefined;
    const result = await p.getBoard({
      kind,
      stopIds: boardStopIds(resolved.station),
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
      ...(entries.length === 0 ? { hint: "Keine Fahrten im Zeitfenster – duration_minutes vergrößern oder Filter lockern." } : {}),
      stationMessages: result.messages,
      notes: [...choice.notes, ...(result.truncated ? [`Tafel nur bis ${formatClock(result.coveredUntil)} vollständig.`] : [])],
      provider: p.id,
      source: p.attribution,
    };
  }

  server.registerTool(
    "get_departures",
    {
      title: "Departure board",
      description:
        "Real-time departure board of a station or stop: time, delay, platform (incl. changes), direction, important via stops, cancellations and disruption messages. Railway stations come from Deutsche Bahn, other stops (bus, tram, subway) from Transitous. Use 'direction' to keep only departures that stop at a given station/city later on (e.g. 'Abfahrten in Düsseldorf Richtung Köln').",
      inputSchema: {
        ...boardSchema,
        direction: z
          .string()
          .optional()
          .describe("Only departures that later stop at this station or city, e.g. 'Köln' or 'Essen Hbf'."),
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
        "Real-time arrival board of a station or stop: time, delay, platform, origin, cancellations and disruption messages. Railway stations come from Deutsche Bahn, other stops from Transitous. Use 'coming_from' to keep only arrivals that previously stopped at a given station/city.",
      inputSchema: {
        ...boardSchema,
        coming_from: z.string().optional().describe("Only arrivals that previously stopped at this station or city."),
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
        "Finds the next connections from A to B with real-time data (departure, arrival, duration, platforms, delays, cancellations). With Transitous (default when configured): door-to-door routing with any number of transfers, buses, trams, subways and walking legs; A and B may be stations, stops or addresses. Fallback (Deutsche Bahn boards): direct trains and – if there are few – connections with one transfer. Answers questions like 'Wann fährt der nächste Zug von Düsseldorf nach Köln?'.",
      inputSchema: {
        from: z.string().describe("Origin: station, stop or address, e.g. 'Düsseldorf Hbf'."),
        to: z.string().describe("Destination: station, city, stop or address, e.g. 'Köln' (city) or 'Köln Hbf'."),
        time: common.time,
        limit: z.number().int().min(1).max(10).optional().describe("Number of connections (default 5)."),
        max_transfers: common.maxTransfers,
        window_minutes: z
          .number()
          .int()
          .min(15)
          .max(480)
          .optional()
          .describe("Consider departures within this many minutes after 'time' (default 120)."),
        min_transfer_minutes: z
          .number()
          .int()
          .min(0)
          .max(60)
          .optional()
          .describe("Minimum transfer time (default: realistic transfer times with Transitous, 5 minutes with DB)."),
        regional_only: common.regionalOnly,
        transport_types: common.transportTypes,
        include_walkable_stops: z
          .boolean()
          .optional()
          .describe("DB only: also depart from stop places in walking distance of the origin (default false; Transitous always includes walks)."),
        provider: common.provider,
      },
      annotations: READ_ONLY,
    },
    (args) =>
      run(async () => {
        const now = new Date();
        const departureAfter = parseTimeInput(args.time, now);
        const limit = args.limit ?? 5;
        const { value: plan, provider: p, notes } = await withFallback(
          select.journeys(args.provider, [args.from, args.to]),
          (provider) =>
            searchConnections(provider, {
              from: args.from,
              to: args.to,
              departureAfter,
              windowMinutes: args.window_minutes ?? 120,
              limit,
              maxTransfers: args.max_transfers,
              minTransferMinutes: args.min_transfer_minutes,
              transportTypes: transportTypes(args),
              includeWalkableStops: args.include_walkable_stops ?? false,
              transferSearch: "auto",
            }),
        );
        return {
          from: { station: plan.origin.station.name, ...resolution(args.from, plan.origin) },
          to: targetInfo(plan.target),
          departureAfter: formatDateTime(departureAfter),
          now: describeNow(now),
          connections: plan.journeys.map((j) => formatJourney(j, departureAfter)),
          ...(plan.journeys.length === 0 ? { hint: noConnectionHint(plan, args.max_transfers) } : {}),
          transferStationsChecked: plan.transferStationsChecked,
          notes: [...notes, ...plan.notes],
          provider: p.id,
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
        "Shows the real-time status of a given train or bus (delay, cancellation, platform) and alternative connections from A to B around its departure time, sorted by arrival time. With Transitous the alternatives include buses, trams and any number of transfers. Use when a train is delayed/cancelled or the user asks 'Was ist die Alternative zu …?'.",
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
        max_transfers: common.maxTransfers,
        min_transfer_minutes: z.number().int().min(0).max(60).optional().describe("Default: realistic transfer times with Transitous, 5 minutes with DB."),
        regional_only: common.regionalOnly,
        include_walkable_stops: z
          .boolean()
          .optional()
          .describe("DB only: also consider stop places in walking distance of the origin (default true)."),
        provider: common.provider,
      },
      annotations: READ_ONLY,
    },
    (args) =>
      run(async () => {
        const now = new Date();
        const departure = parseTimeInput(args.departure_time, now);
        const before = args.window_before_minutes ?? 15;
        const limit = args.limit ?? 5;
        const { value, provider: p, notes } = await withFallback(
          select.journeys(args.provider, [args.from, args.to]),
          async (provider) => {
            const plan = await searchConnections(provider, {
              from: args.from,
              to: args.to,
              departureAfter: addMinutes(departure, -before),
              windowMinutes: before + (args.window_after_minutes ?? 120),
              // The board planner filters itself; native routing returns the best options.
              limit: provider.capabilities.journeyPlanning ? Math.min(limit + 5, 15) : 30,
              maxTransfers: args.max_transfers,
              minTransferMinutes: args.min_transfer_minutes,
              transportTypes: transportTypes(args),
              includeWalkableStops: args.include_walkable_stops ?? true,
              transferSearch: "always",
            });
            const departures = plan.departures
              ? { entries: plan.departures, notes: [] }
              : await originDepartures(provider, plan, departure, before, transportTypes(args));
            return { plan, departures };
          },
        );
        const { plan, departures } = value;

        const original = findOriginal(departures.entries, departure, args.train, plan.target);
        const originalJourney = original
          ? plan.journeys.find((j) => firstTransitLeg(j)?.journeyId === original.journeyId)
          : undefined;
        const earliestUseful = now.getTime() - 60_000;
        const alternatives = plan.journeys
          .filter((j) => j !== originalJourney && !j.cancelled && Date.parse(j.departureTime) >= earliestUseful)
          .filter((j) => !original || firstTransitLeg(j)?.journeyId !== original.journeyId)
          .sort(byArrival)
          .slice(0, limit);

        return {
          from: { station: plan.origin.station.name, ...resolution(args.from, plan.origin) },
          to: targetInfo(plan.target),
          now: describeNow(now),
          original: original
            ? describeOriginal(original, originalJourney, departure, plan.target)
            : {
                found: false,
                hint: `Kein Zug${args.train ? ` "${args.train}"` : ""} mit Abfahrt um ${formatClock(departure)} in ${plan.origin.station.name} gefunden – Alternativen werden trotzdem angezeigt.`,
              },
          alternatives: alternatives.map((j) => formatJourney(j, departure)),
          ...(alternatives.length === 0 ? { hint: "Keine Alternativen im Zeitfenster – window_after_minutes vergrößern." } : {}),
          transferStationsChecked: plan.transferStationsChecked,
          notes: [...notes, ...departures.notes, ...plan.notes],
          provider: p.id,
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
        "Checks all railway stations around a location for direct trains (no transfer) to a destination and lists them with distance, next departures and arrival times (Deutsche Bahn data). Answers 'Welcher Bahnhof in der Nähe fährt ohne Umstieg nach XY?'. Give 'near' (station name) or latitude/longitude (for addresses/places, use approximate coordinates).",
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
        const p = select.dbTool(args.provider);
        if (p.capabilities.maxStopsPerBoard < 2) {
          throw new UserFacingError(
            `find_direct_connections_nearby ist mit "${p.name}" nicht verfügbar (bräuchte eine Anfrage pro Station). Ohne 'provider' aufrufen oder find_connections nutzen.`,
          );
        }
        const now = new Date();
        const [{ center, label, anchor }, target] = await Promise.all([resolveCenter([p], args), resolveTarget(p, args.to)]);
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
          provider: p.id,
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
        "Railway station details (Deutsche Bahn): address, services (travel centre, lockers, toilets, parking, WiFi, DB Lounge …), opening hours, step-free access, mobility service, and the live status of elevators and escalators.",
      inputSchema: {
        station: z.string().describe("Station name or id."),
        provider: common.provider,
      },
      annotations: READ_ONLY,
    },
    (args) =>
      run(async () => {
        const p = select.dbTool(args.provider);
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
          provider: p.id,
          source: p.attribution,
        };
      }),
  );

  return server;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Resolves 'near' or latitude/longitude, trying the providers in order (e.g. DB, then Transitous for bus stops). */
async function resolveCenter(
  providers: TransitProvider[],
  args: { near?: string; latitude?: number; longitude?: number },
): Promise<{ center: Coordinates; label: string; anchor?: StationWithDistance }> {
  if (args.latitude !== undefined && args.longitude !== undefined) {
    return {
      center: { latitude: args.latitude, longitude: args.longitude },
      label: `${args.latitude.toFixed(4)}, ${args.longitude.toFixed(4)}`,
      anchor: undefined,
    };
  }
  if (args.near) {
    let lastError: unknown;
    for (const provider of providers) {
      try {
        const { station } = await resolveStation(provider, args.near);
        if (!station.coordinates) {
          throw new UserFacingError(`Für "${station.name}" sind keine Koordinaten bekannt – bitte latitude/longitude angeben.`);
        }
        // With several providers the first one must match the input well, otherwise ask the next one.
        if (providers.length > 1 && provider !== providers[providers.length - 1] && !nameFits(args.near, station)) continue;
        return { center: station.coordinates, label: station.name, anchor: { ...station, distanceKm: 0 } };
      } catch (error) {
        lastError = error;
      }
    }
    throw lastError ?? new UserFacingError(`Kein Ort gefunden für "${args.near}".`);
  }
  throw new UserFacingError("Bitte 'near' (Bahnhof) oder 'latitude' und 'longitude' angeben.");
}

function nameFits(input: string, station: Station): boolean {
  const name = tokenize(station.name);
  return tokenize(input).every((t) => name.some((n) => n.startsWith(t)));
}

type ProviderList = { provider: TransitProvider; stations: Station[] };

type ProviderLists = ProviderList[] & { failed: Array<{ provider: TransitProvider; error: unknown }> };

/** Splits settled results into lists and failures; throws if every provider failed. */
function collect(providers: TransitProvider[], results: PromiseSettledResult<Station[]>[]): ProviderLists {
  const lists: ProviderList[] = [];
  const failed: ProviderLists["failed"] = [];
  results.forEach((r, i) => {
    const provider = providers[i] as TransitProvider;
    if (r.status === "fulfilled") lists.push({ provider, stations: r.value });
    else failed.push({ provider, error: r.reason });
  });
  if (lists.length === 0 && failed[0]) throw failed[0].error;
  return Object.assign(lists, { failed });
}

/**
 * Merges the station lists of several providers. A stop that another
 * provider already listed (same name, less than 1 km apart) is dropped; the
 * kept entry remembers the other id. With `stopsOnly`, addresses are dropped.
 */
function mergeStations(lists: ProviderLists, stopsOnly: boolean) {
  const stations: Station[] = [];
  for (const { provider, stations: list } of lists) {
    for (const station of list) {
      if (stopsOnly && station.kind) continue;
      const key = tokenize(station.name).join(" ");
      const duplicate = stations.find(
        (s) =>
          s.providerId !== station.providerId &&
          tokenize(s.name).join(" ") === key &&
          (!s.coordinates || !station.coordinates || distanceKm(s.coordinates, station.coordinates) < 1),
      );
      if (duplicate) {
        duplicate.extra = { ...duplicate.extra, [`${provider.id}Id`]: station.id };
        continue;
      }
      stations.push({ ...station });
    }
  }
  const notes = lists.failed.map(
    (e) => `${e.provider.name} nicht verfügbar (${e.error instanceof Error ? e.error.message : String(e.error)}) – Liste unvollständig.`,
  );
  return { stations, notes };
}

function providerInfo(providers: TransitProvider[], lists: ProviderList[]): Record<string, unknown> {
  const answered = lists.map((l) => l.provider);
  if (providers.length === 1) {
    const p = providers[0] as TransitProvider;
    return { provider: p.id, source: p.attribution };
  }
  return { providers: answered.map((p) => p.id), source: answered.map((p) => p.attribution) };
}

function noConnectionHint(plan: ConnectionResult, maxTransfers: number | undefined): string {
  if (plan.native) {
    return "Keine Verbindung im Zeitfenster gefunden. Größeres window_minutes, andere Uhrzeit oder weniger Filter versuchen.";
  }
  return maxTransfers === 0
    ? "Keine Direktverbindung im Zeitfenster. Mit max_transfers=1 oder größerem window_minutes erneut versuchen."
    : "Keine Verbindung gefunden (max. 1 Umstieg, nur Schienenverkehr). Größeres window_minutes, anderen Zielbahnhof oder find_direct_connections_nearby versuchen.";
}

/** Departure board around the original departure (native routing has no board of its own). */
async function originDepartures(
  provider: TransitProvider,
  plan: ConnectionResult,
  departure: Date,
  before: number,
  types: TransportType[] | undefined,
): Promise<{ entries: BoardEntry[]; notes: string[] }> {
  try {
    const board = await provider.getBoard({
      kind: "departures",
      stopIds: boardStopIds(plan.origin.station),
      from: addMinutes(departure, -before),
      until: addMinutes(departure, 60),
      transportTypes: types,
      allStops: true,
      maxRequests: 1,
    });
    return { entries: board.entries, notes: [] };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return { entries: [], notes: [`Abfahrtstafel nicht abrufbar (${reason}) – Status des ursprünglichen Zugs unbekannt.`] };
  }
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
