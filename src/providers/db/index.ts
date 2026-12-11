import { layered, memo, peek } from "../../core/cache";
import { UpstreamApiError, UserFacingError } from "../../core/errors";
import { distanceKm } from "../../core/geo";
import type { ProviderContext, ProviderFactory, TransitProvider } from "../../core/provider";
import { primarySearchTerm } from "../../core/text";
import type {
  Board,
  BoardEntry,
  BoardQuery,
  Coordinates,
  Station,
  StationDetails,
  StationWithDistance,
  TransportType,
} from "../../core/types";
import type { Env } from "../../env";
import { DbApiClient } from "./client";
import { type FastaStation, mapFacility } from "./fasta";
import {
  type ArrivalBoardResponse,
  buildBoardRequest,
  buildLookup,
  type DepartureBoardResponse,
  MAX_STOP_PLACES,
  MAX_WINDOW_MINUTES,
  mapBoardEntry,
  mapBoardMessages,
} from "./openboards";
import {
  decodeIndex,
  encodeIndex,
  type IndexedStation,
  rankStations,
  searchIndex,
  type StadaStationQuery,
  stadaFacts,
  stadaToStation,
} from "./stada";

const INDEX_KEY = "db:stada:station-index:v1";
const INDEX_TTL_SECONDS = 24 * 60 * 60;
const LOOKUP_TTL_SECONDS = 6 * 60 * 60;
const RIS_ACCEPT = "application/vnd.de.db.ris+json, application/json";

/** Via stops requested when the full stop sequence is needed (lowered automatically if rejected). */
let fullViaStops = 100;
/** Via stops requested for plain board display. */
const DISPLAY_VIA_STOPS = 5;

export interface DbProviderOptions {
  client: DbApiClient;
  ctx: ProviderContext;
  language?: "deu" | "eng";
  kv?: KVNamespace;
}

const isDefined = <T>(value: T | undefined): value is T => value !== undefined;

/**
 * Deutsche Bahn via the DB API Marketplace:
 * OpenBoards (real-time departures/arrivals), StaDa (station master data) and
 * FaSta (elevator/escalator status).
 */
export class DbProvider implements TransitProvider {
  readonly id = "db";
  readonly name = "Deutsche Bahn";
  readonly description =
    "Deutsche Bahn via DB API Marketplace: OpenBoards (Echtzeit-Abfahrten/-Ankünfte inkl. Gleis, Verspätung, Ausfälle, Störungsmeldungen), StaDa (Stationsdaten) und FaSta (Aufzüge/Rolltreppen).";
  readonly coverage =
    "Bahnhöfe in Deutschland. Nur Schienenverkehr (ICE/IC/EC, IRE/RE/RB, S-Bahn) – keine Busse, U-Bahnen oder Straßenbahnen. Abfragen bis zu 30 Tage in die Vergangenheit.";
  readonly attribution = "Daten: Deutsche Bahn AG / DB InfraGO AG (Stationsdaten unter CC BY 4.0)";
  readonly capabilities = {
    stationSearch: true,
    nearbyStations: true,
    departures: true,
    arrivals: true,
    stationDetails: true,
    facilityStatus: true,
    journeyPlanning: false,
    addresses: false,
    maxStopsPerBoard: MAX_STOP_PLACES,
  };

  private readonly client: DbApiClient;
  private readonly ctx: ProviderContext;
  private readonly language: "deu" | "eng";
  private readonly kv?: KVNamespace;

  constructor(options: DbProviderOptions) {
    this.client = options.client;
    this.ctx = options.ctx;
    this.language = options.language ?? "deu";
    this.kv = options.kv;
  }

  // -------------------------------------------------------------------------
  // Stations
  // -------------------------------------------------------------------------

  async searchStations(query: string, limit: number): Promise<Station[]> {
    const index = peek<IndexedStation[]>(INDEX_KEY);
    if (index) return searchIndex(index, query, limit);

    const term = primarySearchTerm(query);
    if (term) {
      const stations = await memo(`db:search:${term}`, LOOKUP_TTL_SECONDS, async () => {
        const response = await this.client.get<StadaStationQuery>("stada", "/stations", {
          query: { searchstring: `*${term}*`, limit: 100 },
          allowNotFound: true,
        });
        return (response?.result ?? []).map(stadaToStation).filter(isDefined);
      });
      const ranked = rankStations(stations, query, limit);
      if (ranked.length > 0) return ranked;
    }
    // Fallback for spelling variants the upstream search does not know (e.g. "Koeln").
    return searchIndex(await this.loadIndex(), query, limit);
  }

