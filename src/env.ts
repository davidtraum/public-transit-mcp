/** Bindings and variables of the Worker (see wrangler.jsonc and README). */
export interface Env {
  /** DB API Marketplace client id (secret). */
  DB_CLIENT_ID?: string;
  /** DB API Marketplace API key / client secret (secret). */
  DB_API_KEY?: string;
  /** Override for the DB API base URL (tests, proxies). */
  DB_API_BASE_URL?: string;

  /**
   * Contact for the Transitous usage policy (e-mail address or URL), sent in
   * the User-Agent of every Transitous request. Without it the Transitous
   * provider counts as not configured. Personal data: set it with
   * `npx wrangler secret put TRANSITOUS_CONTACT`, never commit it.
   */
  TRANSITOUS_CONTACT?: string;
  /**
   * Base URL of the MOTIS 2 API. Default: https://api.transitous.org/api/
   * (set it to use a self-hosted MOTIS, e.g. http://localhost:8080/api/).
   */
  TRANSITOUS_BASE_URL?: string;

  /** If set, MCP clients must authenticate with this token (secret). */
  MCP_AUTH_TOKEN?: string;

  /**
   * "auto" (default): the server picks the provider per tool (Transitous for
   * journeys, DB for station boards and facilities, see README). A provider id
   * (e.g. "db") uses that provider for every tool call without `provider`.
   */
  DEFAULT_PROVIDER?: string;
  /** "deu" (default) or "eng" – language of station names and messages. */
  RESPONSE_LANGUAGE?: string;

  /** Optional KV namespace for caching the station index across locations. */
  TRANSIT_CACHE?: KVNamespace;
}
