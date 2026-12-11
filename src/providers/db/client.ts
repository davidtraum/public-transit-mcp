import { UpstreamApiError } from "../../core/errors";

export const DEFAULT_DB_BASE_URL = "https://apis.deutschebahn.com/db-api-marketplace/apis";

/** API paths below the base URL, as published in the OpenAPI schemas (servers[0].url). */
export const DB_APIS = {
  openBoards: { path: "open-boards/v1", label: "OpenBoards" },
  stada: { path: "station-data/v2", label: "StaDa – Station Data" },
  fasta: { path: "fasta/v2", label: "FaSta – Station Facilities Status" },
} as const;

export type DbApi = keyof typeof DB_APIS;

type QueryValue = string | number | boolean | undefined | Array<string | number>;

export interface DbClientConfig {
  clientId: string;
  apiKey: string;
  baseUrl?: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
}

interface RequestOptions {
  method?: "GET" | "POST";
  query?: Record<string, QueryValue>;
  body?: unknown;
  accept?: string;
  /** Return undefined instead of throwing on HTTP 404. */
  allowNotFound?: boolean;
}

/** Thin HTTP client for the DB API Marketplace (auth headers, timeouts, error mapping). */
export class DbApiClient {
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;

  constructor(private readonly config: DbClientConfig) {
    this.baseUrl = (config.baseUrl ?? DEFAULT_DB_BASE_URL).replace(/\/+$/, "");
    // Wrap to keep the global `this` binding (required in Workers).
    this.fetchImpl = config.fetch ?? ((input, init) => fetch(input, init));
    this.timeoutMs = config.timeoutMs ?? 20_000;
  }

  get<T>(api: DbApi, path: string, options: Omit<RequestOptions, "method" | "body"> = {}) {
    return this.request<T>(api, path, { ...options, method: "GET" });
  }

  post<T>(api: DbApi, path: string, body: unknown, options: Omit<RequestOptions, "method" | "body"> = {}) {
    return this.request<T>(api, path, { ...options, method: "POST", body });
  }

  async request<T>(api: DbApi, path: string, options: RequestOptions & { allowNotFound: true }): Promise<T | undefined>;
  async request<T>(api: DbApi, path: string, options?: RequestOptions): Promise<T>;
  async request<T>(api: DbApi, path: string, options: RequestOptions = {}): Promise<T | undefined> {
    const { label } = DB_APIS[api];
    const url = `${this.baseUrl}/${DB_APIS[api].path}${path}${encodeQuery(options.query)}`;
    const headers: Record<string, string> = {
      "DB-Client-ID": this.config.clientId,
      "DB-Api-Key": this.config.apiKey,
      Accept: options.accept ?? "application/json",
      "User-Agent": "public-transit-mcp",
    };
    if (options.body !== undefined) headers["Content-Type"] = "application/json";

    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        method: options.method ?? "GET",
        headers,
        body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (error) {
      const reason = error instanceof Error && error.name === "TimeoutError" ? "Zeitüberschreitung" : String(error);
      throw new UpstreamApiError(`DB-API "${label}" nicht erreichbar: ${reason}`, 0, label);
    }

    if (response.status === 404 && options.allowNotFound) return undefined;
    if (!response.ok) {
      const detail = await errorDetail(response);
      throw new UpstreamApiError(describeStatus(response.status, label, detail), response.status, label);
    }
    if (response.status === 204) return undefined;
    return (await response.json()) as T;
  }
}

function encodeQuery(query: Record<string, QueryValue> | undefined): string {
  if (!query) return "";
  const parts: string[] = [];
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined) continue;
    const text = Array.isArray(value) ? value.join(",") : String(value);
    // encodeURIComponent keeps "*" (wildcards) and encodes umlauts as UTF-8, as StaDa expects.
    parts.push(`${encodeURIComponent(key)}=${encodeURIComponent(text).replace(/%2C/g, ",")}`);
  }
  return parts.length > 0 ? `?${parts.join("&")}` : "";
}

async function errorDetail(response: Response): Promise<string> {
  const text = await response.text().catch(() => "");
  try {
    const json = JSON.parse(text) as Record<string, unknown>;
    const detail = json.detail ?? json.errMsg ?? json.message ?? json.title ?? json.moreInformation;
    if (typeof detail === "string") return detail;
  } catch {
    // not JSON
  }
  return text.slice(0, 300);
}

function describeStatus(status: number, label: string, detail: string): string {
  const suffix = detail ? ` – ${detail}` : "";
  switch (status) {
    case 401:
    case 403:
      return (
        `Zugriff auf die DB-API "${label}" verweigert (HTTP ${status}). ` +
        `Prüfe DB_CLIENT_ID/DB_API_KEY und ob deine Anwendung im DB API Marketplace "${label}" abonniert hat.${suffix}`
      );
    case 404:
      return `DB-API "${label}": nicht gefunden (HTTP 404)${suffix}`;
    case 429:
      return `Rate-Limit der DB-API "${label}" erreicht (HTTP 429). Bitte etwas warten und erneut versuchen.`;
    case 400:
    case 422:
      return `Ungültige Anfrage an DB-API "${label}" (HTTP ${status})${suffix}`;
    default:
      return status >= 500
        ? `DB-API "${label}" ist gerade gestört (HTTP ${status}). Bitte später erneut versuchen.${suffix}`
        : `DB-API "${label}" antwortete mit HTTP ${status}${suffix}`;
  }
}