  async getStation(id: string): Promise<Station | undefined> {
    const index = peek<IndexedStation[]>(INDEX_KEY);
    const indexed = index?.find(
      (s) => s.station.stopIds.includes(id) || String(s.station.extra?.stadaNumber) === id,
    );
    if (indexed) return indexed.station;

    return memo(`db:station:${id}`, LOOKUP_TTL_SECONDS, async () => {
      // EVA numbers have 6+ digits, StaDa station numbers fewer.
      const response =
        id.length >= 6
          ? await this.client.get<StadaStationQuery>("stada", "/stations", {
              query: { eva: id },
              allowNotFound: true,
            })
          : await this.client.get<StadaStationQuery>("stada", `/stations/${id}`, { allowNotFound: true });
      const first = response?.result?.[0];
      return first ? stadaToStation(first) : undefined;
    });
  }

  async findNearbyStations(center: Coordinates, radiusKm: number, limit: number): Promise<StationWithDistance[]> {
    const index = await this.loadIndex();
    return index
      .filter((s) => s.station.coordinates)
      .map((s) => ({ ...s.station, distanceKm: distanceKm(center, s.station.coordinates as Coordinates) }))
      .filter((s) => s.distanceKm <= radiusKm)
      .sort((a, b) => a.distanceKm - b.distanceKm)
      .slice(0, limit);
  }

  /**
   * All stations with coordinates (~5,400). Downloaded once from StaDa and
   * cached for 24h (memory, Cache API and optionally KV).
   */
  private loadIndex(): Promise<IndexedStation[]> {
    return layered(
      { key: INDEX_KEY, ttlSeconds: INDEX_TTL_SECONDS, kv: this.kv, ctx: this.ctx },
      async () => {
        const response = await this.client.get<StadaStationQuery>("stada", "/stations", {
          query: { category: "1-7", limit: 10000 },
        });
        return encodeIndex((response.result ?? []).map(stadaToStation).filter(isDefined));
      },
      decodeIndex,
    );
  }

  async getStationDetails(station: Station): Promise<StationDetails> {
    let stadaNumber = station.extra?.stadaNumber;
    if (stadaNumber === undefined) stadaNumber = (await this.getStation(station.id))?.extra?.stadaNumber;
    if (stadaNumber === undefined) {
      throw new UserFacingError(`Für "${station.name}" sind keine Stationsdaten (StaDa) vorhanden.`);
    }

    const [stada, fasta] = await Promise.allSettled([
      this.client.get<StadaStationQuery>("stada", `/stations/${stadaNumber}`),
      this.client.get<FastaStation>("fasta", `/stations/${stadaNumber}`, { allowNotFound: true }),
    ]);

    const warnings: string[] = [];
    let facts: Record<string, unknown> = {};
    const stadaStation = stada.status === "fulfilled" ? stada.value.result?.[0] : undefined;
    if (stadaStation) facts = stadaFacts(stadaStation);
    else warnings.push(`Stationsdaten (StaDa) nicht verfügbar${reason(stada)}`);

    let facilities;
    if (fasta.status === "fulfilled") facilities = (fasta.value?.facilities ?? []).map(mapFacility);
    else warnings.push(`Aufzugs-/Rolltreppenstatus (FaSta) nicht verfügbar${reason(fasta)}`);

    return { station, facts, ...(facilities ? { facilities } : {}), warnings };
  }

  // -------------------------------------------------------------------------
  // Boards
  // -------------------------------------------------------------------------

