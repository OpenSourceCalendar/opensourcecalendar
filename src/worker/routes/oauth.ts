// The OAuth sign-in's public addresses: discovery under /.well-known/, register, token and revoke.
// See oauth/hosts.ts for which hosts serve them.
import { Hono, type Handler, type MiddlewareHandler } from "hono";
import { ipKey } from "../accounts/attempts";
import { HOSTED_APP } from "../auth";
import { readUpTo } from "../lib/http";
import { newId, toBase64Url } from "../lib/ids";
import { bump } from "../mcp/limits";
import { cleanName } from "../oauth/clients";
import { parseScope } from "../oauth/flow";
import { issuer, oauthOn, resourceHere } from "../oauth/hosts";
import { redirectHost, validRedirect } from "../oauth/redirects";
import {
  ACCESS_TTL, findCode, findGrant, findToken, insertClient, KILL_GRACE, newTokenPair, PREFIX, renewRefresh, retryRefresh, RETRY_LIMIT,
  RETRY_WINDOW, revokeGrant, successorFirstUse, swapRefresh, useCode, type GrantRow, type TokenRow,
} from "../oauth/store";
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

/**
 * An hour's limits. Token calls and revokes from one address are counted apart (roomy: many apps' users come from a few
 * shared addresses); never per client, a client id costs nothing. A connection's refreshes are counted on its grant,
 * once its refresh token is found: an app refreshes about once an hour, so 30 is far past any honest one.
 */
export const TOKEN_LIMITS = { perAddress: 6000, revokePerAddress: 600, perGrantRefresh: 30 };
// RFC 7636: 43 to 128 of the unreserved characters.
const VERIFIER = /^[A-Za-z0-9._~-]{43,128}$/;
const enc = new TextEncoder();

/** A token-endpoint answer: never cached anywhere (RFC 6749 5.1). */
const tokenAnswer = (body: object, status = 200, headers: Record<string, string> = {}) =>
  Response.json(body, { status, headers: { "Cache-Control": "no-store", Pragma: "no-cache", ...headers } });
/** The standard error name only: which check failed is not said. */
const tokenError = (error: string) => tokenAnswer({ error }, 400);

const rateLimited = () => tokenAnswer({ error: "rate_limited" }, 429, { "Retry-After": "3600" });

