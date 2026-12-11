import { UpstreamApiError, UserFacingError } from "../../core/errors";
import { distanceKm, roundKm } from "../../core/geo";
import type {
  JourneyRequest,
  JourneyResponse,
  ProviderContext,
  ProviderFactory,
  TransitProvider,
} from "../../core/provider";
import { nameMatchesTokens, queryTokens, scoreStationName } from "../../core/text";
import { formatDuration, toApiTime } from "../../core/time";
import type { Board, BoardQuery, Coordinates, Station, StationWithDistance } from "../../core/types";
import type { Env } from "../../env";
import { TransitousClient } from "./client";
import {
  alertTexts,
  defaultArea,
  type GeocodeResponse,
  type MapStopsResponse,
  mapItinerary,
  mapStopTime,
  type Match,
  matchToStation,
  nameKey,
  type Place,
  type PlanResponse,
  placeId,
  placeToStation,
  sameStation,
  type StopInfoResponse,
  type StoptimesResponse,
  toModes,
} from "./mapping";

/** Cache lifetimes: stop data changes rarely, real-time data often. */
const TTL = { geocode: 24 * 60 * 60, stop: 24 * 60 * 60, nearby: 24 * 60 * 60, stoptimes: 30, plan: 60 };
/** /plan may take a while for long distances; geocoding should be fast. */
const TIMEOUT_MS = { plan: 15_000, stoptimes: 10_000, geocode: 8_000 };
/** Longest /plan search window; longer windows cost Transitous a lot of computing time. */
const MAX_SEARCH_WINDOW_MINUTES = 4 * 60;
/** Stops within this radius count as one station when walkable stops are requested. */
const WALKABLE_RADIUS_METERS = 300;
/** Stop ids look like "<dataset tag>_<GTFS stop_id>", e.g. "de-DELFI_de:05124:11104". */
const STOP_ID_PATTERN = /^[A-Za-z0-9][\w.-]*_\S+$/;
const COORDINATES_PATTERN = /^-?\d{1,2}(\.\d+)?,-?\d{1,3}(\.\d+)?$/;

export const TRANSITOUS_SOURCES_URL = "https://transitous.org/sources/";

export interface TransitousProviderOptions {
  client: TransitousClient;
  language?: "deu" | "eng";
}

/**
 * Transitous (https://transitous.org): community-run MOTIS 2 instance with
 * door-to-door routing on the nationwide German timetable (DELFI, incl. buses
 * and trams) plus real-time data.
 */
export class TransitousProvider implements TransitProvider {
  readonly id = "transitous";
  readonly name = "Transitous";
  readonly description =
    "Transitous (https://transitous.org): offene, von Freiwilligen betriebene MOTIS-2-API. Tür-zu-Tür-Routing mit beliebig vielen Umstiegen und Fußwegen, Abfahrten/Ankünfte an allen Haltestellen, Haltestellen- und Adresssuche.";
  readonly coverage =
    "Ganz Deutschland mit Bus, Straßenbahn, U-Bahn, S-Bahn, Regional- und Fernverkehr (bundesweiter DELFI-Fahrplan) sowie viele weitere Länder. Echtzeitdaten für DB-Züge und einige Regionen (z. B. VBB, VBN, KVV), sonst Sollfahrplan. Keine Bahnhofsausstattung und kein Aufzugsstatus.";
  readonly attribution = `Daten: Transitous (https://transitous.org) – Quellen und Lizenzen: ${TRANSITOUS_SOURCES_URL} · Kartendaten © OpenStreetMap-Mitwirkende (https://www.openstreetmap.org/copyright)`;
  readonly capabilities = {
    stationSearch: true,
    nearbyStations: true,
    departures: true,
    arrivals: true,
    stationDetails: false,
    facilityStatus: false,
    journeyPlanning: true,
    addresses: true,
    maxStopsPerBoard: 1,
  };

  private readonly client: TransitousClient;
  private readonly language: string;

  constructor(options: TransitousProviderOptions) {
    this.client = options.client;
    this.language = options.language === "eng" ? "en" : "de";
  }

