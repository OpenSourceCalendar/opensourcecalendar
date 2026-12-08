// The OAuth sign-in's public addresses: discovery under /.well-known/, register, and (later) token and revoke.
// See oauth/hosts.ts for which hosts serve them.
import { Hono, type Handler, type MiddlewareHandler } from "hono";
import { ipKey } from "../accounts/attempts";
import { newId } from "../lib/ids";
import { bump } from "../mcp/limits";
import { issuer, oauthOn, resourceHere } from "../oauth/hosts";
import { validRedirect } from "../oauth/redirects";
import { insertClient } from "../oauth/store";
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

/** Registrations an hour. Roomy per address: claude.ai's users come from a few shared addresses. */
export const REGISTER_LIMITS = { perAddress: 60, everywhere: 2000 };
const MAX_BODY = 8192;
const MAX_REDIRECTS = 10;

/** The request body, or null once it passes `max` bytes. Never buffers more than the limit. */
async function readUpTo(body: ReadableStream<Uint8Array> | null, max: number): Promise<Uint8Array | null> {
  if (!body) return new Uint8Array(0);
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > max) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const out = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.length;
  }
  return out;
}

/** An app's name is typed by whoever registers it and shown on the Allow page: one line, nothing invisible (no
 * direction marks that reverse the text), no angle brackets, 80 characters. */
const cleanName = (name: string) =>
  [...name.replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu, " ").replace(/[\p{Cf}<>]/gu, "").replace(/\s+/g, " ").trim()].slice(0, 80).join("").trim();

/** Dynamic client registration (RFC 7591). Always a public client: whatever auth method is asked for, the answer is
 * `none` and no secret (PKCE does the work). Only the redirect addresses and the name are kept. */
oauth.post("/oauth/register", async (c) => {
  if (!oauthOn(c.env)) return notFound();
  const answer = (body: object, status: number) => Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
  const fail = (error: string, error_description: string) => answer({ error, error_description }, 400);

  // Counted before any work, refused tries too. The address first: one that is over its own limit must not use up
  // the hour for everyone.
  const now = Date.now();
  const ip = await ipKey(c.env, c.req.header("CF-Connecting-IP"));
  if ((await bump(c.env.DB, `or:ip:${ip}`, now)) > REGISTER_LIMITS.perAddress) return answer({ error: "rate_limited" }, 429);
  if ((await bump(c.env.DB, "or:all", now)) > REGISTER_LIMITS.everywhere) return answer({ error: "rate_limited" }, 429);

  if (Number(c.req.header("Content-Length") ?? 0) > MAX_BODY) return fail("invalid_client_metadata", "The request is too large.");
  const bytes = await readUpTo(c.req.raw.body, MAX_BODY);
  if (!bytes) return fail("invalid_client_metadata", "The request is too large.");
  let meta: unknown;
  try {
    meta = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return fail("invalid_client_metadata", "The request must be a JSON object.");
  }
  if (!meta || typeof meta !== "object" || Array.isArray(meta)) return fail("invalid_client_metadata", "The request must be a JSON object.");
  const { redirect_uris: uris, client_name: name } = meta as Record<string, unknown>;

  if (!Array.isArray(uris) || uris.length < 1 || uris.length > MAX_REDIRECTS) {
    return fail("invalid_redirect_uri", `redirect_uris must list 1 to ${MAX_REDIRECTS} addresses.`);
  }
  if (!uris.every(validRedirect)) {
    return fail("invalid_redirect_uri", "Each redirect address must be https, or http on localhost, with no fragment or user info.");
  }
  if (name !== undefined && typeof name !== "string") return fail("invalid_client_metadata", "client_name must be a string.");

  const client = { id: newId("oc"), kind: "dcr" as const, name: cleanName(name ?? ""), redirect_uris: uris, fetched_at: null, failed_at: null };
  await insertClient(c.env.DB, client, now);
  return answer({
    client_id: client.id,
    client_id_issued_at: Math.floor(now / 1000),
    client_name: client.name,
    redirect_uris: client.redirect_uris,
    token_endpoint_auth_method: "none",
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
  }, 201);
});
