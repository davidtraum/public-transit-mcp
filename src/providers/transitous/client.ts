import { cached } from "../../core/cache";
import { UpstreamApiError } from "../../core/errors";
import type { ProviderContext } from "../../core/provider";
import { SERVER_NAME, SERVER_VERSION } from "../../version";

/** Public Transitous instance (MOTIS 2). A self-hosted MOTIS works the same way. */
export const DEFAULT_TRANSITOUS_BASE_URL = "https://api.transitous.org/api/";

const LABEL = "Transitous";

type QueryValue = string | number | boolean | undefined | Array<string | number>;

export interface TransitousClientConfig {
  /** Contact for the User-Agent (e-mail address or URL), required by the Transitous usage policy. */
  contact: string;
  baseUrl?: string;
  ctx: ProviderContext;
  fetch?: typeof fetch;
  timeoutMs?: number;
}

export interface TransitousRequestOptions {
  /** Cache the response for this many seconds (0 = no caching). */
  ttlSeconds: number;
  timeoutMs?: number;
}

/**
 * Thin HTTP client for the MOTIS 2 API (User-Agent with contact, timeouts,
 * error mapping, response caching).
 */
export class TransitousClient {
  readonly baseUrl: string;
  readonly userAgent: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly ctx: ProviderContext;

  constructor(config: TransitousClientConfig) {
    const base = config.baseUrl?.trim() || DEFAULT_TRANSITOUS_BASE_URL;
    this.baseUrl = base.endsWith("/") ? base : `${base}/`;
    // Usage policy: application name, version and a way of contact.
    this.userAgent = `${SERVER_NAME}/${SERVER_VERSION} (+${config.contact.trim()})`;
    // Wrap to keep the global `this` binding (required in Workers).
    this.fetchImpl = config.fetch ?? ((input, init) => fetch(input, init));
    this.timeoutMs = config.timeoutMs ?? 15_000;
    this.ctx = config.ctx;
  }

  /** GET `<baseUrl><path>?<query>`, e.g. path "v6/plan". */
  get<T>(path: string, query: Record<string, QueryValue>, options: TransitousRequestOptions): Promise<T> {
    const url = `${this.baseUrl}${path}${encodeQuery(query)}`;
    const load = () => this.fetchJson<T>(url, options.timeoutMs ?? this.timeoutMs);
    if (options.ttlSeconds <= 0) return load();
    return cached(`transitous:${url}`, options.ttlSeconds, this.ctx, load);
  }

  private async fetchJson<T>(url: string, timeoutMs: number): Promise<T> {
    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        headers: { Accept: "application/json", "User-Agent": this.userAgent },
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      const timeout = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
      throw new UpstreamApiError(`${LABEL} nicht erreichbar: ${timeout ? "Zeitüberschreitung" : String(error)}`, 0, LABEL);
    }
    if (!response.ok) {
      const detail = await errorDetail(response);
      throw new UpstreamApiError(describeStatus(response.status, detail), response.status, LABEL);
    }
    return (await response.json()) as T;
  }
}

function encodeQuery(query: Record<string, QueryValue>): string {
  const parts: string[] = [];
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined) continue;
    // Arrays use the OpenAPI style "form, explode=false": a=1,2,3
    const text = Array.isArray(value) ? value.join(",") : String(value);
    parts.push(`${encodeURIComponent(key)}=${encodeURIComponent(text).replace(/%2C/g, ",")}`);
  }
  return parts.length > 0 ? `?${parts.join("&")}` : "";
}

async function errorDetail(response: Response): Promise<string> {
  const text = await response.text().catch(() => "");
  try {
    const json = JSON.parse(text) as { error?: unknown };
    if (typeof json.error === "string") return json.error;
  } catch {
    // not JSON
  }
  return text.slice(0, 300);
}

function describeStatus(status: number, detail: string): string {
  const suffix = detail ? ` – ${detail}` : "";
  if (status === 429) return `Rate-Limit von ${LABEL} erreicht (HTTP 429). Bitte etwas warten und erneut versuchen.`;
  if (status === 400 || status === 404 || status === 422) return `${LABEL} lehnt die Anfrage ab (HTTP ${status})${suffix}`;
  if (status >= 500) return `${LABEL} ist gerade gestört (HTTP ${status}). Bitte später erneut versuchen.${suffix}`;
  return `${LABEL} antwortete mit HTTP ${status}${suffix}`;
}