  isStopId(input: string): boolean {
    return STOP_ID_PATTERN.test(input) || COORDINATES_PATTERN.test(input);
  }

  // -------------------------------------------------------------------------
  // Stops and places
  // -------------------------------------------------------------------------

  /**
   * Stops, addresses and places matching the query. Stops whose name matches
   * the query come first (so "Köln" means Köln Hbf, not the city centre);
   * otherwise the geocoder's own ranking is kept (addresses, POIs).
   */
  async searchStations(query: string, limit: number): Promise<Station[]> {
    const matches = await this.client.get<GeocodeResponse>(
      "v1/geocode",
      { text: query, language: [this.language], numResults: Math.min(Math.max(limit * 2, 10), 20) },
      { ttlSeconds: TTL.geocode, timeoutMs: TIMEOUT_MS.geocode },
    );
    return withoutDuplicates(rankMatches(matches, query))
      .slice(0, limit)
      .map((m) => matchToStation(m, this.id));
  }

  async getStation(id: string): Promise<Station | undefined> {
    if (COORDINATES_PATTERN.test(id)) {
      const [latitude, longitude] = id.split(",").map(Number) as [number, number];
      return { id, name: id, stopIds: [id], coordinates: { latitude, longitude }, providerId: this.id, kind: "place" };
    }
    if (!STOP_ID_PATTERN.test(id)) return undefined;
    try {
      const response = await this.client.get<StopInfoResponse>(
        "v6/stop",
        { stopId: id, language: [this.language] },
        { ttlSeconds: TTL.stop, timeoutMs: TIMEOUT_MS.geocode },
      );
      return { ...placeToStation(response.place, this.id), id, stopIds: [id] };
    } catch (error) {
      if (error instanceof UpstreamApiError && [400, 404, 422].includes(error.status)) return undefined;
      throw error;
    }
  }

  /**
   * Stops around a coordinate from /map/stops (bounding box). Starts with a
   * small box and widens it once if it holds fewer stops than requested.
   */
  async findNearbyStations(center: Coordinates, radiusKm: number, limit: number): Promise<StationWithDistance[]> {
    let stations: StationWithDistance[] = [];
    for (const boxKm of unique([Math.min(radiusKm, 1.5), Math.min(radiusKm, 10)])) {
      stations = await this.stopsInBox(center, boxKm);
      if (stations.filter((s) => s.distanceKm <= radiusKm).length >= limit) break;
    }
    return stations
      .filter((s) => s.distanceKm <= radiusKm)
      .sort((a, b) => a.distanceKm - b.distanceKm)
      .slice(0, limit);
  }

  private async stopsInBox(center: Coordinates, halfSizeKm: number): Promise<StationWithDistance[]> {
    const dLat = halfSizeKm / 111.32;
    const dLon = halfSizeKm / (111.32 * Math.cos((center.latitude * Math.PI) / 180));
    const coord = (lat: number, lon: number) => `${lat.toFixed(5)},${lon.toFixed(5)}`;
    const places = await this.client.get<MapStopsResponse>(
      "v6/map/stops",
      {
        min: coord(center.latitude - dLat, center.longitude - dLon),
        max: coord(center.latitude + dLat, center.longitude + dLon),
        language: [this.language],
      },
      { ttlSeconds: TTL.nearby, timeoutMs: TIMEOUT_MS.geocode },
    );
    return groupStops(places).map((place) => {
      const station = placeToStation(place, this.id);
      return { ...station, distanceKm: distanceKm(center, station.coordinates as Coordinates) };
    });
  }

  // -------------------------------------------------------------------------
  // Boards
  // -------------------------------------------------------------------------

