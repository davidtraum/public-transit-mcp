/** Bindings and variables of the Worker (see wrangler.jsonc and README). */
export interface Env {
  /** DB API Marketplace client id (secret). */
  DB_CLIENT_ID?: string;
  /** DB API Marketplace API key / client secret (secret). */
  DB_API_KEY?: string;
  /** Override for the DB API base URL (tests, proxies). */
  DB_API_BASE_URL?: string;

  /** If set, MCP clients must authenticate with this token (secret). */
  MCP_AUTH_TOKEN?: string;

  /** Provider used when a tool call does not specify one. Default: "db". */
  DEFAULT_PROVIDER?: string;
  /** "deu" (default) or "eng" – language of station names and messages. */
  RESPONSE_LANGUAGE?: string;

  /** Optional KV namespace for caching the station index across locations. */
  TRANSIT_CACHE?: KVNamespace;
}