  async getBoard(query: BoardQuery): Promise<Board> {
    const stopIds = [...new Set(query.stopIds)].slice(0, MAX_STOP_PLACES);
    if (stopIds.length === 0) throw new UserFacingError("Keine Haltestelle für die Abfrage angegeben.");
    if (query.transportTypes && query.transportTypes.length > 0) {
      // OpenBoards knows no long-distance buses or cable cars: drop them from the filter.
      const transportTypes = query.transportTypes.filter((t) => !NON_RAIL_BOARD_TYPES.has(t));
      if (transportTypes.length === 0) return emptyBoard(query, stopIds);
      query = { ...query, transportTypes };
    }

    const maxRequests = Math.max(1, query.maxRequests ?? 2);
    const end = query.until.getTime();
    let cursor = query.from.getTime();
    let coveredUntil = cursor;
    let requests = 0;
    const entries = new Map<string, BoardEntry>();
    const stops = new Map<string, string>();
    const messages = new Set<string>();

    while (cursor < end && requests < maxRequests) {
      const windowEnd = Math.min(end, cursor + MAX_WINDOW_MINUTES * 60_000);
      const response = await this.fetchBoard(query, stopIds, new Date(cursor), new Date(windowEnd));
      requests += 1;

      const lookup = buildLookup(response, this.language);
      const items =
        query.kind === "departures"
          ? (response as DepartureBoardResponse).departures
          : (response as ArrivalBoardResponse).arrivals;
      const latestByType = new Map<string, number>();
      for (const item of items ?? []) {
        const entry = mapBoardEntry(query.kind === "departures" ? "departure" : "arrival", item, lookup);
        entries.set(`${entry.journeyId}|${entry.stop.id}`, entry);
        const time = Date.parse(entry.time);
        const type = item.transport.type;
        latestByType.set(type, Math.max(latestByType.get(type) ?? 0, time));
      }
      for (const id of response.meta?.consideredStopPlaces ?? stopIds) {
        stops.set(id, lookup.stopNames.get(id) ?? stops.get(id) ?? id);
      }
      for (const message of mapBoardMessages(response, lookup)) messages.add(message);

      // If a transport type was cut off at 50 entries, the board is only complete
      // up to the last returned entry of that type: continue from there.
      let reached = windowEnd;
      for (const type of response.meta?.truncatedTransportTypes ?? []) {
        const latest = latestByType.get(type);
        if (latest !== undefined) reached = Math.min(reached, latest);
      }
      if (reached <= cursor) break;
      coveredUntil = reached;
      cursor = reached;
    }

    const sorted = [...entries.values()].sort((a, b) => Date.parse(a.time) - Date.parse(b.time));
    return {
      kind: query.kind,
      entries: sorted,
      stops: [...stops.entries()].map(([id, name]) => ({ id, name })),
      coveredUntil: new Date(coveredUntil).toISOString(),
      truncated: coveredUntil < end,
      messages: [...messages],
    };
  }

  private async fetchBoard(
    query: BoardQuery,
    stopIds: string[],
    from: Date,
    until: Date,
  ): Promise<DepartureBoardResponse | ArrivalBoardResponse> {
    const viaStops = query.allStops ? fullViaStops : DISPLAY_VIA_STOPS;
    const body = buildBoardRequest(query, stopIds, from, until, viaStops, this.language);
    try {
      return await this.client.post<DepartureBoardResponse | ArrivalBoardResponse>(
        "openBoards",
        query.kind === "departures" ? "/departures" : "/arrivals",
        body,
        { accept: RIS_ACCEPT },
      );
    } catch (error) {
      if (error instanceof UpstreamApiError) {
        // Be defensive about an undocumented upper limit for maxViaStops.
        if (error.status === 400 && viaStops > 30) {
          fullViaStops = 30;
          return this.fetchBoard(query, stopIds, from, until);
        }
        if (error.status === 404) {
          throw new UserFacingError(
            `OpenBoards kennt die Haltestelle(n) ${stopIds.join(", ")} nicht (nur Bahnhaltestellen in Deutschland).`,
          );
        }
      }
      throw error;
    }
  }
}

/** Transport types that OpenBoards does not know. */
const NON_RAIL_BOARD_TYPES = new Set<TransportType>(["COACH", "CABLE_CAR"]);

function emptyBoard(query: BoardQuery, stopIds: string[]): Board {
  return {
    kind: query.kind,
    entries: [],
    stops: stopIds.map((id) => ({ id, name: id })),
    coveredUntil: query.until.toISOString(),
    truncated: false,
    messages: [],
  };
}

function reason(result: PromiseSettledResult<unknown>): string {
  return result.status === "rejected" && result.reason instanceof Error ? `: ${result.reason.message}` : "";
}

export const dbProviderFactory: ProviderFactory<Env> = {
  id: "db",
  name: "Deutsche Bahn",
  missingConfig(env) {
    const missing: string[] = [];
    if (!env.DB_CLIENT_ID) missing.push("DB_CLIENT_ID");
    if (!env.DB_API_KEY) missing.push("DB_API_KEY");
    return missing;
  },
  create(env, ctx) {
    return new DbProvider({
      client: new DbApiClient({
        clientId: env.DB_CLIENT_ID ?? "",
        apiKey: env.DB_API_KEY ?? "",
        baseUrl: env.DB_API_BASE_URL || undefined,
      }),
      ctx,
      language: env.RESPONSE_LANGUAGE === "eng" ? "eng" : "deu",
      kv: env.TRANSIT_CACHE,
    });
  },
};
