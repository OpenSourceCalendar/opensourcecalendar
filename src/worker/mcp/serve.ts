// Runs one MCP server for one request. A new server and transport per request (the SDK refuses a server that is
// already connected), no session ids (stateless), and plain JSON replies rather than an event stream.
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";

const CORS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, GET, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "content-type, authorization, mcp-protocol-version, mcp-session-id",
  "Access-Control-Expose-Headers": "mcp-session-id, www-authenticate",
};

export const preflight = () => new Response(null, { status: 204, headers: CORS });
/** A refusal from a door (404, 401, 429) or of a request's body (400, 413), readable by a browser-based client too. */
export const refuse = (error: string, status: number) => new Response(JSON.stringify({ error }), { status, headers: { ...CORS, "Content-Type": "application/json" } });

export async function serveMcp(request: Request, server: McpServer): Promise<Response> {
  if (request.method === "OPTIONS") return preflight();
  // Stateless: there is no stream to listen on. (The SDK would answer a GET with an event stream that never ends.)
  if (request.method !== "POST") return new Response(null, { status: 405, headers: { ...CORS, Allow: "POST, OPTIONS" } });
  // One message per request: the doors count requests, and the SDK would take a batch of up to 100 in one.
  const text = await request.text();
  if (text.length > 1_000_000) return refuse("too_large", 413);
  let parsedBody: unknown;
  try {
    parsedBody = JSON.parse(text);
  } catch {
    return refuse("invalid_json", 400);
  }
  if (Array.isArray(parsedBody)) return refuse("batch_not_supported", 400);
  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  await server.connect(transport);
  const res = await transport.handleRequest(request, { parsedBody });
  const headers = new Headers(res.headers);
  for (const [k, v] of Object.entries(CORS)) headers.set(k, v);
  return new Response(res.body, { status: res.status, headers });
}
