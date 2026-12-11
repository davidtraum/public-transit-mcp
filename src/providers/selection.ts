/**
 * Automatic provider selection per tool.
 *
 * The `provider` argument of a tool call always wins. Otherwise, when the
 * Transitous provider is configured and DEFAULT_PROVIDER is "auto" (default):
 *
 * - find_connections, find_alternatives: Transitous (own routing); DB as
 *   fallback on errors or timeouts. EVA numbers (DB ids) go to DB directly.
 * - get_departures, get_arrivals: DB if the location resolves well to a DB
 *   station, otherwise (e.g. bus stops) Transitous.
 * - get_station_info, find_direct_connections_nearby: DB.
 * - search_stations, find_nearby_stations: both, merged.
 *
 * Without Transitous every tool uses the default provider, exactly as before.
 */
import { UserFacingError } from "../core/errors";
import type { TransitProvider } from "../core/provider";
import { isStopId, type ResolvedStation, resolveStation } from "../core/stations";
import { queryTokens, tokenize } from "../core/text";
import type { Station } from "../core/types";
import type { ProviderRegistry } from "./index";

export type ToolName =
  | "find_connections"
  | "find_alternatives"
  | "get_departures"
  | "get_arrivals"
  | "get_station_info"
  | "find_direct_connections_nearby"
  | "search_stations"
  | "find_nearby_stations";

/** Which provider answers which tool – shown by list_providers. */
export const SELECTION_RULES: Record<ToolName, string> = {
  find_connections: "transitous (Tür-zu-Tür-Routing); bei Fehler oder Zeitüberschreitung db (Abfahrtstafeln, max. 1 Umstieg)",
  find_alternatives: "transitous; bei Fehler oder Zeitüberschreitung db",
  get_departures: "db, wenn der Ort eindeutig ein DB-Bahnhof ist; sonst (z. B. Bus-/Tramhaltestellen, Adressen) transitous",
  get_arrivals: "wie get_departures",
  get_station_info: "db",
  find_direct_connections_nearby: "db",
  search_stations: "db und transitous zusammengeführt (transitous ergänzt Bus-, Tram- und U-Bahn-Haltestellen)",
  find_nearby_stations: "db und transitous zusammengeführt",
};

/** Role of each provider in the automatic selection – shown by list_providers. */
export const PROVIDER_ROLES: Record<string, string> = {
  db: "Echtzeit-Abfahrts-/Ankunftstafeln an Bahnhöfen, Bahnhofsausstattung und Aufzugsstatus, Direktverbindungen im Umkreis; Ersatz für die Verbindungssuche, wenn Transitous ausfällt.",
  transitous:
    "Verbindungssuche Tür-zu-Tür (beliebig viele Umstiege, Bus/Tram/U-Bahn, Fußwege, Adressen), Abfahrten/Ankünfte an Haltestellen, die kein DB-Bahnhof sind; ergänzt die Haltestellensuche.",
};

export interface JourneyChoice {
  primary: TransitProvider;
  /** Used if the primary provider fails (error or timeout). */
  fallback?: TransitProvider;
  notes: string[];
}

export interface BoardChoice {
  provider: TransitProvider;
  /** The station, if it was already resolved while choosing. */
  resolved?: ResolvedStation;
  notes: string[];
}

const EVA_NUMBER = /^\d{6,9}$/;

export class ProviderSelector {
  constructor(private readonly registry: ProviderRegistry) {}

  /** True if Transitous takes part in the automatic selection. */
  get withTransitous(): boolean {
    return this.registry.automatic && this.registry.isConfigured("transitous");
  }

  private db(): TransitProvider | undefined {
    return this.registry.isConfigured("db") ? this.registry.get("db") : undefined;
  }

  /** find_connections, find_alternatives. */
  journeys(explicit: string | undefined, places: string[]): JourneyChoice {
    if (explicit || !this.withTransitous) return { primary: this.registry.get(explicit), notes: [] };
    const db = this.db();
    if (db && places.some((p) => EVA_NUMBER.test(p.trim()))) {
      return {
        primary: db,
        notes: ["EVA-Nummern kennt nur die DB – für Bus- und Tram-Optionen den Namen statt der Nummer angeben."],
      };
    }
    return { primary: this.registry.get("transitous"), ...(db ? { fallback: db } : {}), notes: [] };
  }

  /** get_departures, get_arrivals: DB for DB stations, Transitous for everything else. */
  async board(explicit: string | undefined, station: string): Promise<BoardChoice> {
    if (explicit || !this.withTransitous) return { provider: this.registry.get(explicit), notes: [] };
    const transitous = this.registry.get("transitous");
    const db = this.db();
    if (!db) return { provider: transitous, notes: [] };
    if (isStopId(db, station)) return { provider: db, notes: [] };
    if (isStopId(transitous, station)) return { provider: transitous, notes: [] };
    try {
      const resolved = await resolveStation(db, station);
      if (resolvesWell(station, resolved.station)) return { provider: db, resolved, notes: [] };
    } catch (error) {
      // "not found" is the normal case for bus stops; anything else is worth a note.
      const notFound = error instanceof UserFacingError && !("status" in error);
      if (!notFound) {
        return { provider: transitous, notes: [`DB-Bahnhofssuche fehlgeschlagen (${message(error)}) – Tafel von Transitous.`] };
      }
    }
    return { provider: transitous, notes: [] };
  }

  /** get_station_info, find_direct_connections_nearby: always DB (unless overridden). */
  dbTool(explicit: string | undefined): TransitProvider {
    if (explicit) return this.registry.get(explicit);
    if (this.registry.automatic && this.registry.isConfigured("db")) return this.registry.get("db");
    return this.registry.get();
  }

  /** search_stations, find_nearby_stations: all providers whose results are merged. */
  stationSearch(explicit: string | undefined): TransitProvider[] {
    if (explicit || !this.withTransitous) return [this.registry.get(explicit)];
    const db = this.db();
    return db ? [db, this.registry.get("transitous")] : [this.registry.get("transitous")];
  }
}

/**
 * True if the DB station is what the user meant: every word of the input
 * (except stopwords) starts a word of the station name, in any order.
 * "Düsseldorf" → "Düsseldorf Hbf" ✓, "Wuppertal Döppersberg" → "Wuppertal Hbf" ✗.
 */
export function resolvesWell(input: string, station: Station): boolean {
  const name = tokenize(station.name);
  const tokens = queryTokens(input);
  return tokens.length > 0 && tokens.every((t) => name.some((n) => n.startsWith(t)));
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
