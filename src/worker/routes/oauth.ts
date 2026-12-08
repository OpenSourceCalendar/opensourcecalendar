// The OAuth sign-in's public addresses: discovery under /.well-known/, and (later) register, token and revoke.
// See oauth/hosts.ts for which hosts serve them.
import { Hono, type Handler, type MiddlewareHandler } from "hono";
import { issuer, resourceHere } from "../oauth/hosts";
import type { AppEnv } from "../types";

export const SCOPES = ["bookings", "calendar"];

/** Open CORS: discovery, register, token and revoke are called from browser-based clients (the MCP Inspector). */
export const OPEN_CORS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "content-type, authorization, mcp-protocol-version",
  "Access-Control-Max-Age": "86400",
};

/** Answers a browser's preflight, and puts the open-CORS headers on every other answer. */
export const openCors: MiddlewareHandler<AppEnv> = async (c, next) => {
  if (c.req.method === "OPTIONS") return new Response(null, { status: 204, headers: OPEN_CORS });
  await next();
  for (const [k, v] of Object.entries(OPEN_CORS)) c.res.headers.set(k, v);
};

export const oauth = new Hono<AppEnv>();

oauth.use("/.well-known/*", openCors);
oauth.use("/oauth/register", openCors);
oauth.use("/oauth/token", openCors);
oauth.use("/oauth/revoke", openCors);

const notFound = () => Response.json({ error: "not_found" }, { status: 404 });

/** Which sign-in server protects this host's /mcp. A host that isn't a resource (or OAuth off) has none. */
const protectedResource: Handler<AppEnv> = (c) => {
  const resource = resourceHere(c.env, c.req.raw);
  if (!resource) return notFound();
  return c.json({ resource, authorization_servers: [issuer(c.env, c.req.raw)], scopes_supported: SCOPES, bearer_methods_supported: ["header"] });
};
oauth.get("/.well-known/oauth-protected-resource", protectedResource);
oauth.get("/.well-known/oauth-protected-resource/mcp", protectedResource);

/** The sign-in server's description. Served on the website host too, the same, as a fallback for older clients
 * that look for it beside /mcp rather than at the issuer. */
oauth.get("/.well-known/oauth-authorization-server", (c) => {
  if (!resourceHere(c.env, c.req.raw)) return notFound();
  const iss = issuer(c.env, c.req.raw);
  return c.json({
    issuer: iss,
    authorization_endpoint: `${iss}/oauth/authorize`,
    token_endpoint: `${iss}/oauth/token`,
    registration_endpoint: `${iss}/oauth/register`,
    revocation_endpoint: `${iss}/oauth/revoke`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none"],
    scopes_supported: SCOPES,
    client_id_metadata_document_supported: true,
    authorization_response_iss_parameter_supported: true,
  });
});

// The app stores' domain-check files, each from an optional setting.
oauth.get("/.well-known/openai-apps-challenge", (c) => (c.env.OPENAI_APPS_CHALLENGE ? c.text(c.env.OPENAI_APPS_CHALLENGE) : notFound()));
oauth.get("/.well-known/google-connected-apps", (c) => (c.env.GOOGLE_CONNECTED_APPS ? c.text(c.env.GOOGLE_CONNECTED_APPS) : notFound()));

// Anything else here is a JSON 404, never the app's page: a page there made claude.ai's registration fail.
oauth.all("/.well-known/*", () => notFound());