/** Counts the call against its address in `bucket`; true when it is over `limit` for the hour. */
async function addressLimited(env: Bindings, req: Request, bucket: string, limit: number, now: number): Promise<boolean> {
  const ip = await ipKey(env, req.headers.get("CF-Connecting-IP") ?? undefined);
  return (await bump(env.DB, `${bucket}:${ip}`, now)) > limit;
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

/** The sign-in as it is now, the same look-up the key door makes: a removed one connects nothing, so its grant is
 * revoked and true returned. (An older self-hosted install's grants not yet moved to the owner's account have none.) */
async function signInGone(env: Bindings, grant: GrantRow, now: number): Promise<boolean> {
  if (grant.app_id !== HOSTED_APP || (await env.DB.prepare("SELECT 1 FROM users WHERE id = ?").bind(grant.user_id).first())) return false;
  await revokeGrant(env.DB, grant.id, now).run();
  return true;
}

/** grant_type=authorization_code: one code, used once, for one token pair. */
async function codeGrant(env: Bindings, form: URLSearchParams, now: number): Promise<Response> {
  const [code, clientId, redirectUri, verifier, resource] = ["code", "client_id", "redirect_uri", "code_verifier", "resource"].map((k) => form.get(k));
  if (!code || !clientId || !redirectUri || !verifier || !resource) return tokenError("invalid_request");

  // Every check before any write: someone with the code but not the verifier (or the wrong client, redirect or
  // resource) changes nothing, neither using the code up nor ending the grant.
  const row = await findCode(env.DB, code, now);
  if (!row) return tokenError("invalid_grant");
  if (row.client_id !== clientId || row.redirect_uri !== redirectUri || row.resource !== resource) return tokenError("invalid_grant");
  if (!(await pkceMatches(verifier, row.code_challenge))) return tokenError("invalid_grant");

  // Now the code is used up (the guarded UPDATE: of two uses at once, one wins). A verified second use, whether it
  // was used before or lost that race, means the code and its verifier leaked: the grant made from it goes, and with
  // it any token the first use got.
  const used = row.used_at === null ? await useCode(env.DB, code, now) : { reused: row.grant_id };
  if (!used) return tokenError("invalid_grant"); // expired in the moment since the read
  if ("reused" in used) {
    await revokeGrant(env.DB, row.grant_id, now).run();
    return tokenError("invalid_grant");
  }

  const grant = await findGrant(env.DB, row.grant_id);
  if (!grant || grant.revoked_at !== null) return tokenError("invalid_grant");
  if (await signInGone(env, grant, now)) return tokenError("invalid_grant");

  const pair = await newTokenPair(env.DB, grant.id, null, now);
  const stored = await env.DB.batch(pair.statements);
  // Revoked between the look-up and the batch (a second use of the code, a new Allow): nothing was stored.
  if (stored[1].meta.changes !== 1 || stored[2].meta.changes !== 1) return tokenError("invalid_grant");
  return tokenAnswer({ access_token: pair.access, token_type: "Bearer", expires_in: ACCESS_TTL / 1000, refresh_token: pair.refresh, scope: grant.scope });
}

// Google's connected apps keep one refresh token for good and expect it back unchanged. Only a grant whose return
// address is on one of these hosts, exactly (never a suffix match), gets that.
const GOOGLE_HOSTS = ["oauth-redirect.googleusercontent.com", "oauth-redirect-sandbox.googleusercontent.com", "oauth-redirect-test.googleusercontent.com"];

/**
 * grant_type=refresh_token. Every client but Google's gets a new pair each time; the old refresh token stays good for
 * a retry (a reply lost on the way) for at most RETRY_LIMIT, and only until the new pair is first used plus
 * RETRY_WINDOW; a use after that is a stolen token showing itself: the whole connection is revoked. A retry kills the
 * unused refresh token it replaces, and that one shown later revokes the connection too, so a thief's retry can't
 * quietly take the connection from the real app. A refresh never changes the scope: `scope`, when sent, must come to
 * the grant's own (no narrowing either, in this version).
 */
async function refreshGrant(env: Bindings, form: URLSearchParams, now: number): Promise<Response> {
  const [token, clientId, scope, resource] = ["refresh_token", "client_id", "scope", "resource"].map((k) => form.get(k));
  if (!token || !clientId) return tokenError("invalid_request");
  const row = token.startsWith(PREFIX.refresh) ? await findToken(env.DB, token) : null;
  if (!row || row.kind !== "refresh") return tokenError("invalid_grant");
  const grant = await findGrant(env.DB, row.grant_id);
  // A refresh token is tied to its client. None of these checks changes anything.
  if (!grant || grant.revoked_at !== null || grant.client_id !== clientId) return tokenError("invalid_grant");
  // Counted on the connection before anything is written; over the limit, nothing changes and the token stays good.
  if ((await bump(env.DB, `ot:grant:${grant.id}`, now)) > TOKEN_LIMITS.perGrantRefresh) return rateLimited();
  // An empty parameter is as if left out (RFC 6749 3.1). The scope is read as the authorize request reads it.
  if (resource && resource !== grant.resource) return tokenError("invalid_grant");
  if (scope && parseScope(scope) !== grant.scope) return tokenError("invalid_scope");
  if (row.expires_at <= now) return tokenError("invalid_grant");
  if (await signInGone(env, grant, now)) return tokenError("invalid_grant");
  // Killed by a retry: never usable. Shown at once it is the retry's own race; later, whoever retried may have
  // been a thief and this the real app, so the connection ends.
  const killed = async (r: TokenRow) => {
    if (now - r.killed_at! > KILL_GRACE) await revokeGrant(env.DB, grant.id, now).run();
    return tokenError("invalid_grant");
  };
  if (row.killed_at !== null) return killed(row);
  const answer = (access: string, refresh: string) =>
    tokenAnswer({ access_token: access, token_type: "Bearer", expires_in: ACCESS_TTL / 1000, refresh_token: refresh, scope: grant.scope });

  if (GOOGLE_HOSTS.includes(redirectHost(grant.redirect_uri) ?? "")) {
    const kept = await renewRefresh(env.DB, token, row, now);
    const stored = await env.DB.batch(kept.statements);
    // Swapped (it can't be, for Google's), expired or revoked since the look-up: nothing was stored.
    return stored[1].meta.changes === 1 ? answer(kept.access, token) : tokenError("invalid_grant");
  }

  // 1. The normal swap, when this token hasn't been swapped yet.
  const swap = await swapRefresh(env.DB, token, row, now);
  if ((await env.DB.batch(swap.statements))[2].meta.changes === 1) return answer(swap.access, swap.refresh);

  // 2. Not swapped by us: read it again. Gone or expired: refused. Killed meanwhile: as above. Still unswapped: its
  // grant was revoked meanwhile.
  const again = await findToken(env.DB, token);
  if (!again || again.expires_at <= now) return tokenError("invalid_grant");
  if (again.killed_at !== null) return killed(again);
  if (again.superseded_at === null) return tokenError("invalid_grant");

  // 3. Swapped before. What replaced it unused, or first used at most RETRY_WINDOW ago: a retry, so a fresh pair
  // in place of the unused one. Used longer ago: this token was copied, so the connection ends. Swapped more than
  // RETRY_LIMIT ago: no retry at all (no lost reply waits that long); a used successor still ends the connection.
  const used = await successorFirstUse(env.DB, again.pair);
  if (now - again.superseded_at > RETRY_LIMIT) {
    if (used !== null) await revokeGrant(env.DB, grant.id, now).run();
    return tokenError("invalid_grant");
  }
  if (used === null || now - used <= RETRY_WINDOW) {
    const retry = await retryRefresh(env.DB, again, now);
    const stored = await env.DB.batch(retry.statements);
    return stored[3].meta.changes === 1 ? answer(retry.access, retry.refresh) : tokenError("invalid_grant");
  }
  await revokeGrant(env.DB, grant.id, now).run();
  return tokenError("invalid_grant");
}

/** The token endpoint (RFC 6749 3.2), for public clients: no client secret, PKCE instead. */
oauth.post("/oauth/token", async (c) => {
  if (!oauthOn(c.env)) return notFound();
  const now = Date.now();
  if (await addressLimited(c.env, c.req.raw, "ot:ip", TOKEN_LIMITS.perAddress, now)) return rateLimited();
  const form = await readForm(c.req.raw);
  const grantType = form?.get("grant_type");
  if (!form || !grantType) return tokenError("invalid_request");
  if (grantType === "authorization_code") return codeGrant(c.env, form, now);
  if (grantType === "refresh_token") return refreshGrant(c.env, form, now);
  return tokenError("unsupported_grant_type");
});

/** Revocation (RFC 7009): a token ends its whole grant. No client sign-in, and always 200 with nothing said, so it
 * tells nobody whether a token existed. */
oauth.post("/oauth/revoke", async (c) => {
  if (!oauthOn(c.env)) return notFound();
  const now = Date.now();
  if (await addressLimited(c.env, c.req.raw, "orv:ip", TOKEN_LIMITS.revokePerAddress, now)) return rateLimited();
  const token = (await readForm(c.req.raw))?.get("token");
  if (token && (token.startsWith(PREFIX.access) || token.startsWith(PREFIX.refresh))) {
    const row = await findToken(c.env.DB, token);
    if (row) await revokeGrant(c.env.DB, row.grant_id, now).run();
  }
  return new Response(null, { status: 200, headers: { "Cache-Control": "no-store" } });
});