  async getBoard(query: BoardQuery): Promise<Board> {
    const stopId = query.stopIds[0];
    if (!stopId) throw new UserFacingError("Keine Haltestelle für die Abfrage angegeben.");
    const byCoordinates = COORDINATES_PATTERN.test(stopId);
    const response = await this.client.get<StoptimesResponse>(
      "v6/stoptimes",
      {
        ...(byCoordinates ? { center: stopId, radius: WALKABLE_RADIUS_METERS } : { stopId }),
        ...(!byCoordinates && query.includeWalkableStops ? { radius: WALKABLE_RADIUS_METERS } : {}),
        time: apiMinute(query.from),
        arriveBy: query.kind === "arrivals",
        direction: "LATER",
        window: Math.max(60, Math.round((query.until.getTime() - query.from.getTime()) / 1000)),
        n: 3,
        mode: toModes(query.transportTypes),
        fetchStops: query.allStops || undefined,
        language: [this.language],
      },
      { ttlSeconds: TTL.stoptimes, timeoutMs: TIMEOUT_MS.stoptimes },
    );
    const kind = query.kind === "departures" ? "departure" : "arrival";
    const from = query.from.getTime();
    const until = query.until.getTime();
    const entries = response.stopTimes
      .map((st) => mapStopTime(kind, st))
      .filter((e) => {
        const time = Date.parse(e.time);
        return time >= from - 60_000 && time <= until;
      })
      .filter((e) => !query.transportTypes || query.transportTypes.includes(e.train.type))
      .sort((a, b) => Date.parse(a.time) - Date.parse(b.time));
    return {
      kind: query.kind,
      entries,
      stops: [{ id: placeId(response.place), name: response.place.name }],
      coveredUntil: query.until.toISOString(),
      truncated: false,
      messages: alertTexts(response.place.alerts),
    };
  }

  // -------------------------------------------------------------------------
  // Journeys
  // -------------------------------------------------------------------------

  async planJourneys(request: JourneyRequest): Promise<JourneyResponse> {
    const notes: string[] = [];
    const window = Math.min(request.windowMinutes, MAX_SEARCH_WINDOW_MINUTES);
    if (window < request.windowMinutes) notes.push(`Suchfenster auf ${formatDuration(window)} begrenzt.`);
    const response = await this.client.get<PlanResponse>(
      "v6/plan",
      {
        fromPlace: placeParam(request.origin),
        toPlace: placeParam(request.destination),
        time: apiMinute(request.departureAfter),
        arriveBy: false,
        timetableView: true,
        searchWindow: window * 60,
        numItineraries: Math.max(1, Math.min(request.limit, 20)),
        maxTransfers: request.maxTransfers,
        minTransferTime: request.minTransferMinutes,
        transitModes: toModes(request.transportTypes),
        // No polylines or turn-by-turn instructions: much smaller responses.
        detailedLegs: false,
        detailedTransfers: false,
        language: [this.language],
      },
      { ttlSeconds: TTL.plan, timeoutMs: TIMEOUT_MS.plan },
    );

    const wanted = request.transportTypes;
    const journeys = response.itineraries
      .map(mapItinerary)
      // GTFS route types are coarser than our transport types: check them again.
      .filter((j) => !wanted || j.legs.every((l) => l.walk || wanted.includes(l.train.type)))
      .sort(
        (a, b) =>
          Date.parse(a.departureTime) - Date.parse(b.departureTime) ||
          Date.parse(a.arrivalTime ?? "") - Date.parse(b.arrivalTime ?? ""),
      );

    const walk = response.direct.find((d) => d.legs.every((l) => l.mode === "WALK"));
    if (walk) {
      const meters = walk.legs.reduce((sum, l) => sum + (l.distance ?? 0), 0);
      notes.push(
        `Zu Fuß: ${formatDuration(Math.round(walk.duration / 60))}${meters > 0 ? ` (ca. ${roundKm(meters / 1000)} km)` : ""}.`,
      );
    }
    return { journeys, notes };
  }
}

/** Request time rounded down to the minute, so that "now" queries within a minute share the cache. */
function apiMinute(date: Date): string {
  return toApiTime(new Date(Math.floor(date.getTime() / 60_000) * 60_000));
}

