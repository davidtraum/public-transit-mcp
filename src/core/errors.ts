/**
 * An error whose message is meant for the MCP client (and thus the LLM / user).
 * Tool handlers turn it into an `isError` tool result instead of a protocol error,
 * so the model can react (e.g. pick another station).
 */
export class UserFacingError extends Error {
  constructor(
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "UserFacingError";
  }
}

/** Error returned by an upstream transit API. */
export class UpstreamApiError extends UserFacingError {
  constructor(
    message: string,
    readonly status: number,
    readonly api: string,
  ) {
    super(message, { api, status });
    this.name = "UpstreamApiError";
  }
}
