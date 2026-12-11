/**
 * Cloudflare Worker entry point.
 *
 *   POST /mcp            MCP endpoint (Streamable HTTP, stateless, JSON responses)
 *   POST /mcp/<token>    same, with the auth token in the path (for clients without header support)
 *   GET  /               short info page
 *   GET  /health         health check
 */
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import type { Env } from "./env";
import { PROVIDER_FACTORIES } from "./providers";
import { createServer, SERVER_NAME, SERVER_VERSION } from "./server";

const MCP_PATH = "/mcp";

const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
  "Access-Control-Allow-Headers":
    "Content-Type, Accept, Authorization, Mcp-Session-Id, Mcp-Protocol-Version, Last-Event-ID",
  "Access-Control-Expose-Headers": "Mcp-Session-Id, Mcp-Protocol-Version",
  "Access-Control-Max-Age": "86400",
};

export default {
  async fetch(request, env, ctx): Promise<Response> {
    const url = new URL(request.url);

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    if (url.pathname === MCP_PATH || url.pathname.startsWith(`${MCP_PATH}/`)) {
      const denied = checkAuth(request, url, env);
      if (denied) return withCors(denied);
      return withCors(await handleMcp(request, env, ctx));
    }

    if (url.pathname === "/health") return json({ status: "ok" });

    if (url.pathname === "/" && request.method === "GET") {
      return json({
        name: SERVER_NAME,
        version: SERVER_VERSION,
        description: "MCP server for public transport information (ÖPNV / Deutsche Bahn / Transitous).",
        mcpEndpoint: `${url.origin}${MCP_PATH}`,
        transport: "Streamable HTTP (stateless)",
        authentication: env.MCP_AUTH_TOKEN ? "Bearer token required" : "none",
        providers: PROVIDER_FACTORIES.map((f) => ({
          id: f.id,
          name: f.name,
          configured: f.missingConfig(env).length === 0,
        })),
      });
    }

    return json({ error: "Not found" }, 404);
  },
} satisfies ExportedHandler<Env>;

async function handleMcp(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  // Stateless server: no standalone SSE stream (GET) and no sessions to delete.
  if (request.method !== "POST") {
    return new Response(
      JSON.stringify({
        jsonrpc: "2.0",
        error: { code: -32000, message: "Method not allowed: this stateless MCP server only accepts POST." },
        id: null,
      }),
      { status: 405, headers: { "Content-Type": "application/json", Allow: "POST, OPTIONS" } },
    );
  }

  const server = createServer(env, { waitUntil: (promise) => ctx.waitUntil(promise) });
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });
  await server.connect(transport);
  try {
    return await transport.handleRequest(request);
  } finally {
    ctx.waitUntil(server.close());
  }
}

/** Returns an error response if a token is configured and the request does not carry it. */
function checkAuth(request: Request, url: URL, env: Env): Response | undefined {
  const expected = env.MCP_AUTH_TOKEN;
  if (!expected) return undefined;

  const header = request.headers.get("Authorization") ?? "";
  const bearer = /^Bearer\s+(.+)$/i.exec(header)?.[1]?.trim();
  const pathToken = url.pathname.startsWith(`${MCP_PATH}/`)
    ? decodeURIComponent(url.pathname.slice(MCP_PATH.length + 1))
    : undefined;
  const provided = bearer ?? url.searchParams.get("token") ?? pathToken;

  if (provided && timingSafeEqual(provided, expected)) return undefined;
  return json(
    {
      jsonrpc: "2.0",
      error: {
        code: -32001,
        message:
          "Unauthorized: send 'Authorization: Bearer <MCP_AUTH_TOKEN>', append '?token=<MCP_AUTH_TOKEN>' or use /mcp/<MCP_AUTH_TOKEN>.",
      },
      id: null,
    },
    401,
  );
}

function timingSafeEqual(a: string, b: string): boolean {
  const encoder = new TextEncoder();
  const x = encoder.encode(a);
  const y = encoder.encode(b);
  let diff = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) diff |= (x[i] ?? 0) ^ (y[i] ?? 0);
  return diff === 0;
}

function json(body: unknown, status = 200): Response {
  return withCors(
    new Response(JSON.stringify(body, null, 2), {
      status,
      headers: { "Content-Type": "application/json; charset=utf-8" },
    }),
  );
}

function withCors(response: Response): Response {
  const headers = new Headers(response.headers);
  for (const [key, value] of Object.entries(CORS_HEADERS)) headers.set(key, value);
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}