/** /plan accepts a stop id or "lat,lon". */
function placeParam(station: Station): string {
  if (station.kind || !station.id) {
    const c = station.coordinates;
    if (!c) throw new UserFacingError(`Für "${station.name}" sind keine Koordinaten bekannt.`);
    return `${c.latitude},${c.longitude}`;
  }
  return station.id;
}

/** Matches with the query tokens in their name first (stops before places), then the geocoder's order. */
function rankMatches(matches: Match[], query: string): Match[] {
  const tokens = queryTokens(query);
  const names = (m: Match) => {
    const area = defaultArea(m);
    return area && !m.name.includes(area) ? [m.name, `${area} ${m.name}`] : [m.name];
  };
  const ranked = matches.map((match, index) => {
    const candidates = names(match);
    const matchesTokens = candidates.some((n) => nameMatchesTokens(n, tokens));
    const score =
      Math.max(...candidates.map((n) => scoreStationName(n, query))) +
      (match.importance ?? 0) * 20 +
      (match.country === undefined || match.country === "DE" ? 5 : 0);
    return { match, index, group: matchesTokens ? (match.type === "STOP" ? 0 : 1) : 2, score };
  });
  return ranked
    .sort((a, b) => a.group - b.group || (a.group < 2 ? b.score - a.score : 0) || a.index - b.index)
    .map((r) => r.match);
}

/**
 * One entry per station: platforms, bus bays and stop groups of the same
 * station (same station key, or same name close by) are merged. The stop
 * group ("…_G") or the shortest id represents them, with the union of modes.
 */
function groupStops(places: Place[]): Place[] {
  const groups: Array<{ members: Place[]; key: string; name: string }> = [];
  for (const place of places) {
    const key = placeId(place);
    const name = nameKey(place.name);
    const group = groups.find(
      (g) => g.key === key || (g.name === name && g.members.some((m) => sameStation(m, place))),
    );
    if (group) group.members.push(place);
    else groups.push({ members: [place], key, name });
  }
  return groups.map(({ members }) => {
    const representative = [...members].sort(
      (a, b) =>
        Number(!a.stopId?.endsWith("_G")) - Number(!b.stopId?.endsWith("_G")) ||
        Number(Boolean(a.parentId)) - Number(Boolean(b.parentId)) ||
        (a.stopId?.length ?? 0) - (b.stopId?.length ?? 0),
    )[0] as Place;
    const modes = unique(members.flatMap((m) => m.modes ?? []));
    return { ...representative, ...(modes.length > 0 ? { modes } : {}) };
  });
}

/**
 * Drops geocoder matches that repeat a better-ranked one: the same stop from
 * another dataset, or a place (parking, bike stand, building) of a station
 * already listed.
 */
function withoutDuplicates(matches: Match[]): Match[] {
  const kept: Match[] = [];
  const near = (a: Match, b: Match) => distanceKm({ latitude: a.lat, longitude: a.lon }, { latitude: b.lat, longitude: b.lon }) < 0.5;
  for (const match of matches) {
    const name = nameKey(match.name);
    const duplicate = kept.some((k) => {
      if (!near(k, match)) return false;
      if (nameKey(k.name) === name && (k.type === match.type || match.type !== "STOP")) return true;
      return k.type === "STOP" && match.type !== "STOP" && name.includes(nameKey(k.name));
    });
    if (!duplicate) kept.push(match);
  }
  return kept;
}

function unique<T>(items: T[]): T[] {
  return [...new Set(items)];
}

export const transitousProviderFactory: ProviderFactory<Env> = {
  id: "transitous",
  name: "Transitous",
  missingConfig(env) {
    // The usage policy requires a way of contact in the User-Agent of every request.
    return env.TRANSITOUS_CONTACT?.trim() ? [] : ["TRANSITOUS_CONTACT"];
  },
  create(env, ctx: ProviderContext) {
    return new TransitousProvider({
      client: new TransitousClient({
        contact: env.TRANSITOUS_CONTACT ?? "",
        baseUrl: env.TRANSITOUS_BASE_URL || undefined,
        ctx,
      }),
      language: env.RESPONSE_LANGUAGE === "eng" ? "eng" : "deu",
    });
  },
};
