// The OAuth sign-in's public addresses: discovery under /.well-known/, register, token and revoke.
// See oauth/hosts.ts for which hosts serve them.
import { Hono, type Handler, type MiddlewareHandler } from "hono";
import { ipKey } from "../accounts/attempts";
import { HOSTED_APP } from "../auth";
import { readUpTo } from "../lib/http";
import { newId, toBase64Url } from "../lib/ids";
import { bump } from "../mcp/limits";
import { cleanName } from "../oauth/clients";
import { issuer, oauthOn, resourceHere } from "../oauth/hosts";
import { validRedirect } from "../oauth/redirects";
import { ACCESS_TTL, findGrant, findToken, insertClient, newTokenPair, PREFIX, revokeGrant, useCode } from "../oauth/store";
import type { AppEnv, Bindings } from "../types";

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
const MAX_REDIRECT_CHARS = 2000;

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
  const limited = () => Response.json({ error: "rate_limited" }, { status: 429, headers: { "Cache-Control": "no-store", "Retry-After": "3600" } });
  if ((await bump(c.env.DB, `or:ip:${ip}`, now)) > REGISTER_LIMITS.perAddress) return limited();
  const all = await bump(c.env.DB, "or:all", now);
  if (all > REGISTER_LIMITS.everywhere) {
    if (all === REGISTER_LIMITS.everywhere + 1) console.warn(JSON.stringify({ event: "oauth_register_breaker" }));
    return limited();
  }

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
    return fail("invalid_redirect_uri", "Each redirect address must be https, or http on localhost, with no fragment, user info, or code, state, error, error_description or iss in its query.");
  }
  if (uris.reduce((n, u) => n + u.length, 0) > MAX_REDIRECT_CHARS) {
    return fail("invalid_redirect_uri", `redirect_uris may be at most ${MAX_REDIRECT_CHARS} characters in all.`);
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

/** Token and revoke calls an hour from one address, the two together. Never per client: a client id costs nothing. */
export const TOKEN_LIMITS = { perAddress: 600 };
// RFC 7636: 43 to 128 of the unreserved characters.
const VERIFIER = /^[A-Za-z0-9._~-]{43,128}$/;
const enc = new TextEncoder();

/** A token-endpoint answer: never cached anywhere (RFC 6749 5.1). */
const tokenAnswer = (body: object, status = 200, headers: Record<string, string> = {}) =>
  Response.json(body, { status, headers: { "Cache-Control": "no-store", Pragma: "no-cache", ...headers } });
/** The standard error name only: which check failed is not said. */
const tokenError = (error: string) => tokenAnswer({ error }, 400);

/** Counts the call against its address; true when it is over the hour's limit. */
async function tokenLimited(env: Bindings, req: Request, now: number): Promise<boolean> {
  const ip = await ipKey(env, req.headers.get("CF-Connecting-IP") ?? undefined);
  return (await bump(env.DB, `ot:ip:${ip}`, now)) > TOKEN_LIMITS.perAddress;
}

/** A form-encoded body (a missing Content-Type is read as one), at most 8 KB, each field at most once; else null. */
async function readForm(req: Request): Promise<URLSearchParams | null> {
  const type = req.headers.get("Content-Type");
  if (type !== null && type.split(";", 1)[0].trim().toLowerCase() !== "application/x-www-form-urlencoded") return null;
  if (Number(req.headers.get("Content-Length") ?? 0) > MAX_BODY) return null;
  const bytes = await readUpTo(req.body, MAX_BODY);
  if (!bytes) return null;
  let form: URLSearchParams;
  try {
    form = new URLSearchParams(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    return null;
  }
  // RFC 6749 3.2: a parameter sent twice is an error, never "the first one wins".
  const keys = [...form.keys()];
  return new Set(keys).size === keys.length ? form : null;
}

/** Does the verifier hash to the stored S256 challenge? Compared in constant time. */
async function pkceMatches(verifier: string, challenge: string): Promise<boolean> {
  if (!VERIFIER.test(verifier)) return false;
  const given = enc.encode(toBase64Url(new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(verifier)))));
  const expected = enc.encode(challenge);
  return given.length === expected.length && crypto.subtle.timingSafeEqual(given, expected);
}

/** grant_type=authorization_code: one code, used once, for one token pair. */
async function codeGrant(env: Bindings, form: URLSearchParams, now: number): Promise<Response> {
  const [code, clientId, redirectUri, verifier, resource] = ["code", "client_id", "redirect_uri", "code_verifier", "resource"].map((k) => form.get(k));
  if (!code || !clientId || !redirectUri || !verifier || !resource) return tokenError("invalid_request");

  // Used up from here, whatever the checks below say. A second use means the code leaked: the grant made from it
  // goes, and with it any token the first use got.
  const used = await useCode(env.DB, code, now);
  if (!used) return tokenError("invalid_grant");
  if ("reused" in used) {
    await revokeGrant(env.DB, used.reused, now).run();
    return tokenError("invalid_grant");
  }
  const row = used.code;
  if (row.client_id !== clientId || row.redirect_uri !== redirectUri || row.resource !== resource) return tokenError("invalid_grant");
  if (!(await pkceMatches(verifier, row.code_challenge))) return tokenError("invalid_grant");

  const grant = await findGrant(env.DB, row.grant_id);
  if (!grant || grant.revoked_at !== null) return tokenError("invalid_grant");
  // The sign-in as it is now, the same look-up the key door makes: a removed one connects nothing. (A self-hosted
  // owner has no users row.)
  if (grant.app_id === HOSTED_APP && !(await env.DB.prepare("SELECT 1 FROM users WHERE id = ?").bind(grant.user_id).first())) {
    await revokeGrant(env.DB, grant.id, now).run();
    return tokenError("invalid_grant");
  }

  const pair = await newTokenPair(env.DB, grant.id, null, now);
  const stored = await env.DB.batch(pair.statements);
  // Revoked between the look-up and the batch (a second use of the code, a new Allow): nothing was stored.
  if (stored[1].meta.changes !== 1 || stored[2].meta.changes !== 1) return tokenError("invalid_grant");
  return tokenAnswer({ access_token: pair.access, token_type: "Bearer", expires_in: ACCESS_TTL / 1000, refresh_token: pair.refresh, scope: grant.scope });
}

/** The token endpoint (RFC 6749 3.2), for public clients: no client secret, PKCE instead. */
oauth.post("/oauth/token", async (c) => {
  if (!oauthOn(c.env)) return notFound();
  const now = Date.now();
  if (await tokenLimited(c.env, c.req.raw, now)) return tokenAnswer({ error: "rate_limited" }, 429, { "Retry-After": "3600" });
  const form = await readForm(c.req.raw);
  const grantType = form?.get("grant_type");
  if (!form || !grantType) return tokenError("invalid_request");
  if (grantType === "authorization_code") return codeGrant(c.env, form, now);
  // task 5b: grant_type=refresh_token gets its own branch here.
  return tokenError("unsupported_grant_type");
});

/** Revocation (RFC 7009): a token ends its whole grant. No client sign-in, and always 200 with nothing said, so it
 * tells nobody whether a token existed. */
oauth.post("/oauth/revoke", async (c) => {
  if (!oauthOn(c.env)) return notFound();
  const now = Date.now();
  if (await tokenLimited(c.env, c.req.raw, now)) return tokenAnswer({ error: "rate_limited" }, 429, { "Retry-After": "3600" });
  const token = (await readForm(c.req.raw))?.get("token");
  if (token && (token.startsWith(PREFIX.access) || token.startsWith(PREFIX.refresh))) {
    const row = await findToken(c.env.DB, token);
    if (row) await revokeGrant(c.env.DB, row.grant_id, now).run();
  }
  return new Response(null, { status: 200, headers: { "Cache-Control": "no-store" } });
});
